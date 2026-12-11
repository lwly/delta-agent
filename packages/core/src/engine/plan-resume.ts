/**
 * 长任务断点恢复辅助：把 plan_runs 的 Plan 级快照与 tasks 的节点级权威状态
 * 合并回内存 DAG。恢复语义：
 * - completed → done，不重跑；
 * - queued / 已回收的 running → pending，继续调度；
 * - failed / skipped 保持终态，由 plan-execute 汇总或 multi-agent Reviewer 决定；
 * - checkpoint 留在 tasks 行内，节点重跑时由 runSubTask 注入续跑提示。
 */
import type { Plan, TaskNode } from '@delta/shared';
import { PlanRunStore, type PlanRunRow } from '../session/plan-runs.js';
import { skipDownstream, validatePlan } from './plan.js';
import { EXEC_RETRY_CAP } from './worker-pool.js';
import type { RunContext } from './react.js';

export class PlanRunLockedError extends Error {
  constructor(nodeIds: string[]) {
    super(`计划节点仍持有有效租约（${nodeIds.join(', ')}），可能存在其他进程正在执行；请稍后重试恢复`);
    this.name = 'PlanRunLockedError';
  }
}

export interface ResumedPlanRun {
  row: PlanRunRow;
  plan: Plan;
  round: number;
}

export interface PreparedPlanRun {
  store?: PlanRunStore;
  resumed?: ResumedPlanRun;
  explicit: boolean;
}

/** 短指令续跑识别。显式 ctx.plan.resume 优先；普通新任务文本不会命中。 */
export function isContinueIntent(input: string): boolean {
  const v = input.trim().toLowerCase().replace(/[。！!。.…\s]+$/g, '');
  return new Set([
    '继续',
    '继续执行',
    '继续完成',
    '接着做',
    '接着执行',
    'continue',
    'resume',
    'go on',
  ]).has(v);
}

export function planRunStoreFor(ctx: RunContext): PlanRunStore | undefined {
  return ctx.tasks ? new PlanRunStore(ctx.tasks.db) : undefined;
}

function clonePlan(plan: Plan): Plan {
  return JSON.parse(JSON.stringify(plan)) as Plan;
}

function parsePersistedNode(rowJson: string): TaskNode | undefined {
  try {
    const node = JSON.parse(rowJson) as TaskNode;
    return node && typeof node.id === 'string' ? node : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 用 tasks 表权威状态水合 Plan 快照。
 * row.node_json 同步结构字段（Reviewer 反馈可能已追加进 goal），状态列再覆盖执行状态。
 */
export function hydratePlanFromTasks(ctx: RunContext, storedPlan: Plan): Plan {
  const plan = clonePlan(storedPlan);
  if (!ctx.tasks) return plan;
  const rows = ctx.tasks.list(ctx.sessionId);
  const byNodeId = new Map(rows.map((r) => [r.node_id, r]));

  for (const node of plan.nodes) {
    const row = byNodeId.get(node.id);
    if (!row) continue;
    const persisted = parsePersistedNode(row.node_json);
    if (persisted) {
      node.goal = persisted.goal || node.goal;
      node.deps = Array.isArray(persisted.deps) ? persisted.deps : node.deps;
      node.suggestedTools = Array.isArray(persisted.suggestedTools) ? persisted.suggestedTools : node.suggestedTools;
      node.role = persisted.role ?? node.role;
      node.critical = persisted.critical ?? node.critical;
    }
    node.retries = row.retries;
    if (row.status === 'completed') {
      node.status = 'done';
      node.result = row.result ?? node.result;
      node.error = undefined;
    } else if (row.status === 'failed') {
      const text = row.result ?? 'failed';
      if (text.startsWith('skipped:')) {
        node.status = 'skipped';
        node.error = text.slice('skipped:'.length).trim();
        node.result = undefined;
      } else if (row.retries < EXEC_RETRY_CAP) {
        // 崩溃可能落在「worker 第一次失败落库 → requeue」之间；未达执行重试上限时恢复为 queued。
        ctx.tasks.requeue(ctx.sessionId, node.id);
        node.status = 'pending';
        node.result = undefined;
        node.error = undefined;
      } else {
        node.status = 'failed';
        node.error = text;
        node.result = undefined;
      }
    } else if (row.status === 'canceled') {
      node.status = 'failed';
      node.error = row.result ?? 'canceled';
      node.result = undefined;
    } else {
      // queued；running 已在进入本函数前按租约回收/拦截
      node.status = 'pending';
      node.result = undefined;
      node.error = undefined;
    }
  }

  // 崩溃恰好落在「节点失败 → 后继跳过」之间时，补齐确定性的 skip 传播，避免恢复后死锁。
  for (const node of plan.nodes.filter((n) => n.status === 'failed')) {
    const marked = skipDownstream(plan.nodes, node.id);
    for (const m of marked) ctx.tasks.skip(ctx.sessionId, m.id, `upstream ${node.id} failed`);
  }
  const critical = plan.nodes.find((n) => n.critical && n.status === 'failed');
  if (critical) {
    for (const n of plan.nodes) {
      if (n.status === 'pending') {
        n.status = 'skipped';
        n.error = `critical node ${critical.id} failed`;
        ctx.tasks.skip(ctx.sessionId, n.id, `critical node ${critical.id} failed`);
      }
    }
  }
  return plan;
}

/**
 * 查找并恢复当前会话的 active Plan。
 * 命中条件：显式 resume / 短续跑指令 / 输入与原任务完全一致；模式必须相同。
 */
export function preparePlanRun(ctx: RunContext, userInput: string): PreparedPlanRun {
  const store = planRunStoreFor(ctx);
  const explicit = ctx.plan?.resume === true;
  if (!store || !ctx.tasks) return { explicit };
  const row = store.active(ctx.sessionId);
  if (!row || row.mode !== ctx.mode) return { store, explicit };
  const wanted = explicit || isContinueIntent(userInput) || row.input.trim() === userInput.trim();
  if (!wanted) return { store, explicit };

  const storedPlan = store.parsePlan(row);
  if (!storedPlan) {
    store.finish(row.id, 'failed', 'corrupt plan snapshot');
    throw new Error('可恢复计划的快照已损坏，已终结该运行');
  }

  // 先按租约回收孤儿；仍 running 的节点可能属于另一个存活进程，不能抢占。
  ctx.tasks.recoverOrphans(ctx.sessionId);
  const nodeIds = new Set(storedPlan.nodes.map((n) => n.id));
  const locked = ctx.tasks
    .list(ctx.sessionId)
    .filter((r) => nodeIds.has(r.node_id) && r.status === 'running')
    .map((r) => r.node_id);
  if (locked.length > 0) throw new PlanRunLockedError(locked);

  const plan = hydratePlanFromTasks(ctx, storedPlan);
  const problems = validatePlan(plan);
  if (problems.length > 0) {
    store.finish(row.id, 'failed', `invalid persisted plan: ${problems[0]}`);
    throw new Error(`可恢复计划结构无效：${problems[0]}`);
  }
  return { store, explicit, resumed: { row, plan, round: row.round } };
}

/**
 * 新 Plan 落库并开启 active run。同一会话同时只允许一个 DAG：旧 queued/running
 * 节点先取消，active run 在 PlanRunStore.create 内原子终结，随后 createPlan 覆盖同 id 节点。
 */
export function startPlanRun(ctx: RunContext, userInput: string, plan: Plan): PlanRunRow | undefined {
  if (!ctx.tasks) return undefined;
  ctx.tasks.cancelSession(ctx.sessionId);
  ctx.tasks.createPlan(ctx.sessionId, plan);
  return planRunStoreFor(ctx)?.create({ sessionId: ctx.sessionId, mode: ctx.mode, input: userInput, plan });
}

export function updatePlanRun(ctx: RunContext, row: PlanRunRow | undefined, plan: Plan, round: number): void {
  if (!row) return;
  planRunStoreFor(ctx)?.update(row.id, plan, round);
}

export function finishPlanRun(
  ctx: RunContext,
  row: PlanRunRow | undefined,
  status: 'completed' | 'failed' | 'canceled',
  error?: string,
): void {
  if (!row) return;
  planRunStoreFor(ctx)?.finish(row.id, status, error);
}
