/**
 * F-35 Schema migration：版本化数据迁移机制。
 * - 版本号存 `PRAGMA user_version`（SQLite 头字段，随事务提交/回滚）
 * - 迁移按 version 升序执行，每个迁移独立事务（SQL + 版本号原子生效）
 * - 迁移 SQL 必须幂等（CREATE TABLE IF NOT EXISTS 等），使
 *   「旧版本号的历史库」与「空库」都能安全收敛到最新状态：
 *   空库从头建表；历史库跳过已存在对象、仅补齐缺失结构
 * - 新增迁移：在 MIGRATIONS 数组末尾追加 { version: 上一版 + 1, name, sql }，
 *   不得修改历史迁移（已发布库的 user_version 已越过）
 */
import type Database from 'better-sqlite3';

export interface Migration {
  /** 递增版本号（= 应用后的 user_version 值） */
  version: number;
  name: string;
  /** 幂等 DDL，可多条语句 */
  sql: string;
  /**
   * 可选：执行前的结构检查。返回 true = 目标结构已存在（典型场景：`user_version` 被外部工具
   * 改小，迁移被重放），此时跳过 `sql` 但仍把 `user_version` 推到本版本 —— 让
   * 「旧版本号的历史库」与「已迁移但版本号错乱的库」都能安全收敛。
   *
   * 背景：`ALTER TABLE ADD COLUMN` 本身不幂等（重复执行抛 duplicate column name），
   * 只靠版本门禁时，手工改过 user_version 的库会直接起不来。
   */
  skipIf?: (db: Database.Database) => boolean;
  /** 可选：`skipIf` 命中时仍需执行的幂等 DDL（如 CREATE INDEX IF NOT EXISTS），避免「跳过 → 漏建索引」 */
  repairSql?: string;
}

/** PRAGMA table_info 检查列存在性。table 名只在调用点以字面量传入（不拼接外部输入） */
export function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return rows.some((r) => r.name === column);
}

/** v1 基线：F-17 之前的核心表结构（technical-design §8.1） */
const MIGRATION_V1_BASELINE = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}',
  deleted_at TEXT DEFAULT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL DEFAULT 'New session',
  mode TEXT NOT NULL DEFAULT 'react',
  model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT DEFAULT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content_json TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS compactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  before_tokens INTEGER NOT NULL,
  after_tokens INTEGER NOT NULL,
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  plan_revision INTEGER NOT NULL DEFAULT 1,
  node_id TEXT NOT NULL,
  node_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  worker_id TEXT,
  lease_until INTEGER,
  heartbeat_at INTEGER,
  retries INTEGER NOT NULL DEFAULT 0,
  checkpoint_json TEXT,
  result TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  keywords TEXT,
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.8,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_access_at INTEGER,
  content_hash TEXT NOT NULL,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed',
  superseded_by TEXT,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS file_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  path TEXT NOT NULL,
  before_content TEXT,
  after_content TEXT,
  before_oversized INTEGER NOT NULL DEFAULT 0,
  after_oversized INTEGER NOT NULL DEFAULT 0,
  rolled_back INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_usage_session ON usage(session_id);
CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id, status);
CREATE INDEX IF NOT EXISTS idx_mem_scope ON memories(scope, deleted_at);
CREATE INDEX IF NOT EXISTS idx_mem_hash ON memories(content_hash);
CREATE INDEX IF NOT EXISTS idx_changes_session ON file_changes(session_id, id);
`;

/** v2：F-17 对话检索的全文索引与向量表 */
const MIGRATION_V2_F17_SEARCH = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text,
  session_id UNINDEXED,
  role UNINDEXED,
  tokenize = 'unicode61'
);
CREATE TABLE IF NOT EXISTS message_embeddings (
  message_id INTEGER PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL
);
`;

/** v3：F-31 用量报告——usage 补 model / created_at 并回填（会话级近似，裁决 #1） */
const MIGRATION_V3_F31_USAGE_REPORT = `
ALTER TABLE usage ADD COLUMN model TEXT NOT NULL DEFAULT '';
ALTER TABLE usage ADD COLUMN created_at TEXT;
CREATE INDEX IF NOT EXISTS idx_usage_created_at ON usage(created_at);

-- 回填（幂等：重跑结果相同）。usage.session_id 关联 sessions.id（无外键约束，
-- 历史数据可能孤儿行，COALESCE 兜底不阻塞迁移）
UPDATE usage SET created_at = COALESCE(created_at,
  (SELECT s.created_at FROM sessions s WHERE s.id = usage.session_id));
-- 列名必须全限定：子查询的 sessions 也有 model，裸 model 会报 ambiguous column name
UPDATE usage SET model = CASE WHEN usage.model = ''
  THEN COALESCE((SELECT s.model FROM sessions s WHERE s.id = usage.session_id), '')
  ELSE usage.model END;
`;

/** v4：F-37 worktree 会话级绑定——sessions 加 worktree_path / worktree_branch（NULL = 主工作区） */
const MIGRATION_V4_F37_WORKTREE_BINDING = `
ALTER TABLE sessions ADD COLUMN worktree_path TEXT DEFAULT NULL;
ALTER TABLE sessions ADD COLUMN worktree_branch TEXT DEFAULT NULL;
`;

/** v5：F-39 专家会话级绑定——sessions 加 expert / expert_type（NULL = 无专家，零回归） */
const MIGRATION_V5_F39_EXPERT_BINDING = `
ALTER TABLE sessions ADD COLUMN expert TEXT DEFAULT NULL;
ALTER TABLE sessions ADD COLUMN expert_type TEXT DEFAULT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_expert ON sessions(expert);
`;

/** v6：F-55 外部 CLI Agent——sessions 存 resume 令牌与 agent 标识（NULL = 内置引擎），
 * usage 加 billing 口径（metered 按量计费 / subscription 订阅内未计量），历史行回填 metered */
const MIGRATION_V6_F55_EXTERNAL_AGENTS = `
ALTER TABLE sessions ADD COLUMN external_id TEXT DEFAULT NULL;
ALTER TABLE sessions ADD COLUMN external_agent TEXT DEFAULT NULL;
ALTER TABLE usage ADD COLUMN billing TEXT NOT NULL DEFAULT 'metered';
`;

/** v7：F-58 Router–Worker 调度层——sessions 标记会话种类（chat/router/worker），
 * worker_tasks 为用户级任务生命周期表（不复用 F-15b 的 Plan 节点租约表 tasks，设计稿 §7.3），
 * task_inbox 为 Router 待播报队列（severity 三级静默，设计稿 §10）。
 * 金额不入 worker_tasks：从 usage 按 session_id 聚合，禁止双写（设计稿 §7.1 明确不加的列）。 */
const MIGRATION_V7_F58_ROUTER_WORKER = `
ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat';
ALTER TABLE sessions ADD COLUMN role_label TEXT DEFAULT NULL;
ALTER TABLE sessions ADD COLUMN task_id TEXT DEFAULT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_project_kind ON sessions(project_id, kind);

CREATE TABLE IF NOT EXISTS worker_tasks (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  router_session_id  TEXT NOT NULL,
  title              TEXT NOT NULL,
  goal               TEXT NOT NULL,
  acceptance         TEXT DEFAULT NULL,
  role_label         TEXT DEFAULT NULL,
  executor           TEXT DEFAULT NULL,
  permission_mode    TEXT NOT NULL DEFAULT 'default',
  status             TEXT NOT NULL DEFAULT 'draft',
  priority           INTEGER NOT NULL DEFAULT 1,
  depends_on         TEXT NOT NULL DEFAULT '[]',
  artifacts          TEXT NOT NULL DEFAULT '[]',
  worker_session_id  TEXT DEFAULT NULL,
  result_summary     TEXT DEFAULT NULL,
  failure_kind       TEXT DEFAULT NULL,
  decision_json      TEXT DEFAULT NULL,
  watchdog_flag      TEXT DEFAULT NULL,
  attempt            INTEGER NOT NULL DEFAULT 0,
  created_at         INTEGER NOT NULL,
  started_at         INTEGER,
  finished_at        INTEGER,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wtasks_project ON worker_tasks(project_id, status);
CREATE INDEX IF NOT EXISTS idx_wtasks_router  ON worker_tasks(router_session_id, status);
CREATE INDEX IF NOT EXISTS idx_wtasks_session ON worker_tasks(worker_session_id);

CREATE TABLE IF NOT EXISTS task_inbox (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  router_session_id TEXT NOT NULL,
  task_id           TEXT DEFAULT NULL,
  kind              TEXT NOT NULL,
  severity          TEXT NOT NULL DEFAULT 'silent',
  payload_json      TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  delivered_at      INTEGER DEFAULT NULL,
  ack_at            INTEGER DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_router ON task_inbox(router_session_id, delivered_at);
`;

/** v8：F-58 增强——worker_tasks 持久化内置 Worker 执行模式。
 * 排队任务可能跨 tick / 进程重启后才被认领，mode 必须随行保存，不能只在派单内存参数里。 */
const MIGRATION_V8_F58_WORKER_MODE = `
ALTER TABLE worker_tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'react';
`;

/** v9：长任务恢复——plan_runs 持久化 Plan 级运行上下文。
 * tasks 表只保存节点状态；本表保存原始输入、Plan 快照、审查轮次与运行状态，
 * 使进程重启后能在不重规划的前提下恢复 DAG 执行 / 审查 / 汇总阶段。 */
const MIGRATION_V9_PLAN_RUNS = `
CREATE TABLE IF NOT EXISTS plan_runs (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL,
  mode         TEXT NOT NULL,
  input        TEXT NOT NULL,
  goal         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active',
  plan_json    TEXT NOT NULL,
  round        INTEGER NOT NULL DEFAULT 0,
  revision     INTEGER NOT NULL DEFAULT 1,
  last_error   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  finished_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_plan_runs_session ON plan_runs(session_id, status, updated_at);
`;

/** v10：P2-7 审计整改——yolo 二次确认状态随会话持久化。
 * 服务端可信通道（POST /api/sessions/:id/yolo-confirm）写入时间戳；
 * 切离 yolo 即清除。进程重启后确认状态不再丢失。 */
const MIGRATION_V10_YOLO_CONFIRMED = `
ALTER TABLE sessions ADD COLUMN yolo_confirmed_at TEXT;
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'baseline-core-tables', sql: MIGRATION_V1_BASELINE },
  { version: 2, name: 'f17-search-indexes', sql: MIGRATION_V2_F17_SEARCH },
  { version: 3, name: 'f31-usage-report', sql: MIGRATION_V3_F31_USAGE_REPORT },
  { version: 4, name: 'f37-worktree-binding', sql: MIGRATION_V4_F37_WORKTREE_BINDING },
  {
    version: 5,
    name: 'f39-expert-binding',
    sql: MIGRATION_V5_F39_EXPERT_BINDING,
    // 列已存在 = 「user_version 被外部工具改小」后重放。跳过 ALTER，但仍推进版本号
    skipIf: (db) => hasColumn(db, 'sessions', 'expert') && hasColumn(db, 'sessions', 'expert_type'),
    // 跳过时不能连带漏建索引（幂等语句，可安全重复执行）
    repairSql: 'CREATE INDEX IF NOT EXISTS idx_sessions_expert ON sessions(expert);',
  },
  {
    version: 6,
    name: 'f55-external-agents',
    sql: MIGRATION_V6_F55_EXTERNAL_AGENTS,
    // 列已存在 = 「user_version 被外部工具改小」后重放。三列齐全才跳过 ALTER（无索引要补，repairSql 不需要）
    skipIf: (db) =>
      hasColumn(db, 'sessions', 'external_id') &&
      hasColumn(db, 'sessions', 'external_agent') &&
      hasColumn(db, 'usage', 'billing'),
  },
  {
    version: 7,
    name: 'f58-router-worker',
    sql: MIGRATION_V7_F58_ROUTER_WORKER,
    // 列已存在 = 「user_version 被外部工具改小」后重放。三列齐全才跳过 ALTER
    skipIf: (db) =>
      hasColumn(db, 'sessions', 'kind') &&
      hasColumn(db, 'sessions', 'role_label') &&
      hasColumn(db, 'sessions', 'task_id'),
    // 跳过时不能连带漏建索引（幂等语句，可安全重复执行；两表及其索引由 CREATE IF NOT EXISTS 自带幂等，
    // 但跳过分支不执行主 SQL，故 sessions 复合索引在此补建——对齐 v5 写法）
    repairSql: 'CREATE INDEX IF NOT EXISTS idx_sessions_project_kind ON sessions(project_id, kind);',
  },
  {
    version: 8,
    name: 'f58-worker-execution-mode',
    sql: MIGRATION_V8_F58_WORKER_MODE,
    // 列已存在 = 「user_version 被外部工具改小」后重放。跳过 ALTER，但仍推进版本号
    skipIf: (db) => hasColumn(db, 'worker_tasks', 'mode'),
  },
  { version: 9, name: 'plan-runs-resumability', sql: MIGRATION_V9_PLAN_RUNS },
  {
    version: 10,
    name: 'yolo-confirmed-persistence',
    sql: MIGRATION_V10_YOLO_CONFIRMED,
    // 列已存在 = 「user_version 被外部工具改小」后重放。跳过 ALTER，但仍推进版本号
    skipIf: (db) => hasColumn(db, 'sessions', 'yolo_confirmed_at'),
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

/** 当前库的 schema 版本（PRAGMA user_version）。 */
export function currentSchemaVersion(db: Database.Database): number {
  return db.pragma('user_version', { simple: true }) as number;
}

export interface MigrateResult {
  from: number;
  to: number;
  /** 本次实际执行的迁移版本号（升序） */
  applied: number[];
}

/**
 * 应用所有未执行的迁移（幂等、事务化）。
 * 版本号校验：迁移列表必须严格递增且从 1 开始连续，防止漏写版本。
 */
export function migrate(db: Database.Database): MigrateResult {
  for (let i = 0; i < MIGRATIONS.length; i++) {
    const m = MIGRATIONS[i]!;
    if (m.version !== i + 1) {
      throw new Error(`migrations 版本号必须从 1 连续递增：第 ${i} 项 version=${m.version}`);
    }
  }
  const from = currentSchemaVersion(db);
  if (from > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `数据库 schema 版本 ${from} 高于程序支持的最高版本 ${LATEST_SCHEMA_VERSION}（是否用更新版本的 delta 打开过？）`,
    );
  }
  const applied: number[] = [];
  for (const m of MIGRATIONS) {
    if (m.version <= from) continue;
    const step = db.transaction(() => {
      if (m.skipIf?.(db)) {
        // 结构已存在：只补幂等对象，但仍推进版本号（否则每轮都会重试同一迁移）
        if (m.repairSql) db.exec(m.repairSql);
      } else {
        db.exec(m.sql);
      }
      db.pragma(`user_version = ${m.version}`);
    });
    step();
    applied.push(m.version);
  }
  return { from, to: currentSchemaVersion(db), applied };
}
