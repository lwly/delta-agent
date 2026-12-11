/**
 * 任务持久化与可靠恢复（agent-modes-design §6）
 * 状态机：queued → running → completed | failed | canceled
 *         running --租约过期/心跳丢失（崩溃恢复）--> queued（孤儿重排，retries+1）
 * 口诀：状态落库 + 租约心跳，让任务崩溃后可恢复。
 *
 * 【术语锚点】本模块的 Task 指的是 **Plan 节点任务**（F-15b plan-execute 的
 * `tasks` 表，见 docs/architecture-glossary.md §3），不是 worker_tasks 委派任务
 * （router/）也不是 cron 定时任务（cron/）。
 */
import type { Plan, TaskNode } from '@delta/shared';
import type Database from 'better-sqlite3';

export const LEASE_MS = 60_000;
export const HEARTBEAT_MS = 15_000;

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled';

export interface TaskRow {
  id: string;
  session_id: string;
  plan_revision: number;
  node_id: string;
  node_json: string;
  status: TaskStatus;
  worker_id: string | null;
  lease_until: number | null;
  heartbeat_at: number | null;
  retries: number;
  checkpoint_json: string | null;
  result: string | null;
  updated_at: number;
}

/** 任务 id：会话内节点唯一（重规划时覆盖 node_json 并回 queued）。 */
export function taskId(sessionId: string, nodeId: string): string {
  return `${sessionId}:${nodeId}`;
}

/**
 * 节点执行 checkpoint（agent-modes-design §6 幂等行）：
 * 已完成步骤 + 已变更文件清单。重试/崩溃恢复时注入子任务，
 * 让其跳过已完成步骤，避免重复副作用（幂等）。
 */
export interface TaskCheckpoint {
  /** 已完成的步骤（按发生顺序，如 `write_file(src/a.ts)`） */
  steps: string[];
  /** 已成功写入/修改的文件路径 */
  files: string[];
  updatedAt: number;
}

export function emptyCheckpoint(): TaskCheckpoint {
  return { steps: [], files: [], updatedAt: Date.now() };
}

/**
 * TaskStore：与 SessionStore 同库（复用其 SQLite 连接），原子状态迁移。
 *
 * 【术语锚点】语义更精确的别名：`PlanTaskStore`（架构收口 T3 / glossary §11）——
 * 本类管理的是 Plan 节点任务而非 worker_tasks 委派任务；新代码优先用别名，
 * 旧名 `TaskStore` 保留兼容（同一类型，零行为差异）。
 */
export class TaskStore {
  constructor(readonly db: Database.Database) {}

  /** 计划落库（重规划时 revision 覆盖并将节点回 queued，retries 清零）。 */
  createPlan(sessionId: string, plan: Plan): void {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      for (const node of plan.nodes) {
        this.db
          .prepare(
            `INSERT INTO tasks (id, session_id, plan_revision, node_id, node_json, status, worker_id, lease_until, heartbeat_at, retries, updated_at)
             VALUES (?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, 0, ?)
             ON CONFLICT(id) DO UPDATE SET
               node_json = excluded.node_json,
               plan_revision = excluded.plan_revision,
               status = 'queued',
               worker_id = NULL,
               lease_until = NULL,
               heartbeat_at = NULL,
               result = NULL,
               checkpoint_json = NULL,
               updated_at = excluded.updated_at`,
          )
          .run(taskId(sessionId, node.id), sessionId, plan.revision, node.id, JSON.stringify(node), now);
      }
    });
    tx();
  }

  /**
   * 按内存 Plan 当前状态同步节点行（审查打回 / 断点恢复用）。
   * 与 createPlan 的「重规划重置」不同：保留 checkpoint，且 done/failed/skipped
   * 节点不会被误回 queued，保证崩溃恢复时 DB 状态与内存 DAG 一致。
   */
  syncPlan(sessionId: string, plan: Plan): void {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      for (const node of plan.nodes) {
        const status: TaskStatus =
          node.status === 'done'
            ? 'completed'
            : node.status === 'failed' || node.status === 'skipped'
              ? 'failed'
              : 'queued';
        const result =
          node.status === 'done'
            ? (node.result ?? '')
            : node.status === 'skipped'
              ? `skipped: ${node.error ?? 'skipped'}`
              : node.status === 'failed'
                ? (node.error ?? 'failed')
                : null;
        this.db
          .prepare(
            `INSERT INTO tasks (id, session_id, plan_revision, node_id, node_json, status, worker_id, lease_until, heartbeat_at, retries, result, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               node_json = excluded.node_json,
               plan_revision = excluded.plan_revision,
               status = excluded.status,
               worker_id = NULL,
               lease_until = NULL,
               heartbeat_at = NULL,
               retries = excluded.retries,
               result = excluded.result,
               updated_at = excluded.updated_at`,
          )
          .run(taskId(sessionId, node.id), sessionId, plan.revision, node.id, JSON.stringify(node), status, node.retries, result, now);
      }
    });
    tx();
  }

  get(sessionId: string, nodeId: string): TaskRow | undefined {
    return this.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId(sessionId, nodeId)) as TaskRow | undefined;
  }

  list(sessionId: string): TaskRow[] {
    return this.db
      .prepare('SELECT * FROM tasks WHERE session_id = ? ORDER BY node_id ASC')
      .all(sessionId) as TaskRow[];
  }

  /** worker 竞争领取：queued → running（带租约）。返回是否领取成功。 */
  claim(sessionId: string, nodeId: string, workerId: string, leaseMs = LEASE_MS): boolean {
    const now = Date.now();
    const r = this.db
      .prepare(
        `UPDATE tasks SET status = 'running', worker_id = ?, lease_until = ?, heartbeat_at = ?, updated_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(workerId, now + leaseMs, now, now, taskId(sessionId, nodeId));
    return r.changes > 0;
  }

  /** 心跳 + 续租（仅运行中且 worker 匹配时生效）。 */
  heartbeat(sessionId: string, nodeId: string, workerId: string, leaseMs = LEASE_MS): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks SET heartbeat_at = ?, lease_until = ?, updated_at = ?
         WHERE id = ? AND status = 'running' AND worker_id = ?`,
      )
      .run(now, now + leaseMs, now, taskId(sessionId, nodeId), workerId);
  }

  /** 幂等 checkpoint：已完成步骤/文件变更清单（重试前可回滚或跳过）。 */
  checkpoint(sessionId: string, nodeId: string, checkpoint: unknown): void {
    this.db
      .prepare('UPDATE tasks SET checkpoint_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(checkpoint), Date.now(), taskId(sessionId, nodeId));
  }

  /** 读取 checkpoint（损坏/缺失返回 undefined，不阻断重试）。 */
  getCheckpoint(sessionId: string, nodeId: string): TaskCheckpoint | undefined {
    const row = this.get(sessionId, nodeId);
    if (!row?.checkpoint_json) return undefined;
    try {
      const cp = JSON.parse(row.checkpoint_json) as TaskCheckpoint;
      if (!Array.isArray(cp.steps) || !Array.isArray(cp.files)) return undefined;
      return { steps: cp.steps, files: cp.files, updatedAt: Number(cp.updatedAt) || 0 };
    } catch {
      return undefined;
    }
  }

  complete(sessionId: string, nodeId: string, result: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks SET status = 'completed', result = ?, lease_until = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(result, now, taskId(sessionId, nodeId));
  }

  fail(sessionId: string, nodeId: string, retries: number, error: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks SET status = 'failed', retries = ?, result = ?, lease_until = NULL, worker_id = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(retries, error, now, taskId(sessionId, nodeId));
  }

  /** 重试回队：failed → queued（retries 保留，供上限判断）。 */
  requeue(sessionId: string, nodeId: string): boolean {
    const now = Date.now();
    const r = this.db
      .prepare(
        `UPDATE tasks SET status = 'queued', worker_id = NULL, lease_until = NULL, updated_at = ?
         WHERE id = ? AND status = 'failed'`,
      )
      .run(now, taskId(sessionId, nodeId));
    return r.changes > 0;
  }

  /** 用户暂停：running → queued。与崩溃 requeue 不同，不增加 retries、不视为失败。 */
  requeueRunning(sessionId: string, nodeId: string): boolean {
    const now = Date.now();
    const r = this.db
      .prepare(
        `UPDATE tasks SET status = 'queued', worker_id = NULL, lease_until = NULL, heartbeat_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(now, taskId(sessionId, nodeId));
    return r.changes > 0;
  }

  skip(sessionId: string, nodeId: string, reason: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks SET status = 'failed', result = ?, lease_until = NULL, worker_id = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(`skipped: ${reason}`, now, taskId(sessionId, nodeId));
  }

  /** 用户取消/会话删除级联：运行中与排队中的任务全部 canceled。 */
  cancelSession(sessionId: string): number {
    const now = Date.now();
    const r = this.db
      .prepare(
        `UPDATE tasks SET status = 'canceled', lease_until = NULL, worker_id = NULL, updated_at = ?
         WHERE session_id = ? AND status IN ('queued', 'running')`,
      )
      .run(now, sessionId);
    return r.changes;
  }

  /**
   * 崩溃恢复：running 且租约过期 → 视为孤儿，回 queued（retries+1）。
   * 启动时调用（不传 sessionId 则全库扫描）。
   */
  recoverOrphans(sessionId?: string): number {
    const now = Date.now();
    const rows = (
      sessionId
        ? this.db.prepare(`SELECT id, worker_id FROM tasks WHERE session_id = ? AND status = 'running'`).all(sessionId)
        : this.db.prepare(`SELECT id, worker_id FROM tasks WHERE status = 'running'`).all()
    ) as Array<{ id: string; worker_id: string | null }>;
    let n = 0;
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        const lease = this.db.prepare('SELECT lease_until FROM tasks WHERE id = ?').get(row.id) as
          | { lease_until: number | null }
          | undefined;
        if (!lease || lease.lease_until === null || lease.lease_until <= now) {
          this.db
            .prepare(
              `UPDATE tasks SET status = 'queued', worker_id = NULL, lease_until = NULL, heartbeat_at = NULL,
               retries = retries + 1, updated_at = ? WHERE id = ?`,
            )
            .run(now, row.id);
          n++;
        }
      }
    });
    tx();
    return n;
  }

  /** 恢复排队任务（启动/续跑时重建调度队列）。 */
  pendingNodes(sessionId: string): TaskNode[] {
    return (this.list(sessionId) as TaskRow[])
      .filter((r) => r.status === 'queued')
      .map((r) => JSON.parse(r.node_json) as TaskNode);
  }
}

/** PlanTaskStore = TaskStore 的语义精确别名（架构收口 T3 / glossary §11：本模块是 Plan 节点任务，非 worker_tasks）。 */
export type PlanTaskStore = TaskStore;
