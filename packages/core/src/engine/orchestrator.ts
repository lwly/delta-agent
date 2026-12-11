/**
 * Multi-Agent 编排器（agent-modes-design §4/§5）
 * 闭环：Planner(DAG) → Worker Pool 并行执行 → Reviewer/Verifier 质量检查
 *       → 不通过：失败节点回队重试或调整目标（携带审查反馈），重试上限默认 2
 *       → 超限终止并汇报遗留问题；通过：Orchestrator 汇总交付。
 */
import type { AgentEvent, ChatMessage, MessageImage, Plan, PlanDecision, ReviewVerdict, TaskNode, Usage } from '@delta/shared';
import type { RunContext } from './react.js';
import { buildPlan } from './planner.js';
import { isPauseAbort, runPlanWithPool } from './worker-pool.js';
import { mergeVerdicts, review, verify } from './reviewer.js';
import { summarize, addUsage, settleUsage, usageAccumulator } from './plan-execute.js';
import { validatePlan } from './plan.js';
import { createEventPump } from './pump.js';
import {
  PlanRunLockedError,
  finishPlanRun,
  preparePlanRun,
  startPlanRun,
  updatePlanRun,
} from './plan-resume.js';
import type { PlanRunRow } from '../session/plan-runs.js';

export const DEFAULT_MAX_REVIEW_RETRIES = 2;

export async function* runMultiAgent(
  ctx: RunContext,
  _history: ChatMessage[],
  userInput: string,
  _images?: MessageImage[], // F-25：多代理模式的图片走历史消息（hub 已落库 user 消息），worker 规划用文本
): AsyncIterable<AgentEvent> {
  const usageTotal: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const maxReviewRetries = ctx.plan?.maxReviewRetries ?? DEFAULT_MAX_REVIEW_RETRIES;
  let plan: Plan | undefined;
  let runRow: PlanRunRow | undefined;
  let round = 0;
  try {
    // 断点恢复优先于重新规划：plan_runs 存 Plan 快照，tasks 存节点权威状态
    let prepared: ReturnType<typeof preparePlanRun>;
    try {
      prepared = preparePlanRun(ctx, userInput);
    } catch (e) {
      if (e instanceof PlanRunLockedError) {
        yield { type: 'error', message: e.message, fatal: false };
        return;
      }
      throw e;
    }

    if (prepared.resumed) {
      plan = prepared.resumed.plan;
      runRow = prepared.resumed.row;
      round = prepared.resumed.round;
      yield { type: 'text_delta', text: `（恢复未完成的多代理计划：审查轮次 ${round}，${plan.nodes.filter((n) => n.status === 'done').length}/${plan.nodes.length} 节点已完成）\n` };
      yield { type: 'plan_created', plan: snapshot(plan) };
    } else {
      if (prepared.explicit) {
        yield { type: 'text_delta', text: '（当前会话没有可恢复的未完成计划）\n' };
        return;
      }

      // ① Planner：产出 DAG（规划调用属编排段用量，结算入预算与事件流）
      if (ctx.signal.aborted) throw new Error('aborted by user');
      const planUsage = usageAccumulator();
      plan = await buildPlan(ctx.provider, ctx.model, userInput, {
        signal: ctx.signal,
        onUsage: planUsage.onUsage,
      });
      yield* settleUsage(ctx, planUsage.total, ctx.model);
      addUsage(usageTotal, planUsage.total);

      // ①' F-14 计划确认流（multi-agent 与 plan-execute 同源）：批准 / 编辑 / 拒绝
      if (ctx.planApproval) {
        const { decision, problems } = await requestApproval(ctx, plan);
        if (decision.kind === 'reject') {
          yield { type: 'text_delta', text: '（已按你的要求取消执行该计划）\n' };
          return;
        }
        if (problems && problems.length > 0) {
          yield { type: 'text_delta', text: `（编辑后的计划无效，已回退原计划：${problems[0]}）\n` };
        }
        if (decision.kind === 'edit') plan = decision.plan;
      }

      runRow = startPlanRun(ctx, userInput, plan);
      yield { type: 'plan_created', plan: snapshot(plan) };
    }

    // ② 执行 ↔ 审查 闭环
    let verdict: ReviewVerdict | undefined;
    while (true) {
      if (ctx.signal.aborted) break;

      // Worker Pool 并行执行（worker 的 usage 同步累计入 done.usage）。
      // 恢复时若崩溃发生在执行后 / 审查前，可能没有 pending 节点：直接回到审查阶段。
      if (plan.nodes.some((n) => n.status === 'pending')) {
        const pump = createEventPump();
        const poolRun = runPlanWithPool(ctx, plan, { onEvent: pump.push }).finally(pump.close);
        for await (const ev of pump.stream()) {
          if (ev.type === 'usage') addUsage(usageTotal, ev.usage);
          yield ev;
        }
        await poolRun;
        updatePlanRun(ctx, runRow, plan, round);
      }
      if (ctx.signal.aborted) break;

      // ③ Reviewer（主观）+ Verifier（客观）
      const reviewUsage = usageAccumulator();
      const input = {
        provider: ctx.provider,
        model: ctx.model,
        signal: ctx.signal,
        registry: ctx.registry,
        toolContext: ctx.toolContext,
        plan,
        onUsage: reviewUsage.onUsage,
      };
      const [subjective, objective] = await Promise.all([
        review(input),
        verify(input),
      ]);
      yield* settleUsage(ctx, reviewUsage.total, ctx.model);
      addUsage(usageTotal, reviewUsage.total);
      verdict = mergeVerdicts(subjective, objective);
      plan.revision++;
      updatePlanRun(ctx, runRow, plan, round);
      yield { type: 'review_verdict', verdict, revision: plan.revision };

      if (verdict.pass) break;
      if (round >= maxReviewRetries) break; // 超限：终止并汇报遗留问题

      // ④ 打回：失败节点重置为 pending，目标追加审查反馈后重新入队
      round++;
      const requeued = requeueFailed(plan, verdict);
      if (requeued.length === 0) break; // 无可重试节点
      ctx.tasks?.syncPlan(ctx.sessionId, plan); // 回 queued 落库；保留 checkpoint，completed 节点不回 queued
      updatePlanRun(ctx, runRow, plan, round);
      yield {
        type: 'plan_updated',
        plan: snapshot(plan),
        reason: `review round ${round}: ${requeued.map((n) => n.id).join(', ')} requeued`,
      };
    }

    if (ctx.signal.aborted) {
      if (isPauseAbort(ctx.signal) && plan) updatePlanRun(ctx, runRow, plan, round);
      else finishPlanRun(ctx, runRow, 'canceled', 'aborted by user');
      yield { type: 'error', message: 'aborted by user', fatal: false };
      return;
    }

    // ⑤ Orchestrator 汇总（超限时列出遗留问题）
    if (verdict && !verdict.pass) {
      const leftovers = verdict.failures.map((f) => `- ${f.nodeId}: ${f.reason}`).join('\n');
      finishPlanRun(ctx, runRow, 'failed', `review failed after ${round} retries`);
      yield {
        type: 'text_delta',
        text: `质量审查未通过（已重试 ${round} 次），以下问题遗留：\n${leftovers}\n${verdict.feedback ?? ''}`,
      };
      return;
    }
    yield* summarize(ctx, plan, usageTotal);
    finishPlanRun(ctx, runRow, 'completed');
  } catch (e) {
    const err = e as Error;
    if (ctx.signal.aborted) {
      if (isPauseAbort(ctx.signal) && plan) updatePlanRun(ctx, runRow, plan, round);
      else finishPlanRun(ctx, runRow, 'canceled', 'aborted by user');
      yield { type: 'error', message: 'aborted by user', fatal: false };
    } else {
      // 非中止错误保留 active run：Provider / Reviewer / Summarizer  transient failure 后可显式续跑。
      yield { type: 'error', message: err.message, fatal: true };
    }
  } finally {
    yield { type: 'done', usage: usageTotal };
  }
}

/**
 * 计划确认请求（multi-agent 路径）：编辑后的 DAG 经 validatePlan 校验，
 * 非法时保留原计划继续执行（problems 带回，由调用方提示）；
 * 确认流自身故障降级自动批准，不阻塞编排。
 */
async function requestApproval(
  ctx: RunContext,
  plan: Plan,
): Promise<{ decision: PlanDecision; problems?: string[] }> {
  const request = { id: `plan_${ctx.sessionId}_${Date.now()}`, plan: snapshot(plan) };
  let decision: PlanDecision;
  try {
    decision = await ctx.planApproval!(request);
  } catch {
    return { decision: { kind: 'approve' } };
  }
  if (decision.kind === 'edit') {
    const problems = validatePlan(decision.plan);
    if (problems.length > 0) return { decision: { kind: 'approve' }, problems }; // 编辑后 DAG 非法 → 保留原计划
  }
  return { decision };
}

/**
 * 审查不通过 → 重置失败节点（含 verifier 的 *tests 失败映射到全部代码产出节点）。
 * 返回被重置的节点（retries 保留，由 worker 的 EXEC_RETRY_CAP 与 maxReviewRetries 共同限流）。
 */
export function requeueFailed(plan: Plan, verdict: ReviewVerdict) {
  const byId = new Map(plan.nodes.map((n) => [n.id, n]));
  const requeued: TaskNode[] = [];
  const feedbackByNode = new Map<string, string>();

  for (const f of verdict.failures) {
    if (f.nodeId === '*tests') {
      // 客观验证失败：重跑所有产出代码的已完成节点
      for (const n of plan.nodes) {
        if (n.status === 'done' && (n.role === 'worker' || n.role === 'tool-caller')) {
          feedbackByNode.set(n.id, f.reason);
        }
      }
    } else if (f.nodeId === 'plan') {
      continue; // 全局反馈只进 feedback，不定向
    } else {
      feedbackByNode.set(f.nodeId, f.reason);
    }
  }

  for (const [id, reason] of feedbackByNode) {
    const node = byId.get(id);
    if (!node || node.status === 'skipped') continue;
    node.status = 'pending';
    node.error = undefined;
    node.result = undefined;
    node.goal = `${stripFeedback(node.goal)}\n（Reviewer 反馈，请修正：${reason}）`;
    requeued.push(node);
  }

  // 上游被审查打回重跑时，原先仅因该上游失败而跳过的下游应恢复 pending；
  // 仍有失败/跳过上游的节点保持 skipped，避免把真正不可达的分支复活。
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of plan.nodes) {
      if (n.status !== 'skipped') continue;
      // critical 失败的连带跳过只有在该 critical 节点本身被重跑时才可恢复；
      // 否则即使节点无依赖，也不能绕过 critical 终止语义。
      const criticalSkip = n.error?.match(/^critical node (.+?) failed$/);
      if (criticalSkip && byId.get(criticalSkip[1]!)?.status !== 'pending') continue;
      const deps = n.deps ?? [];
      const blocked = deps.some((dep) => {
        const status = byId.get(dep)?.status;
        return status === 'failed' || status === 'skipped';
      });
      if (!blocked) {
        n.status = 'pending';
        n.error = undefined;
        changed = true;
      }
    }
  }
  return requeued;
}

function stripFeedback(goal: string): string {
  return goal.split('\n（Reviewer 反馈')[0]!;
}

function snapshot(plan: Plan): Plan {
  return { ...plan, nodes: plan.nodes.map((n) => ({ ...n })) };
}
