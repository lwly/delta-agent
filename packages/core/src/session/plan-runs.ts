/**
 * Plan 级运行持久化（长任务断点续跑）。
 *
 * tasks 表只描述 DAG 节点状态；本模块的 plan_runs 表描述「这一轮 Plan」本身：
 * 原始输入、模式、Plan 快照、审查轮次与运行状态。进程崩溃后，引擎可用
 * plan_runs + tasks 重建内存 DAG，并继续执行 / 审查 / 汇总，而不是重新规划。
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Plan } from '@delta/shared';

export type PlanRunStatus = 'active' | 'completed' | 'failed' | 'canceled';

export interface PlanRunRow {
  id: string;
  session_id: string;
  mode: string;
  input: string;
  goal: string;
  status: PlanRunStatus;
  plan_json: string;
  round: number;
  revision: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

export class PlanRunStore {
  constructor(private readonly db: Database.Database) {}

  /**
   * 创建新的 active run。同一会话只保留一个 active run：新 Plan 开始即
   * 原子终结旧 active（superseded 以 canceled 表示），避免 tasks 节点行被新 Plan
   * 覆盖后，旧 run 被错误恢复成不一致状态。
   */
  create(input: { sessionId: string; mode: string; input: string; plan: Plan; round?: number }): PlanRunRow {
    const now = Date.now();
    const id = `pr_${randomUUID()}`;
    const tx = this.db.transaction(() => {
      this.cancelActive(input.sessionId, 'superseded by new plan');
      this.db
        .prepare(
          `INSERT INTO plan_runs (id, session_id, mode, input, goal, status, plan_json, round, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.sessionId,
          input.mode,
          input.input,
          input.plan.goal,
          JSON.stringify(input.plan),
          input.round ?? 0,
          input.plan.revision,
          now,
          now,
        );
    });
    tx();
    return this.get(id)!;
  }

  get(id: string): PlanRunRow | undefined {
    return this.db.prepare('SELECT * FROM plan_runs WHERE id = ?').get(id) as PlanRunRow | undefined;
  }

  /** 会话当前 active run（正常唯一；异常多行时取最近更新的一行）。 */
  active(sessionId: string): PlanRunRow | undefined {
    return this.db
      .prepare("SELECT * FROM plan_runs WHERE session_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1")
      .get(sessionId) as PlanRunRow | undefined;
  }

  /** active 快照随执行进度更新；终态行不再覆写。 */
  update(id: string, plan: Plan, round: number): void {
    this.db
      .prepare(
        `UPDATE plan_runs SET plan_json = ?, goal = ?, revision = ?, round = ?, updated_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(JSON.stringify(plan), plan.goal, plan.revision, round, Date.now(), id);
  }

  finish(id: string, status: Exclude<PlanRunStatus, 'active'>, error?: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE plan_runs SET status = ?, last_error = ?, updated_at = ?, finished_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(status, error ?? null, now, now, id);
  }

  cancelActive(sessionId: string, reason = 'canceled'): number {
    const now = Date.now();
    return this.db
      .prepare(
        `UPDATE plan_runs SET status = 'canceled', last_error = ?, updated_at = ?, finished_at = ?
         WHERE session_id = ? AND status = 'active'`,
      )
      .run(reason, now, now, sessionId).changes;
  }

  /** 解析 Plan 快照；损坏 JSON 返回 undefined，由调用方按不可恢复处理。 */
  parsePlan(row: PlanRunRow): Plan | undefined {
    try {
      const plan = JSON.parse(row.plan_json) as Plan;
      if (!plan || typeof plan.goal !== 'string' || !Array.isArray(plan.nodes)) return undefined;
      return plan;
    } catch {
      return undefined;
    }
  }
}
