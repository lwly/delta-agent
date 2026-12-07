import type { BudgetConfig, BudgetState, ChatMessage, Usage } from '@delta/shared';
import { quotaExceeded } from '../quota/store.js';

/** 上限 ≤ 0 = 不限额（settings.json 的 budget 键可显式传 0 关闭预算限制） */
export const DEFAULT_SESSION_BUDGET: BudgetConfig = {
  maxTokens: 200_000,
  maxCostUsd: 0.7, // ≈ ¥5
};

export interface BudgetGuardResult {
  exceeded: boolean;
  reason?: string;
  usedTokenPct: number;
  usedCostPct: number;
}

/** F-31 分级告警阈值（PRD 裁决 #3：本期硬编码，不暴露配置） */
export const BUDGET_ALERT_LEVELS = [0.5, 0.8, 1.0] as const;

export type BudgetAlertLevel = (typeof BUDGET_ALERT_LEVELS)[number];

export interface BudgetAlert {
  level: BudgetAlertLevel;
  usedTokenPct: number;
  usedCostPct: number;
}

/**
 * Session-level budget manager (decision #7: session budget primary,
 * task-level budget optional and off by default).
 */
export class BudgetManager {
  readonly config: BudgetConfig;
  state: BudgetState = { usedInputTokens: 0, usedOutputTokens: 0, usedCostUsd: 0 };
  /** F-31：已发出告警的最高级别（0 = 从未告警）；一次性语义的状态位，实例内共享（父子代理同实例去重免费） */
  private alertedLevel: BudgetAlertLevel | 0 = 0;
  /** 子代理配额预留（并行派生防超卖：预留总量 + 已用量 ≤ maxTokens） */
  private reservedTokens = 0;

  constructor(config: Partial<BudgetConfig> = {}) {
    this.config = { ...DEFAULT_SESSION_BUDGET, ...config };
  }

  /** Record usage from one LLM round-trip. */
  record(usage: Usage): void {
    this.state.usedInputTokens += usage.inputTokens;
    this.state.usedOutputTokens += usage.outputTokens;
    this.state.usedCostUsd += usage.costUsd ?? 0;
  }

  usedTokens(): number {
    return this.state.usedInputTokens + this.state.usedOutputTokens;
  }

  /**
   * 方案 D 追加额度：抬高上限并清空告警水位（新上限下 50/80/100% 重新生效）。
   * 只改上限、不动已用量——「追加」是给本次任务补额度，不是把已花掉的部分退回去；
   * 具体抬高到多少由调用方算（hub.extendTaskBudget：已用 + 一份额度 × 份数）。
   */
  raiseLimits(limits: { maxTokens?: number; maxCostUsd?: number }): void {
    if (limits.maxTokens !== undefined) this.config.maxTokens = Math.max(0, Math.round(limits.maxTokens));
    if (limits.maxCostUsd !== undefined) this.config.maxCostUsd = Math.max(0, limits.maxCostUsd);
    this.alertedLevel = 0;
  }

  /** 0..1 fraction of token budget consumed. */
  usedTokenPct(): number {
    return this.config.maxTokens > 0 ? this.usedTokens() / this.config.maxTokens : 0;
  }

  usedCostPct(): number {
    return this.config.maxCostUsd > 0 ? this.state.usedCostUsd / this.config.maxCostUsd : 0;
  }

  /**
   * 子代理配额预留（方案 C：min(父剩余, 子代理上限) 的"父剩余"侧）。
   * 并行派生多个子代理时按序预留，保证 预留总量 + 已用量 不超过 maxTokens，
   * 避免一次并行把预算全部超卖。返回实际预留量（可能小于请求值，0 = 无预算可派）。
   */
  reserveTokens(n: number): number {
    const got = Math.max(0, Math.min(Math.floor(n), this.remainingTokens()));
    this.reservedTokens += got;
    return got;
  }

  /** 子代理结束后释放预留（实际用量已经 record 进 state，释放只归还配额空间）。 */
  releaseTokens(n: number): void {
    this.reservedTokens = Math.max(0, this.reservedTokens - Math.max(0, Math.floor(n)));
  }

  /**
   * 父预算剩余可派配额 = maxTokens − 已用 − 已预留（下限 0）。
   * 不限额（maxTokens ≤ 0）时返回极大值，放行子代理派生（预留仅记账、不做约束）。
   */
  remainingTokens(): number {
    if (this.config.maxTokens <= 0) return Number.MAX_SAFE_INTEGER;
    return Math.max(0, this.config.maxTokens - this.usedTokens() - this.reservedTokens);
  }

  /**
   * Pre-turn check. Warn at >=80% of either dimension, hard-stop at >=100%.
   */
  guard(): BudgetGuardResult {
    const usedTokenPct = this.usedTokenPct();
    const usedCostPct = this.usedCostPct();
    if (usedTokenPct >= 1) {
      return { exceeded: true, reason: 'token', usedTokenPct, usedCostPct };
    }
    // 架构收口 T7（判据 2）：费用硬停判定与 QuotaStore.check 共享 quotaExceeded
    // 纯函数（usedCostPct >= 1 ⇔ used >= max，语义不变，max<=0 不限额口径一致）
    if (quotaExceeded(this.state.usedCostUsd, this.config.maxCostUsd)) {
      return { exceeded: true, reason: 'cost', usedTokenPct, usedCostPct };
    }
    return { exceeded: false, usedTokenPct, usedCostPct };
  }

  /**
   * F-31 分级告警判定（替代 shouldWarn，一次性语义）：
   * 取 token/费用两维度的更高级别；仅当高于历史已告警级别时返回告警并推进状态位，
   * 否则返回 null。跨级跳变（40%→90%）只发 0.8 一条；未超 50% 零告警。
   * guard() 的 100% 硬停逻辑与本方法完全独立（退出码 4 协议不变）。
   */
  takeAlert(): BudgetAlert | null {
    const usedTokenPct = this.usedTokenPct();
    const usedCostPct = this.usedCostPct();
    const pct = Math.max(usedTokenPct, usedCostPct);
    let level: BudgetAlertLevel | 0 = 0;
    for (const l of BUDGET_ALERT_LEVELS) if (pct >= l) level = l;
    if (level === 0 || level <= this.alertedLevel) return null;
    this.alertedLevel = level;
    return { level, usedTokenPct, usedCostPct };
  }

  /** Human-readable summary used on graceful termination (US-09) / degraded continuation (方案 D). */
  summarize(mode: 'stop' | 'degraded' = 'stop'): string {
    const t = this.usedTokens();
    // 不限额（上限 ≤ 0）时不展示百分比分母，改为显式标注
    const tokenLine = this.config.maxTokens > 0
      ? `本次任务累计 Token: ${t.toLocaleString()} / ${this.config.maxTokens.toLocaleString()} (${(this.usedTokenPct() * 100).toFixed(1)}%)`
      : `本次任务累计 Token: ${t.toLocaleString()}（不限额）`;
    const costLine = this.config.maxCostUsd > 0
      ? `本次任务累计费用: $${this.state.usedCostUsd.toFixed(4)} / $${this.config.maxCostUsd.toFixed(2)}`
      : `本次任务累计费用: $${this.state.usedCostUsd.toFixed(4)}（不限额）`;
    return [
      mode === 'degraded' ? '预算耗尽，已降级续跑（子代理停用、单轮输出限长）。' : '预算耗尽，任务已安全停止。',
      // 「本次任务」口径：追加额度后继续跑仍算同一任务（hub 任务账本续接），非上下文占用
      tokenLine,
      costLine,
    ].join('\n');
  }

  /** Estimate current context-window occupation from the message list. */
  static contextTokens(messages: ChatMessage[]): number {
    let total = 0;
    for (const m of messages) {
      total += m.tokens ?? 0;
    }
    return total;
  }
}
