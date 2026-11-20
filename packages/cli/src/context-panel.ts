/**
 * F-60 上下文用量面板 —— CLI 进程内直调入口（docs/design-f60-context-panel.md §3.3/§4.2）。
 *
 * 与 Web 链路（hub.getContextBreakdown → REST）共用 core 纯函数 computeContextBreakdown，
 * 仅输入收集方不同：CLI 侧由 App 组件持有的 run 同源 registry / prompt 组装句柄收集，
 * 不走 HTTP。渲染为一次性文本面板（ANSI 分段条 + 5 类明细），写入会话消息流不阻塞输入。
 */
import { computeContextBreakdown, DEFAULT_WINDOW_TOKENS, type ContextBreakdown, type ContextBreakdownInput } from '@delta/core/context';
import type { ChatMessage } from '@delta/shared';
import type { ToolRegistry } from '@delta/core/tools';

/** PromptAssembly.breakdown() 的产出（cli/prompt.ts 提供，与 run 组装同源） */
export interface CliBreakdownSource {
  /** split-assembler 逐段统计（skills 段为纯索引，不含已加载内容，防与 skillItems 双计） */
  sections: Array<{ id: string; tokens: number }>;
  /** 已加载 Skill 内容（SkillsLayer 两阶段加载缓冲区，与 ctx.loadedSkills 同源） */
  skillItems: Array<{ id: string; label: string; tokens: number }>;
}

/** 收集 ContextBreakdownInput（口径 = 下一轮发送给模型的全部内容）。 */
export function collectCliBreakdownInput(opts: {
  history: ChatMessage[];
  /** run 同源 registry 视图（App registryRef.current，与 L4 工具清单同源） */
  registry: ToolRegistry;
  /** PromptAssembly.breakdown() 产出 */
  prompt: CliBreakdownSource;
  /** 与 run 组装同源（CLI 固定 200_000）；缺省回落 DEFAULT_WINDOW_TOKENS */
  windowTokens?: number;
}): ContextBreakdownInput {
  return {
    windowTokens: opts.windowTokens ?? DEFAULT_WINDOW_TOKENS,
    messages: opts.history.map((m) => ({
      role: m.role,
      content: m.content,
      toolCalls: m.toolCalls?.map((tc) => ({ argsJson: tc.argsJson })),
      images: m.images,
      tokens: m.tokens,
    })),
    tools: opts.registry.definitions().map((d) => ({ name: d.name, schemaJson: JSON.stringify(d.parameters) })),
    promptSections: opts.prompt.sections,
    skillItems: opts.prompt.skillItems,
  };
}

// ── 渲染 ───────────────────────────────────────────────────────────────────

/** 类别条色（ANSI；蓝/橙→黄/绿/紫→品红/青，与 Web 弹窗五色语义对齐） */
const CATEGORY_COLORS = ['34', '33', '32', '35', '36'] as const;
const BAR_WIDTH = 30;

function paint(code: string, text: string): string {
  return process.env.NO_COLOR || !process.stdout.isTTY ? text : `\x1b[${code}m${text}\x1b[0m`;
}

/** 千分位 K 值展示（与 Web 端 toK 同构：40.5K / 200.0K） */
function toK(n: number): string {
  return `${(n / 1000).toFixed(1)}K`;
}

/** 占位宽度（CJK 按宽 2 计，保证列表列对齐） */
function padLabel(label: string, width: number): string {
  const w = [...label].reduce((n, ch) => n + (ch.charCodeAt(0) > 0xff ? 2 : 1), 0);
  return w >= width ? label : label + ' '.repeat(width - w);
}

/** 前缀累积取整分配分段条宽度（总数恒 ≤ BAR_WIDTH；0% 类恒 0，无 rounding 漂移累积） */
function segmentWidths(pcts: number[]): number[] {
  const widths: number[] = [];
  let prev = 0;
  for (const p of pcts) {
    const cum = Math.round(((prev + p) / 100) * BAR_WIDTH);
    widths.push(Math.max(0, cum - Math.round((prev / 100) * BAR_WIDTH)));
    prev += p;
  }
  return widths;
}

/**
 * 渲染文本面板：大号百分比 + 已使用 X / Y → ANSI 分段条 → 5 类明细（含逐项）→ 底部窗口标注。
 * 明细恒全量输出（一次性渲染无「展开」交互；逐项为空时只列类行）。
 */
export function formatContextPanel(b: ContextBreakdown): string {
  const lines: string[] = [];
  lines.push(`上下文占用：${b.pct.toFixed(1)}%（已使用 ${toK(b.used_tokens)} / ${toK(b.window_tokens)}）`);
  lines.push('');

  // 分段条：按类别顺序取色着色，余量░
  const widths = segmentWidths(b.categories.map((c) => c.pct));
  const bar = b.categories
    .map((c, i) => paint(CATEGORY_COLORS[i] ?? '90', '█'.repeat(widths[i] ?? 0)))
    .join('') + '░'.repeat(Math.max(0, BAR_WIDTH - widths.reduce((a, x) => a + x, 0)));
  lines.push(`[${bar}]`);
  lines.push('');

  for (const [i, c] of b.categories.entries()) {
    const dot = paint(CATEGORY_COLORS[i] ?? '90', '●');
    lines.push(`  ${dot} ${padLabel(c.label, 16)} ${String(c.pct).padStart(5)}%  ${toK(c.tokens)}`);
    for (const it of c.items) {
      lines.push(`      · ${padLabel(it.label, 20)} ${String(it.pct).padStart(5)}%  ${toK(it.tokens)}`);
    }
  }

  lines.push('');
  lines.push(`${Math.round(b.window_tokens / 1000)}K 上下文 · 默认${b.window_fallback ? '（兜底值）' : ''}`);
  return lines.join('\n');
}
