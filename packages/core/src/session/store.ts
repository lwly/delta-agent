import Database from 'better-sqlite3';
import * as path from 'node:path';
import * as fs from 'node:fs';
import type { ChatMessage } from '@delta/shared';
import { migrate } from './migrations.js';

/** 架构收口 T2：sessions.kind 枚举（列表过滤用；kind 本身不可变，见裁决 Q1） */
export type SessionKind = 'chat' | 'router' | 'worker';

export interface SessionRow {
  id: string;
  project_id: string;
  title: string;
  mode: string;
  model: string;
  status: string;
  created_at: string;
  updated_at: string;
  /** F-37（v4）：worktree 绑定路径；NULL = 主工作区 */
  worktree_path: string | null;
  /** F-37（v4）：切入 worktree 时的分支（恢复校验/展示用） */
  worktree_branch: string | null;
  /** F-39（v5）：绑定专家 name；NULL = 无专家 */
  expert: string | null;
  /** F-39（v5）：'agent' | 'team'；NULL = 无专家 */
  expert_type: string | null;
  /** F-55（v6）：外部会话 resume 令牌（CLI 侧 session id）；NULL = 非外部会话或尚未建立 */
  external_id: string | null;
  /** F-55（v6）：外部 agent 虚拟 id（cli:* / acp:*）；与 external_id 成对写入 */
  external_agent: string | null;
  /** F-58（v7）：会话种类 'chat' | 'router' | 'worker'；历史行为 'chat' */
  kind: string;
  /** F-58（v7）：仅 UI 标签（任务台展示），不进 prompt、不参与任何引擎分支 */
  role_label: string | null;
  /** F-58（v7）：worker 会话反查所属任务（worker_tasks.id）；router/chat 会话为 NULL */
  task_id: string | null;
}

/** 会话列清单：4 处 SELECT 共用一份，避免加列时漏改（F-39 §6.5） */
const SESSION_COLUMNS = [
  'id',
  'project_id',
  'title',
  'mode',
  'model',
  'status',
  'created_at',
  'updated_at',
  'worktree_path',
  'worktree_branch',
  'expert',
  'expert_type',
  'external_id',
  'external_agent',
  'kind',
  'role_label',
  'task_id',
] as const;

const sessionColumns = (prefix = ''): string => SESSION_COLUMNS.map((c) => `${prefix}${c}`).join(', ');

export interface ProjectRow {
  id: string;
  name: string;
  root_path: string;
  created_at: string;
  session_count: number;
}

export interface TrashItem {
  kind: 'project' | 'session';
  id: string;
  name: string;
  deleted_at: string;
  /** session 项携带所属项目（恢复前校验项目存活） */
  project_id?: string;
}

/**
 * SQLite persistence (better-sqlite3, WAL mode).
 * Soft-delete via deleted_at; raw messages are never destroyed except by
 * explicit hard purge (回收站 30 天策略属 M4 Web 交付范围).
 */
export class SessionStore {
  readonly db: Database.Database;
  readonly file: string;
  /** F-35：打开时自动迁移后的 schema 版本 */
  readonly schemaVersion: number;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.file = dbPath;
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.schemaVersion = migrate(this.db).to;
  }

  close(): void {
    this.db.close();
  }

  // ── projects ──────────────────────────────────────────────────────────────

  findProjectByRoot(rootPath: string): { id: string; name: string; root_path: string } | undefined {
    return this.db
      .prepare('SELECT id, name, root_path FROM projects WHERE root_path = ? AND deleted_at IS NULL')
      .get(path.resolve(rootPath)) as { id: string; name: string; root_path: string } | undefined;
  }

  /**
   * 复活同路径的软删除项目：UNIQUE(root_path) 不区分软删行，
   * 不复活会导致重新注册同一路径时 INSERT 撞唯一索引（serve 启动崩溃）。
   */
  reviveProjectByRoot(rootPath: string): { id: string; name: string } | undefined {
    return this.db
      .prepare(
        `UPDATE projects SET deleted_at = NULL
         WHERE root_path = ? AND deleted_at IS NOT NULL
         RETURNING id, name`,
      )
      .get(path.resolve(rootPath)) as { id: string; name: string } | undefined;
  }

  createProject(id: string, name: string, rootPath: string): void {
    this.db
      .prepare('INSERT INTO projects (id, name, root_path, created_at) VALUES (?, ?, ?, ?)')
      .run(id, name, path.resolve(rootPath), new Date().toISOString());
  }

  /** Live projects with per-project live session counts. */
  listProjects(opts: { chatOnly?: boolean } = {}): ProjectRow[] {
    // 架构收口 T2（B2 裁决）：chatOnly=true 时 session_count 只计 chat 会话
    // （Web 侧栏口径）；不传仍按全量计数（旧客户端兼容）。
    const countSubquery = opts.chatOnly
      ? `(SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.deleted_at IS NULL AND s.kind = 'chat') AS session_count`
      : `(SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.deleted_at IS NULL) AS session_count`;
    return this.db.prepare(
      `SELECT p.id, p.name, p.root_path, p.created_at,
              ${countSubquery}
       FROM projects p WHERE p.deleted_at IS NULL ORDER BY p.created_at ASC`,
    ).all() as ProjectRow[];
  }

  getProject(id: string, opts: { chatOnly?: boolean } = {}): ProjectRow | undefined {
    const countSubquery = opts.chatOnly
      ? `(SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.deleted_at IS NULL AND s.kind = 'chat') AS session_count`
      : `(SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.deleted_at IS NULL) AS session_count`;
    return this.db.prepare(
      `SELECT p.id, p.name, p.root_path, p.created_at,
              ${countSubquery}
       FROM projects p WHERE p.id = ? AND p.deleted_at IS NULL`,
    ).get(id) as ProjectRow | undefined;
  }

  /** 项目重命名（侧栏更多菜单）。 */
  renameProject(id: string, name: string): void {
    const r = this.db
      .prepare('UPDATE projects SET name = ? WHERE id = ? AND deleted_at IS NULL')
      .run(name, id);
    if (r.changes === 0) throw new Error('project not found');
  }

  // ── sessions ──────────────────────────────────────────────────────────────

  createSession(row: {
    id: string;
    projectId: string;
    title?: string;
    mode?: string;
    model?: string;
    expert?: string | null;
    expertType?: 'agent' | 'team' | null;
  }): SessionRow {
    if (row.expertType != null && row.expertType !== 'agent' && row.expertType !== 'team') {
      throw new Error(`非法的 expert_type：${row.expertType}（只允许 agent / team）`);
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, title, mode, model, status, created_at, updated_at, expert, expert_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.projectId,
        row.title ?? 'New session',
        row.mode ?? 'react',
        row.model ?? '',
        'active',
        now,
        now,
        row.expert ?? null,
        row.expertType ?? null,
      );
    return this.getSession(row.id)!;
  }

  getSession(id: string): SessionRow | undefined {
    return this.db
      .prepare(`SELECT ${sessionColumns()} FROM sessions WHERE id = ? AND deleted_at IS NULL`)
      .get(id) as SessionRow | undefined;
  }

  /**
   * 架构收口 T2：kinds 缺省 undefined = 全量（旧客户端兼容口径，D2 裁决——
   * core 不改缺省，过滤只由 Web 显式发起）；传数组时追加 AND kind IN (...)。
   */
  listSessions(projectId: string, opts: { kinds?: SessionKind[] } = {}): SessionRow[] {
    const kindClause = opts.kinds?.length
      ? ` AND kind IN (${opts.kinds.map(() => '?').join(',')})`
      : '';
    return this.db
      .prepare(
        `SELECT ${sessionColumns()} FROM sessions WHERE project_id = ? AND deleted_at IS NULL${kindClause} ORDER BY updated_at DESC`,
      )
      .all(...[projectId, ...(opts.kinds?.length ? opts.kinds : [])]) as SessionRow[];
  }

  /**
   * F-53 会话列表游标分页（updated_at DESC, id DESC 复合排序）。
   * before = 上一页末条游标（`${updated_at}|${id}`，同毫秒并列不丢页）。
   * 架构收口 T2：kinds 过滤后 has_more / next_cursor 基于过滤后集合计算；
   * 两条 SQL 分支的 args 顺序与占位符严格对齐。
   */
  listSessionsPage(
    projectId: string,
    opts: { before?: string; limit: number; kinds?: SessionKind[] },
  ): { sessions: SessionRow[]; has_more: boolean; next_cursor: string | null } {
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit)));
    const sep = opts.before?.lastIndexOf('|') ?? -1;
    const beforeAt = sep > 0 ? opts.before!.slice(0, sep) : undefined;
    const beforeId = sep > 0 ? opts.before!.slice(sep + 1) : undefined;
    const kinds = opts.kinds?.length ? opts.kinds : undefined;
    const kindClause = kinds ? ` AND kind IN (${kinds.map(() => '?').join(',')})` : '';
    const kindArgs = kinds ?? [];
    const sql = beforeAt
      ? `SELECT ${sessionColumns()} FROM sessions WHERE project_id = ? AND deleted_at IS NULL${kindClause}
         AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC, id DESC LIMIT ?`
      : `SELECT ${sessionColumns()} FROM sessions WHERE project_id = ? AND deleted_at IS NULL${kindClause}
         ORDER BY updated_at DESC, id DESC LIMIT ?`;
    const args = beforeAt
      ? [projectId, ...kindArgs, beforeAt, beforeAt, beforeId, limit + 1]
      : [projectId, ...kindArgs, limit + 1];
    const rows = this.db.prepare(sql).all(...args) as SessionRow[];
    const has_more = rows.length > limit;
    const sessions = has_more ? rows.slice(0, limit) : rows;
    const last = sessions[sessions.length - 1];
    return {
      sessions,
      has_more,
      next_cursor: has_more && last ? `${last.updated_at}|${last.id}` : null,
    };
  }

  /** F-39：团队专家绑定要求 mode=react（空会话就地改绑时校正）。 */
  setSessionMode(id: string, mode: string): void {
    this.db.prepare('UPDATE sessions SET mode = ?, updated_at = ? WHERE id = ?').run(mode, new Date().toISOString(), id);
  }

  /**
   * F-39：更新会话的专家绑定（两列同语句原子更新；NULL = 解绑）。
   * P0 仅 CLI 空会话解绑使用；Web 侧 P0 恒定新建会话（F-39-4）。
   */
  setSessionExpert(id: string, patch: { expert: string | null; expertType: 'agent' | 'team' | null }): void {
    this.db
      .prepare('UPDATE sessions SET expert = ?, expert_type = ?, updated_at = ? WHERE id = ?')
      .run(patch.expert, patch.expertType, new Date().toISOString(), id);
  }

  /**
   * F-37：更新会话的 worktree 绑定（两列同语句原子更新；NULL = 解绑回主工作区）。
   * 调用方经 SessionService.setSessionWorktree（校验会话存在）转发到这里。
   */
  setSessionWorktree(id: string, patch: { worktreePath?: string | null; worktreeBranch?: string | null }): void {
    this.db
      .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ?, updated_at = ? WHERE id = ?')
      .run(patch.worktreePath ?? null, patch.worktreeBranch ?? null, new Date().toISOString(), id);
  }

  /**
   * F-55（§8）：写入外部会话 resume 令牌（external_session 上报时调用，覆盖式更新）。
   * agentId = 会话 model 虚拟 id（cli:* / acp:*），两列成对落库；CLI 侧 session id
   * 只作 resume 令牌存储（下一轮 send 时读回注入），绝不读 CLI 自己的历史文件。
   */
  setSessionExternal(sessionId: string, externalId: string, agentId: string): void {
    this.db
      .prepare('UPDATE sessions SET external_id = ?, external_agent = ?, updated_at = ? WHERE id = ?')
      .run(externalId, agentId, new Date().toISOString(), sessionId);
  }

  /**
   * F-58（裁决 Q1）：写入会话种类。只允许服务端在建会话流程中调用一次——
   * kind 建后不可变（router 改回 chat 等于把执行工具还给已积累调度上下文的会话），
   * 不得提供任何 PATCH / 客户端写入口。
   */
  setSessionKind(id: string, kind: 'chat' | 'router' | 'worker'): void {
    const r = this.db
      .prepare('UPDATE sessions SET kind = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
      .run(kind, new Date().toISOString(), id);
    if (r.changes === 0) throw new Error('session not found');
  }

  /** F-58：worker 会话反查所属任务（worker_tasks.id）；NULL = 解除关联。 */
  setSessionTask(id: string, taskId: string | null): void {
    const r = this.db
      .prepare('UPDATE sessions SET task_id = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
      .run(taskId, new Date().toISOString(), id);
    if (r.changes === 0) throw new Error('session not found');
  }

  touchSession(id: string, patch: { title?: string; status?: string; model?: string }): void {
    const sets: string[] = ['updated_at = ?'];
    const vals: unknown[] = [new Date().toISOString()];
    if (patch.title !== undefined) { sets.push('title = ?'); vals.push(patch.title); }
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(patch.status); }
    // F-56：会话模型可中途切换（含 cli:/acp: 外部 id；空串 = 回退默认模型）
    if (patch.model !== undefined) { sets.push('model = ?'); vals.push(patch.model); }
    vals.push(id);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  /** Soft delete: mark deleted_at; hard purge is a separate explicit call. */
  softDeleteSession(id: string): void {
    this.db.prepare('UPDATE sessions SET deleted_at = ?, status = ? WHERE id = ?')
      .run(new Date().toISOString(), 'deleted', id);
  }

  /** Soft delete project + cascade soft-delete its live sessions (§8.2). */
  softDeleteProject(id: string): void {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE projects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now, id);
      this.db.prepare("UPDATE sessions SET deleted_at = ?, status = 'deleted' WHERE project_id = ? AND deleted_at IS NULL").run(now, id);
    });
    tx();
  }

  /** Restore a soft-deleted session (project must be alive). */
  restoreSession(id: string): void {
    const project = this.db.prepare(
      'SELECT p.deleted_at AS p_deleted FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ?',
    ).get(id) as { p_deleted: string | null } | undefined;
    if (!project) throw new Error('session not found in trash');
    if (project.p_deleted) throw new Error('project is in trash; restore the project first');
    this.db.prepare("UPDATE sessions SET deleted_at = NULL, status = 'active' WHERE id = ?").run(id);
  }

  /** Restore a soft-deleted project (its sessions stay in trash until restored individually). */
  restoreProject(id: string): void {
    const r = this.db.prepare('UPDATE projects SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL').run(id);
    if (r.changes === 0) throw new Error('project not found in trash');
  }

  /** Trash listing: soft-deleted sessions and projects. */
  listTrash(): TrashItem[] {
    const sessions = this.db.prepare(
      "SELECT id, title AS name, project_id, deleted_at FROM sessions WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC",
    ).all() as Array<{ id: string; name: string; project_id: string; deleted_at: string }>;
    const projects = this.db.prepare(
      'SELECT id, name, deleted_at FROM projects WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC',
    ).all() as Array<{ id: string; name: string; deleted_at: string }>;
    return [
      ...projects.map((p) => ({ kind: 'project' as const, id: p.id, name: p.name, deleted_at: p.deleted_at })),
      ...sessions.map((s) => ({ kind: 'session' as const, id: s.id, name: s.name, deleted_at: s.deleted_at, project_id: s.project_id })),
    ];
  }

  /** Physical delete of one session and its children, inside a transaction. */
  hardDeleteSession(id: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM messages_fts WHERE session_id = ?').run(id); // F-17 级联
      this.db.prepare('DELETE FROM message_embeddings WHERE message_id NOT IN (SELECT id FROM messages)').run();
      this.db.prepare('DELETE FROM compactions WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM usage WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM tasks WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM plan_runs WHERE session_id = ?').run(id);
      this.db.prepare("DELETE FROM memories WHERE scope = ?").run(`session:${id}`);
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    });
    tx();
  }

  /** Physical delete of a project and ALL its sessions' data, inside a transaction. */
  hardDeleteProject(id: string): void {
    const tx = this.db.transaction(() => {
      const ids = (this.db.prepare('SELECT id FROM sessions WHERE project_id = ?').all(id) as Array<{ id: string }>)
        .map((r) => r.id);
      for (const sid of ids) {
        this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(sid);
        this.db.prepare('DELETE FROM messages_fts WHERE session_id = ?').run(sid); // F-17 级联
        this.db.prepare('DELETE FROM compactions WHERE session_id = ?').run(sid);
        this.db.prepare('DELETE FROM usage WHERE session_id = ?').run(sid);
        this.db.prepare('DELETE FROM tasks WHERE session_id = ?').run(sid);
        this.db.prepare('DELETE FROM plan_runs WHERE session_id = ?').run(sid);
      }
      this.db.prepare('DELETE FROM message_embeddings WHERE message_id NOT IN (SELECT id FROM messages)').run();
      this.db.prepare("DELETE FROM memories WHERE scope = ?").run(`project:${id}`);
      this.db.prepare('DELETE FROM sessions WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    });
    tx();
  }

  /** Purge soft-deleted items older than `days` (default 30). Returns purged count. */
  purgeExpired(days = 30): number {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const stale = (this.db.prepare(
      "SELECT id FROM sessions WHERE deleted_at IS NOT NULL AND deleted_at <= ? UNION SELECT id FROM projects WHERE deleted_at IS NOT NULL AND deleted_at <= ?",
    ).all(cutoff, cutoff) as Array<{ id: string }>).map((r) => r.id);
    for (const id of stale) {
      const isProject = (this.db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(id)) !== undefined;
      if (isProject) this.hardDeleteProject(id);
      else this.hardDeleteSession(id);
    }
    return stale.length;
  }

  /** Full-text-ish search: title or message content LIKE (live sessions only). */
  searchSessions(query: string, limit = 20): SessionRow[] {
    const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db.prepare(
      `SELECT DISTINCT ${sessionColumns('s.')}
       FROM sessions s LEFT JOIN messages m ON m.session_id = s.id
       WHERE s.deleted_at IS NULL AND (s.title LIKE ? ESCAPE '\\' OR m.content_json LIKE ? ESCAPE '\\')
       ORDER BY s.updated_at DESC LIMIT ?`,
    ).all(like, like, limit) as SessionRow[];
  }

  // ── messages ──────────────────────────────────────────────────────────────

  /** 追加消息，返回落库 id（F-17 检索索引用）。 */
  appendMessage(sessionId: string, m: ChatMessage): number {
    const seq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM messages WHERE session_id = ?')
      .get(sessionId) as { s: number }).s + 1;
    const r = this.db
      .prepare('INSERT INTO messages (session_id, seq, role, content_json, tokens, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sessionId, seq, m.role, JSON.stringify(m), Math.max(0, m.tokens ?? 0), new Date().toISOString());
    return Number(r.lastInsertRowid);
  }

  /** Load full history ordered by seq (for resume). */
  getMessages(sessionId: string): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT content_json FROM messages WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as Array<{ content_json: string }>;
    return rows.map((r) => JSON.parse(r.content_json) as ChatMessage);
  }

  /** F-18 会话回放：带落库时间戳的消息（按 seq 升序）。 */
  getMessagesDetailed(sessionId: string): Array<{ message: ChatMessage; at: string }> {
    const rows = this.db
      .prepare('SELECT content_json, created_at FROM messages WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as Array<{ content_json: string; created_at: string }>;
    return rows.map((r) => ({ message: JSON.parse(r.content_json) as ChatMessage, at: r.created_at }));
  }

  /**
   * F-49 会话导出：按 seq 分页读取带时间戳的消息（afterSeq 之后 limit 条，升序）。
   * 导出器逐页消费，避免大会话一次性整体载入内存（AC-49-5）。
   */
  getMessagesDetailedPage(sessionId: string, afterSeq: number, limit: number): Array<{ seq: number; message: ChatMessage; at: string }> {
    const rows = this.db
      .prepare('SELECT seq, content_json, created_at FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(sessionId, afterSeq, limit) as Array<{ seq: number; content_json: string; created_at: string }>;
    return rows.map((r) => ({ seq: r.seq, message: JSON.parse(r.content_json) as ChatMessage, at: r.created_at }));
  }

  /**
   * F-53 消息历史游标分页（AC-53-3）：
   * - 无 before/after：取最近 limit 条（升序返回），首屏只拉最近一屏
   * - before=N：取 seq < N 的紧邻上一页（向上翻历史）
   * - after=N：取 seq > N 的增量（done 后按服务端落库校准）
   * 返回升序页 + has_more + next_before（向上继续拉的游标）。
   */
  getMessagesPage(
    sessionId: string,
    opts: { before?: number; after?: number; limit: number },
  ): { items: Array<{ seq: number; message: ChatMessage }>; has_more: boolean; next_before: number | null } {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit)));
    let rows: Array<{ seq: number; content_json: string }>;
    if (opts.before != null) {
      rows = this.db
        .prepare('SELECT seq, content_json FROM messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
        .all(sessionId, opts.before, limit + 1) as Array<{ seq: number; content_json: string }>;
    } else if (opts.after != null) {
      rows = this.db
        .prepare('SELECT seq, content_json FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
        .all(sessionId, opts.after, limit + 1) as Array<{ seq: number; content_json: string }>;
    } else {
      rows = this.db
        .prepare('SELECT seq, content_json FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?')
        .all(sessionId, limit + 1) as Array<{ seq: number; content_json: string }>;
    }
    const has_more = rows.length > limit;
    rows = rows.slice(0, limit); // 裁掉 has_more 探针行（DESC 模式=最新 limit 条；ASC 模式=最旧 limit 条）
    if (opts.before != null || opts.after == null) rows.reverse(); // 统一升序返回
    const items = rows.map((r) => ({ seq: r.seq, message: JSON.parse(r.content_json) as ChatMessage }));
    return {
      items,
      has_more,
      // next_before：向上翻页游标 = 本页最小 seq（after 增量模式无向上游标语义）
      next_before: items.length > 0 ? items[0]!.seq : null,
    };
  }

  /** F-53 懒加载：按 seq 取单条消息全文（tool_result 大字段按需拉取，AC-53-4）。 */
  getMessageBySeq(sessionId: string, seq: number): { seq: number; message: ChatMessage } | undefined {
    const r = this.db
      .prepare('SELECT seq, content_json FROM messages WHERE session_id = ? AND seq = ?')
      .get(sessionId, seq) as { seq: number; content_json: string } | undefined;
    if (!r) return undefined;
    return { seq: r.seq, message: JSON.parse(r.content_json) as ChatMessage };
  }

  /**
   * F-46 会话分叉（copy-on-write）：把 [0, afterIndex) 的消息前缀深复制到新会话，原会话只读不动。
   * 分叉点必须是 user 消息（其内容作为新会话的首条输入，由调用方触发重跑）。
   * 模式/模型/专家绑定继承源会话；预算/权限/todos/usage 为新会话初始值（重跑语义）。
   * 新会话标题带「· 分叉」后缀（侧栏来源标注，AC-46-3）；FTS 由 SearchStore 懒回填覆盖。
   */
  forkSession(sessionId: string, opts: { afterIndex: number }): SessionRow {
    const src = this.getSession(sessionId);
    if (!src) throw new Error('session not found');
    const messages = this.getMessages(sessionId);
    const afterIndex = opts.afterIndex;
    if (!Number.isInteger(afterIndex) || afterIndex < 0 || afterIndex > messages.length) {
      throw new Error(`分叉点越界：after_index=${afterIndex}（消息数 ${messages.length}）`);
    }
    if (afterIndex >= messages.length || messages[afterIndex]!.role !== 'user') {
      throw new Error('分叉点必须是 user 消息（从此重跑语义）');
    }
    const forked = this.createSession({
      id: crypto.randomUUID(),
      projectId: src.project_id,
      title: `${src.title} · 分叉`,
      mode: src.mode,
      model: src.model,
      expert: src.expert,
      expertType: (src.expert_type as 'agent' | 'team' | null) ?? null,
    });
    const prefix = messages.slice(0, afterIndex);
    const now = new Date().toISOString();
    const insert = this.db.prepare(
      'INSERT INTO messages (session_id, seq, role, content_json, tokens, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const tx = this.db.transaction(() => {
      prefix.forEach((m, seq) => {
        // content_json 原样复制（保留 images/toolCalls 等全部字段），seq 重排
        insert.run(forked.id, seq, m.role, JSON.stringify(m), Math.max(0, m.tokens ?? 0), now);
      });
      this.touchSession(forked.id, {});
    });
    tx();
    return this.getSession(forked.id)!;
  }

  recordCompaction(sessionId: string, before: number, after: number, summary: string): void {
    this.db
      .prepare('INSERT INTO compactions (session_id, before_tokens, after_tokens, summary_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, before, after, JSON.stringify({ summary }), new Date().toISOString());
  }

  /**
   * F-31：逐轮用量落库。model 为可选尾参（缺省 ''，调用方从引擎 usage 事件透传）；
   * created_at 由 store 内部生成（ISO 8601 UTC，对齐 projects/sessions 存法），调用方禁止自传。
   * F-55：billing 为用量口径（'metered' 按量计费 / 'subscription' 订阅内未计量），缺省 'metered'。
   */
  recordUsage(
    sessionId: string,
    turn: number,
    inputTokens: number,
    outputTokens: number,
    costUsd: number,
    model = '',
    billing: 'metered' | 'subscription' = 'metered',
  ): void {
    this.db
      .prepare(
        'INSERT INTO usage (session_id, turn, input_tokens, output_tokens, cost_usd, model, created_at, billing) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(sessionId, turn, inputTokens, outputTokens, costUsd, model, new Date().toISOString(), billing);
  }
}
