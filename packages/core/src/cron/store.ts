/**
 * F-22 定时任务 —— 调度存储（P1 审计整改：JSON 文件 → SQLite）。
 *
 * 背景（审计 P1-3）：旧实现用 cron.json「读出、修改、写回 + 写后重读」模拟锁，
 * 多进程下既可能双跑同一任务（check-and-set 交错），又会冲掉其它进程对其它任务
 * 的并发修改（Web PATCH / 调度器 / cron 子进程共用同一文件）。
 *
 * 现实现：`<homeDir>/.delta/cron.db`（WAL + busy_timeout）：
 *  - 抢锁是单条原子 UPDATE … WHERE running_since IS NULL OR = 旧 token，
 *    由 SQLite 写事务串行化保证 check-and-set 不再交错；
 *  - 所有写操作（PATCH / 运行收尾 / 增删）走 IMMEDIATE 事务且只触动目标列，
 *    并发写不再互相覆盖；
 *  - legacy cron.json 在首次打开时自动迁移（INSERT OR IGNORE 幂等），迁移后
 *    原文件改名 cron.json.migrated；坏 JSON 保持旧语义——corrupt=true、写拒绝、
 *    不迁移（覆盖用户文件属破坏性动作，宁可失败）。
 *
 * 保留的约束：
 *  - 读路径**永不 throw**（坏库/坏行降级为 warning + 跳过）；
 *  - 每条任务保留最近 MAX_RUN_HISTORY 条运行记录，旧记录滚动淘汰；
 *  - 对外 API 与 JSON 视图（snake_case）不变，调用方零感知。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { nextRun } from './parse.js';
import { FILES, userConfigDir } from '../paths.js';

/** 单次运行记录 */
export interface CronRunRecord {
  /** 触发方式：schedule = 调度到期；manual = 手动补跑 */
  trigger: 'schedule' | 'manual';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: 'completed' | 'failed' | 'max_turns' | 'budget_exhausted' | 'aborted' | 'timeout' | 'error';
  /** CLI 退出码（headless 退出码协议）；executor 内部错误时为 null */
  exitCode: number | null;
  sessionId?: string;
  costUsd?: number;
  turns?: number;
  error?: string;
  /** 最终结果预览（截断存储，避免无限膨胀） */
  resultPreview?: string;
  /** T6：所属项目（继承自任务 projectId；无归属任务缺省，Web 日志项目过滤用） */
  projectId?: string;
}

/** 单条定时任务 */
export interface CronJob {
  id: string;
  /** 名称（唯一，用于 CLI 引用） */
  name: string;
  /** 5 字段 cron 表达式或 @别名 */
  cron: string;
  /** 任务描述（以 `delta run -p` 语义执行） */
  prompt: string;
  /** 运行目录（决定项目与上下文） */
  cwd: string;
  enabled: boolean;
  /** 单次运行费用预算（USD），缺省用 CLI 默认 */
  maxCostUsd?: number;
  /** F-22b 任务级权限模式：缺省 'default'（标准确认）。yolo 写入前由 Web 端二次确认 */
  permission?: 'plan' | 'default' | 'yolo';
  /** F-22b 有效期起点（ISO）；缺省 = 长期有效（无下界） */
  validFrom?: string;
  /** F-22b 有效期终点（ISO）；缺省 = 长期有效（无上界）。Web 端提交「当日」时落 23:59:59 */
  validUntil?: string;
  /**
   * 架构收口 T6：项目归属（projects.id，非外键——项目可删）。
   * 旧数据无此字段时按 cwd 前缀惰性回填（仅内存，编辑该任务时才落盘，见 loadCronJobs）。
   */
  projectId?: string;
  createdAt: string;
  updatedAt: string;
  /** 下次到期时间（ISO 字符串，本地时区语义；缺失时视为到期待计算） */
  nextRunAt?: string;
  /**
   * 运行中标记（执行前写入、完成后清除）。值为锁 token（`pid:epochMs:rand`，
   * 见 formatCronLockToken；迁移自 legacy JSON 的存量行可能是旧版裸 ISO 串，
   * parseCronLockTime 兼容）。残留超过 STALE_RUNNING_MS 视为崩溃残留，可被覆盖抢锁。
   */
  runningSince?: string;
  lastRun?: CronRunRecord;
  /** 运行历史（最近 MAX_RUN_HISTORY 条，旧→新） */
  runs: CronRunRecord[];
}

/** legacy cron.json 顶层结构（迁移用） */
export interface CronStoreFile {
  version: 1;
  jobs: CronJob[];
}

export interface CronStoreWarning {
  message: string;
}

export interface LoadedCronStore {
  jobs: CronJob[];
  warnings: CronStoreWarning[];
  /** true = legacy cron.json 存在但无法解析、尚未迁移（写操作应拒绝） */
  corrupt: boolean;
}

/** 运行历史保留条数 */
export const MAX_RUN_HISTORY = 20;

/** T6：项目根引用（loadCronJobs 惰性回填用；调用方从 projects 表取，store 不感知会话库） */
export interface CronProjectRootRef {
  id: string;
  root: string;
}

/**
 * T6：cwd 是否归属某项目根（根本身或其子目录）。与 web/utils/scope.ts cwdInRoot
 * 同语义（不做 .. 归一化）；独立实现避免 core 依赖 web。
 */
function cwdMatchesRoot(cwd: string, root: string): boolean {
  if (!cwd || !root) return false;
  return cwd === root || cwd.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/** 任务级权限模式枚举（Web 下拉与 API 校验共用口径） */
export const CRON_PERMISSIONS = ['plan', 'default', 'yolo'] as const;

/**
 * 到期时刻是否落在有效期窗口内（含两端）。缺省字段 = 无界。
 * 纯函数：runner 调度过滤与单测共用；窗口判定基准是 dueAt（计划到期时刻），不是 now。
 */
export function isInValidWindow(job: Pick<CronJob, 'validFrom' | 'validUntil'>, dueAt: Date): boolean {
  const t = dueAt.getTime();
  if (job.validFrom !== undefined) {
    const from = Date.parse(job.validFrom);
    if (!Number.isNaN(from) && t < from) return false;
  }
  if (job.validUntil !== undefined) {
    const until = Date.parse(job.validUntil);
    if (!Number.isNaN(until) && t > until) return false;
  }
  return true;
}

/** runningSince 残留超过该时长视为上次进程崩溃（默认 24h） */
export const STALE_RUNNING_MS = 24 * 60 * 60 * 1000;

/**
 * 生成可区分归属的运行锁 token（`pid:epochMs:rand`）。
 * 多实例并发时判定「锁是不是自己写的」依赖该唯一性。epochMs 不含冒号，与 ISO 串可区分。
 */
export function formatCronLockToken(now: Date = new Date()): string {
  return `${process.pid}:${now.getTime()}:${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 解析锁 token 中的加锁时刻（epoch ms）。
 * 兼容旧版裸 ISO 串（迁移自 legacy cron.json 的 runningSince）；无法解析返回 undefined。
 */
export function parseCronLockTime(token: string): number | undefined {
  const parts = token.split(':');
  if (parts.length === 3) {
    const ms = Number(parts[1]);
    if (Number.isInteger(ms) && ms > 0) return ms;
  }
  const iso = Date.parse(token);
  return Number.isNaN(iso) ? undefined : iso;
}

// ── SQLite 存储层 ───────────────────────────────────────────────────────────

/** cron.db 路径（`<homeDir>/.delta/cron.db`） */
export function userCronDbPath(homeDir: string = os.homedir()): string {
  return path.join(userConfigDir(homeDir), FILES.cronDb);
}

/** legacy cron.json 路径（`<homeDir>/.delta/cron.json`；现仅作迁移源） */
export function userCronConfigPath(homeDir: string = os.homedir()): string {
  return path.join(userConfigDir(homeDir), FILES.cron);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cron_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron TEXT NOT NULL,
  prompt TEXT NOT NULL,
  cwd TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  max_cost_usd REAL,
  permission TEXT,
  valid_from TEXT,
  valid_until TEXT,
  project_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  next_run_at TEXT,
  running_since TEXT,
  last_run TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS cron_jobs_name ON cron_jobs(name);
CREATE TABLE IF NOT EXISTS cron_runs (
  job_id TEXT NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cron_runs_job ON cron_runs(job_id);
`;

interface JobRow {
  id: string;
  name: string;
  cron: string;
  prompt: string;
  cwd: string;
  enabled: number;
  max_cost_usd: number | null;
  permission: string | null;
  valid_from: string | null;
  valid_until: string | null;
  project_id: string | null;
  created_at: string;
  updated_at: string;
  next_run_at: string | null;
  running_since: string | null;
  last_run: string | null;
}

/** legacy cron.json 解析结果 */
interface LegacyInspect {
  state: 'none' | 'corrupt' | 'ok';
  jobs: CronJob[];
  warnings: CronStoreWarning[];
}

/**
 * 解析 legacy cron.json（迁移判定用）。永不 throw。
 * corrupt = 文件存在但 JSON 无法解析 / 不是对象——保持旧读路径语义。
 */
function inspectLegacyJson(homeDir: string): LegacyInspect {
  const file = userCronConfigPath(homeDir);
  const warnings: CronStoreWarning[] = [];
  if (!fs.existsSync(file)) return { state: 'none', jobs: [], warnings };
  let raw: unknown;
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim() === '') return { state: 'none', jobs: [], warnings };
    raw = JSON.parse(text);
  } catch (e) {
    warnings.push({ message: `cron 配置 ${file} 无法解析：${(e as Error).message}` });
    return { state: 'corrupt', jobs: [], warnings };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push({ message: `cron 配置 ${file} 不是 JSON 对象` });
    return { state: 'corrupt', jobs: [], warnings };
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.jobs)) {
    warnings.push({ message: `cron 配置 ${file} 缺少 jobs 数组，视为空清单` });
    return { state: 'ok', jobs: [], warnings };
  }
  const jobs: CronJob[] = [];
  for (const item of record.jobs) {
    const job = normalizeJob(item);
    if (job) jobs.push(job);
    else warnings.push({ message: `cron 配置中存在非法任务条目，已跳过：${JSON.stringify(item).slice(0, 120)}` });
  }
  return { state: 'ok', jobs, warnings };
}

/**
 * 打开 cron.db（不存在则创建）并确保 schema；legacy cron.json 未迁移时幂等导入
 * （INSERT OR IGNORE——重复迁移/并发迁移不双份），导入成功后改名 cron.json.migrated。
 * 坏 JSON 不迁移（返回 warnings 由调用方上报，写路径另行拒绝）。
 */
function openCronDb(homeDir: string, warnings: CronStoreWarning[]): Database.Database {
  const dbPath = userCronDbPath(homeDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);

  const legacy = inspectLegacyJson(homeDir);
  warnings.push(...legacy.warnings);
  if (legacy.state === 'ok') {
    const importTx = db.transaction(() => {
      const insertJob = db.prepare(
        `INSERT OR IGNORE INTO cron_jobs
         (id, name, cron, prompt, cwd, enabled, max_cost_usd, permission, valid_from, valid_until,
          project_id, created_at, updated_at, next_run_at, running_since, last_run)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertRun = db.prepare('INSERT INTO cron_runs (job_id, record) VALUES (?, ?)');
      const hasRun = db.prepare('SELECT 1 FROM cron_runs WHERE job_id = ? LIMIT 1');
      for (const job of legacy.jobs) {
        insertJob.run(
          job.id,
          job.name,
          job.cron,
          job.prompt,
          job.cwd,
          job.enabled ? 1 : 0,
          job.maxCostUsd ?? null,
          job.permission ?? null,
          job.validFrom ?? null,
          job.validUntil ?? null,
          job.projectId ?? null,
          job.createdAt,
          job.updatedAt,
          job.nextRunAt ?? null,
          job.runningSince ?? null,
          job.lastRun ? JSON.stringify(job.lastRun) : null,
        );
        // 运行历史仅在目标尚无记录时导入（幂等：重复迁移不双份）
        if (!hasRun.get(job.id)) {
          for (const run of job.runs.slice(-MAX_RUN_HISTORY)) insertRun.run(job.id, JSON.stringify(run));
        }
      }
    });
    try {
      importTx.immediate();
      // 迁移完成：改名而非删除（可人工回滚/核对）；改名失败不致命——下次打开重试
      const jsonPath = userCronConfigPath(homeDir);
      try {
        fs.renameSync(jsonPath, `${jsonPath}.migrated`);
      } catch {
        // 并发迁移时另一进程已改名，忽略
      }
    } catch (e) {
      warnings.push({ message: `cron.json 迁移失败（下次打开重试）：${(e as Error).message}` });
    }
  }
  return db;
}

/** legacy json 损坏时写路径统一拒绝（覆盖用户文件属破坏性动作，宁可失败） */
function throwIfCorrupt(homeDir: string): void {
  const legacy = inspectLegacyJson(homeDir);
  if (legacy.state === 'corrupt') {
    throw new Error(`cron 配置无法解析（${legacy.warnings[0]?.message ?? ''}），请手工修复后再试`);
  }
}

function rowToJob(row: JobRow, runs: CronRunRecord[], projectRoots?: CronProjectRootRef[]): CronJob {
  const lastRun = row.last_run ? safeParseRun(row.last_run) : undefined;
  const permission = row.permission;
  const job: CronJob = {
    id: row.id,
    name: row.name,
    cron: row.cron,
    prompt: row.prompt,
    cwd: row.cwd,
    enabled: row.enabled !== 0,
    ...(row.max_cost_usd !== null ? { maxCostUsd: row.max_cost_usd } : {}),
    ...(permission !== null && (CRON_PERMISSIONS as readonly string[]).includes(permission)
      ? { permission: permission as CronJob['permission'] }
      : {}),
    ...(row.valid_from !== null && !Number.isNaN(Date.parse(row.valid_from)) ? { validFrom: row.valid_from } : {}),
    ...(row.valid_until !== null && !Number.isNaN(Date.parse(row.valid_until)) ? { validUntil: row.valid_until } : {}),
    ...(row.next_run_at !== null ? { nextRunAt: row.next_run_at } : {}),
    ...(row.running_since !== null ? { runningSince: row.running_since } : {}),
    ...(row.project_id !== null && row.project_id ? { projectId: row.project_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(lastRun ? { lastRun } : {}),
    runs,
  };
  // T6 惰性回填：仅内存补值，不改写库（库直到下一次编辑才更新）
  if (!job.projectId && projectRoots?.length) {
    const hit = projectRoots.find((p) => cwdMatchesRoot(job.cwd, p.root));
    if (hit) job.projectId = hit.id;
  }
  return job;
}

function safeParseRun(text: string): CronRunRecord | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    return isRunRecord(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function loadRuns(db: Database.Database, jobId: string): CronRunRecord[] {
  const rows = db.prepare('SELECT record FROM cron_runs WHERE job_id = ? ORDER BY rowid').all(jobId) as Array<{ record: string }>;
  return rows.map((r) => safeParseRun(r.record)).filter((r): r is CronRunRecord => r !== undefined);
}

/** 数据库是否已建立（无任何存储时读路径不落盘建库） */
function storeExists(homeDir: string): boolean {
  return fs.existsSync(userCronDbPath(homeDir)) || fs.existsSync(userCronConfigPath(homeDir));
}

/**
 * 运行锁 check-and-set（P1 整改核心：**单条原子 UPDATE**，不再「写后重读」）。
 * 返回 true = 本进程拿到锁；false = 锁被其它进程持有（未过期）/ 任务不存在 / 配置损坏。
 * 锁残留超过 STALE_RUNNING_MS 视为崩溃残留，允许覆盖抢锁——并发覆盖由
 * WHERE 子句的 token 等值守卫兜底：抢锁失败者 changes=0，不会双跑。
 */
export function acquireCronLock(jobId: string, token: string, homeDir: string = os.homedir()): boolean {
  if (!storeExists(homeDir)) return false;
  // legacy 坏 JSON 未迁移时拒绝抢锁（与写路径同一保护口径：宁可失败不动用户文件）
  if (inspectLegacyJson(homeDir).state === 'corrupt') return false;
  const warnings: CronStoreWarning[] = [];
  const db = openCronDb(homeDir, warnings);
  try {
    const row = db.prepare('SELECT running_since FROM cron_jobs WHERE id = ?').get(jobId) as { running_since: string | null } | undefined;
    if (!row) return false;
    if (row.running_since !== null) {
      const at = parseCronLockTime(row.running_since);
      const stale = at !== undefined && Date.now() - at > STALE_RUNNING_MS;
      if (!stale) return false; // 其它进程正在跑（锁未过期）
    }
    // 原子 CAS：仅当锁仍为空 / 仍是本进程见到的那个（过期）token 时写入生效。
    // 并发场景两个进程同时读到同一状态，先写者提交后，后写者 WHERE 不再匹配（changes=0）。
    const r = db
      .prepare('UPDATE cron_jobs SET running_since = ? WHERE id = ? AND (running_since IS NULL OR running_since = ?)')
      .run(token, jobId, row.running_since ?? '');
    return r.changes === 1;
  } finally {
    db.close();
  }
}

/**
 * 释放运行锁（仅当锁仍归属 token 时清除；已被其它进程覆盖或已清除则不动）。
 */
export function releaseCronLock(jobId: string, token: string, homeDir: string = os.homedir()): void {
  if (!storeExists(homeDir)) return;
  if (inspectLegacyJson(homeDir).state === 'corrupt') return;
  const warnings: CronStoreWarning[] = [];
  const db = openCronDb(homeDir, warnings);
  try {
    db.prepare('UPDATE cron_jobs SET running_since = NULL WHERE id = ? AND running_since = ?').run(jobId, token);
  } finally {
    db.close();
  }
}

/**
 * 运行收尾落库（runner 专用）：单个 IMMEDIATE 事务内完成
 * 清锁（仅当仍归属本 token）+ 追加运行记录 + 滚动淘汰 + last_run + 推进 nextRunAt + updated_at。
 * 与并发 PATCH 不再互相覆盖（各触各的列）——这是 P1 整改的另一半收益。
 * 返回 false = 任务已被删除（调用方兜底 releaseCronLock，虽行已删无伤大雅）。
 */
export function finalizeCronRun(
  jobId: string,
  lockToken: string | null,
  record: CronRunRecord,
  nextRunAt: string | undefined,
  homeDir: string = os.homedir(),
): boolean {
  if (!storeExists(homeDir)) return false;
  const warnings: CronStoreWarning[] = [];
  const db = openCronDb(homeDir, warnings);
  try {
    const tx = db.transaction((): boolean => {
      const row = db.prepare('SELECT id FROM cron_jobs WHERE id = ?').get(jobId);
      if (!row) return false;
      // lockToken 为 null 表示本轮无锁（如预算超限未抢锁即收尾），跳过清锁
      if (lockToken !== null) {
        db.prepare('UPDATE cron_jobs SET running_since = NULL WHERE id = ? AND running_since = ?').run(jobId, lockToken);
      }
      db.prepare('INSERT INTO cron_runs (job_id, record) VALUES (?, ?)').run(jobId, JSON.stringify(record));
      // 滚动淘汰：只留最近 MAX_RUN_HISTORY 条
      db.prepare(
        `DELETE FROM cron_runs WHERE job_id = ? AND rowid NOT IN
         (SELECT rowid FROM cron_runs WHERE job_id = ? ORDER BY rowid DESC LIMIT ?)`,
      ).run(jobId, jobId, MAX_RUN_HISTORY);
      db.prepare(
        `UPDATE cron_jobs SET last_run = ?, updated_at = ?${nextRunAt !== undefined ? ', next_run_at = ?' : ''} WHERE id = ?`,
      ).run(
        JSON.stringify(record),
        record.finishedAt,
        ...(nextRunAt !== undefined ? [nextRunAt] : []),
        jobId,
      );
      return true;
    });
    return tx.immediate();
  } finally {
    db.close();
  }
}

/**
 * 推进调度时刻（有效期窗口外跳过等场景）：单条原子 UPDATE，
 * 只触 next_run_at / updated_at 两列，不覆盖并发 PATCH 或运行收尾。
 */
export function advanceCronSchedule(jobId: string, nextRunAt: string | undefined, homeDir: string = os.homedir()): void {
  if (!storeExists(homeDir)) return;
  const warnings: CronStoreWarning[] = [];
  const db = openCronDb(homeDir, warnings);
  try {
    db.prepare('UPDATE cron_jobs SET next_run_at = ?, updated_at = ? WHERE id = ?').run(
      nextRunAt ?? null,
      new Date().toISOString(),
      jobId,
    );
  } finally {
    db.close();
  }
}

/**
 * 加载任务清单。永不 throw：legacy 坏 JSON → corrupt=true + warning；
 * 库行级异常降级为跳过该条 + warning。
 *
 * T6 惰性回填：opts.projectRoots 提供时，旧任务（无 projectId）按 cwd 前缀
 * 匹配项目根，**仅在内存对象中补 projectId**，不改写库——直到该任务下一次被
 * 编辑才持久化。不传 roots 时不回填。
 */
export function loadCronJobs(
  homeDir: string = os.homedir(),
  opts: { projectRoots?: CronProjectRootRef[] } = {},
): LoadedCronStore {
  const warnings: CronStoreWarning[] = [];
  if (!storeExists(homeDir)) return { jobs: [], warnings, corrupt: false };
  const legacy = inspectLegacyJson(homeDir);
  const corrupt = legacy.state === 'corrupt';
  try {
    const db = openCronDb(homeDir, warnings);
    try {
      const rows = db.prepare('SELECT * FROM cron_jobs ORDER BY rowid').all() as JobRow[];
      const jobs: CronJob[] = [];
      for (const row of rows) {
        try {
          jobs.push(rowToJob(row, loadRuns(db, row.id), opts.projectRoots));
        } catch (e) {
          warnings.push({ message: `cron 任务行读取失败，已跳过（${row.id}）：${(e as Error).message}` });
        }
      }
      return { jobs, warnings, corrupt };
    } finally {
      db.close();
    }
  } catch (e) {
    warnings.push({ message: `cron 存储打开失败：${(e as Error).message}` });
    return { jobs: [], warnings, corrupt };
  }
}

/** 原子替换整个任务清单（IMMEDIATE 事务：清空 + 逐条插入；主要供测试与兼容路径用）。 */
export function saveCronJobs(jobs: CronJob[], homeDir: string = os.homedir()): void {
  throwIfCorrupt(homeDir);
  const warnings: CronStoreWarning[] = [];
  const db = openCronDb(homeDir, warnings);
  try {
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM cron_runs').run();
      db.prepare('DELETE FROM cron_jobs').run();
      const insertJob = db.prepare(
        `INSERT INTO cron_jobs
         (id, name, cron, prompt, cwd, enabled, max_cost_usd, permission, valid_from, valid_until,
          project_id, created_at, updated_at, next_run_at, running_since, last_run)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertRun = db.prepare('INSERT INTO cron_runs (job_id, record) VALUES (?, ?)');
      for (const job of jobs) {
        insertJob.run(
          job.id,
          job.name,
          job.cron,
          job.prompt,
          job.cwd,
          job.enabled ? 1 : 0,
          job.maxCostUsd ?? null,
          job.permission ?? null,
          job.validFrom ?? null,
          job.validUntil ?? null,
          job.projectId ?? null,
          job.createdAt,
          job.updatedAt,
          job.nextRunAt ?? null,
          job.runningSince ?? null,
          job.lastRun ? JSON.stringify(job.lastRun) : null,
        );
        for (const run of job.runs.slice(-MAX_RUN_HISTORY)) insertRun.run(job.id, JSON.stringify(run));
      }
    });
    tx.immediate();
  } finally {
    db.close();
  }
}

/** 新任务输入（id/时间戳/派生字段由本函数生成） */
export interface AddCronJobInput {
  name: string;
  cron: string;
  prompt: string;
  cwd: string;
  enabled?: boolean;
  maxCostUsd?: number;
  /** F-22b 权限模式；缺省 'default' */
  permission?: 'plan' | 'default' | 'yolo';
  /** F-22b 有效期起点（ISO）；缺省长期有效 */
  validFrom?: string;
  /** F-22b 有效期终点（ISO）；缺省长期有效 */
  validUntil?: string;
  /** T6：项目归属（projects.id）；Web POST 已校验存在性后传入，CLI 手工添加可不传 */
  projectId?: string;
  /** 从该时间起计算首次 nextRunAt；缺省 new Date() */
  from?: Date;
}

/**
 * 新增任务（IMMEDIATE 事务内校验 + 插入）。
 * 校验：name 非空且不与既有重名；cron 表达式合法（parse 失败原样抛出）；
 * cwd 解析为绝对路径。成功返回新任务（含预计算的 nextRunAt）。
 */
export function addCronJob(input: AddCronJobInput, homeDir: string = os.homedir()): CronJob {
  throwIfCorrupt(homeDir);
  const name = input.name.trim();
  if (!name) throw new Error('任务名称不能为空');
  if (!input.prompt.trim()) throw new Error('任务描述（prompt）不能为空');
  const cwd = path.resolve(input.cwd);
  if (!fs.existsSync(cwd)) throw new Error(`运行目录不存在：${cwd}`);
  // 表达式合法性在此校验（非法直接抛错，不落库）
  const next = nextRun(input.cron, input.from ?? new Date());

  const now = new Date().toISOString();
  const job: CronJob = {
    id: `cron-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    cron: input.cron.trim(),
    prompt: input.prompt,
    cwd,
    enabled: input.enabled ?? true,
    ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
    ...(input.permission !== undefined ? { permission: input.permission } : {}),
    ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
    ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    createdAt: now,
    updatedAt: now,
    ...(next ? { nextRunAt: next.toISOString() } : {}),
    runs: [],
  };
  const warnings: CronStoreWarning[] = [];
  const db = openCronDb(homeDir, warnings);
  try {
    const tx = db.transaction(() => {
      const dup = db.prepare('SELECT 1 FROM cron_jobs WHERE name = ?').get(name);
      if (dup) throw new Error(`任务名称已存在：${name}`);
      db.prepare(
        `INSERT INTO cron_jobs
         (id, name, cron, prompt, cwd, enabled, max_cost_usd, permission, valid_from, valid_until,
          project_id, created_at, updated_at, next_run_at, running_since, last_run)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      ).run(
        job.id,
        job.name,
        job.cron,
        job.prompt,
        job.cwd,
        job.enabled ? 1 : 0,
        job.maxCostUsd ?? null,
        job.permission ?? null,
        job.validFrom ?? null,
        job.validUntil ?? null,
        job.projectId ?? null,
        job.createdAt,
        job.updatedAt,
        job.nextRunAt ?? null,
      );
    });
    tx.immediate();
  } finally {
    db.close();
  }
  return job;
}

/** 更新任务的补丁（F-22b：permission/validFrom/validUntil 支持 null = 清除恢复缺省；undefined = 不动） */
export interface CronJobPatch {
  name?: string;
  cron?: string;
  prompt?: string;
  cwd?: string;
  enabled?: boolean;
  maxCostUsd?: number;
  /** null = 清除（恢复默认权限）；undefined = 不动 */
  permission?: 'plan' | 'default' | 'yolo' | null;
  /** null = 清除（恢复长期有效）；undefined = 不动 */
  validFrom?: string | null;
  /** null = 清除（恢复长期有效）；undefined = 不动 */
  validUntil?: string | null;
  /** T6：项目归属；null = 清除（恢复全局任务）；undefined = 不动 */
  projectId?: string | null;
}

/** 更新任务的可编辑字段（name/cron/prompt/cwd/enabled/maxCostUsd/permission/有效期/projectId）；返回更新后的任务。
 *  单个 IMMEDIATE 事务内「读 + 校验 + 写」，并发 PATCH 串行化不互相覆盖。
 *  T6：opts.projectRoots 传入时，旧任务（无 projectId）的 cwd 前缀回填值随本次编辑一并落盘。 */
export function updateCronJob(
  idOrName: string,
  patch: CronJobPatch,
  homeDir: string = os.homedir(),
  opts: { projectRoots?: CronProjectRootRef[] } = {},
): CronJob {
  throwIfCorrupt(homeDir);
  const warnings: CronStoreWarning[] = [];
  const db = openCronDb(homeDir, warnings);
  try {
    const tx = db.transaction((): CronJob => {
      const row = db.prepare('SELECT * FROM cron_jobs WHERE id = ? OR name = ?').get(idOrName, idOrName) as JobRow | undefined;
      if (!row) throw new Error(`未找到任务：${idOrName}`);
      const job = rowToJob(row, loadRuns(db, row.id), opts.projectRoots);
      if (patch.name !== undefined) {
        const name = patch.name.trim();
        if (!name) throw new Error('任务名称不能为空');
        const dup = db.prepare('SELECT 1 FROM cron_jobs WHERE name = ? AND id != ?').get(name, job.id);
        if (dup) throw new Error(`任务名称已存在：${name}`);
        job.name = name;
      }
      if (patch.cron !== undefined) {
        job.cron = patch.cron.trim();
        job.nextRunAt = nextRun(job.cron, new Date())?.toISOString(); // 表达式非法时在此抛出
      }
      if (patch.prompt !== undefined) job.prompt = patch.prompt;
      if (patch.cwd !== undefined) {
        const cwd = path.resolve(patch.cwd);
        if (!fs.existsSync(cwd)) throw new Error(`运行目录不存在：${cwd}`);
        job.cwd = cwd;
      }
      if (patch.enabled !== undefined) {
        job.enabled = patch.enabled;
        // 重新启用时从现在起重新计算下次运行，避免补跑停用期间积压的错过的时刻
        if (patch.enabled) job.nextRunAt = nextRun(job.cron, new Date())?.toISOString();
      }
      if (patch.maxCostUsd !== undefined) job.maxCostUsd = patch.maxCostUsd;
      // F-22b / T6：null = 清除字段（恢复缺省）；undefined = 不动
      if (patch.permission !== undefined) {
        if (patch.permission === null) delete job.permission;
        else job.permission = patch.permission;
      }
      if (patch.validFrom !== undefined) {
        if (patch.validFrom === null) delete job.validFrom;
        else job.validFrom = patch.validFrom;
      }
      if (patch.validUntil !== undefined) {
        if (patch.validUntil === null) delete job.validUntil;
        else job.validUntil = patch.validUntil;
      }
      if (patch.projectId !== undefined) {
        if (patch.projectId === null) delete job.projectId;
        else job.projectId = patch.projectId;
      }
      job.updatedAt = new Date().toISOString();
      db.prepare(
        `UPDATE cron_jobs SET name = ?, cron = ?, prompt = ?, cwd = ?, enabled = ?,
         max_cost_usd = ?, permission = ?, valid_from = ?, valid_until = ?, project_id = ?,
         updated_at = ?, next_run_at = ? WHERE id = ?`,
      ).run(
        job.name,
        job.cron,
        job.prompt,
        job.cwd,
        job.enabled ? 1 : 0,
        job.maxCostUsd ?? null,
        job.permission ?? null,
        job.validFrom ?? null,
        job.validUntil ?? null,
        job.projectId ?? null,
        job.updatedAt,
        job.nextRunAt ?? null,
        job.id,
      );
      return job;
    });
    return tx.immediate();
  } finally {
    db.close();
  }
}

/** 删除任务（连带运行历史）；返回被删任务。 */
export function removeCronJob(idOrName: string, homeDir: string = os.homedir()): CronJob {
  throwIfCorrupt(homeDir);
  const warnings: CronStoreWarning[] = [];
  const db = openCronDb(homeDir, warnings);
  try {
    const tx = db.transaction((): CronJob => {
      const row = db.prepare('SELECT * FROM cron_jobs WHERE id = ? OR name = ?').get(idOrName, idOrName) as JobRow | undefined;
      if (!row) throw new Error(`未找到任务：${idOrName}`);
      const job = rowToJob(row, loadRuns(db, row.id));
      db.prepare('DELETE FROM cron_runs WHERE job_id = ?').run(job.id);
      db.prepare('DELETE FROM cron_jobs WHERE id = ?').run(job.id);
      return job;
    });
    return tx.immediate();
  } finally {
    db.close();
  }
}

/** 按 id 或 name 精确匹配查找（无写副作用，可直接用于只读场景）。 */
export function findCronJob(jobs: CronJob[], idOrName: string): CronJob | undefined {
  return jobs.find((j) => j.id === idOrName || j.name === idOrName);
}

// ── JSON 视图（Web /api/cron 传输口径：snake_case，与 usage/memory 端点一致）──

/** 运行记录 → 传输 JSON（result_preview 截断已在写入时完成，这里只做字段重命名） */
export function cronRunToJson(r: CronRunRecord): Record<string, unknown> {
  return {
    trigger: r.trigger,
    started_at: r.startedAt,
    finished_at: r.finishedAt,
    duration_ms: r.durationMs,
    status: r.status,
    exit_code: r.exitCode,
    ...(r.sessionId ? { session_id: r.sessionId } : {}),
    ...(r.costUsd !== undefined ? { cost_usd: r.costUsd } : {}),
    ...(r.turns !== undefined ? { turns: r.turns } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.resultPreview ? { result_preview: r.resultPreview } : {}),
    ...(r.projectId ? { project_id: r.projectId } : {}),
  };
}

/** 任务 → 传输 JSON（清单/单查/编辑返回共用，字段口径见 docs/design-f22-cron.md §3） */
export function cronJobToJson(j: CronJob): Record<string, unknown> {
  return {
    id: j.id,
    name: j.name,
    cron: j.cron,
    prompt: j.prompt,
    cwd: j.cwd,
    enabled: j.enabled,
    ...(j.maxCostUsd !== undefined ? { max_cost_usd: j.maxCostUsd } : {}),
    ...(j.permission ? { permission: j.permission } : {}),
    ...(j.validFrom ? { valid_from: j.validFrom } : {}),
    ...(j.validUntil ? { valid_until: j.validUntil } : {}),
    ...(j.projectId ? { project_id: j.projectId } : {}),
    created_at: j.createdAt,
    updated_at: j.updatedAt,
    ...(j.nextRunAt ? { next_run_at: j.nextRunAt } : {}),
    ...(j.runningSince ? { running_since: j.runningSince } : {}),
    ...(j.lastRun ? { last_run: cronRunToJson(j.lastRun) } : {}),
    runs: j.runs.map(cronRunToJson),
  };
}

// ── 内部（legacy 迁移用校验） ────────────────────────────────────────────────

/** 单条任务结构校验（legacy cron.json 迁移用）：必填字段齐全且类型正确才接受。 */
function normalizeJob(raw: unknown, projectRoots?: CronProjectRootRef[]): CronJob | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.name !== 'string') return undefined;
  if (typeof r.cron !== 'string' || typeof r.prompt !== 'string' || typeof r.cwd !== 'string') return undefined;
  if (typeof r.createdAt !== 'string' || typeof r.updatedAt !== 'string') return undefined;
  // F-22b 字段级降级：单字段非法只丢弃该字段（按缺省语义处理），不丢整条任务
  const permission = (r as { permission?: unknown }).permission;
  const validFrom = (r as { validFrom?: unknown }).validFrom;
  const validUntil = (r as { validUntil?: unknown }).validUntil;
  const base: CronJob = {
    id: r.id,
    name: r.name,
    cron: r.cron,
    prompt: r.prompt,
    cwd: r.cwd,
    enabled: r.enabled !== false,
    ...(typeof r.maxCostUsd === 'number' ? { maxCostUsd: r.maxCostUsd } : {}),
    // permission ∉ 枚举 → 丢弃（按 'default' 处理）
    ...(typeof permission === 'string' && (CRON_PERMISSIONS as readonly string[]).includes(permission)
      ? { permission: permission as CronJob['permission'] }
      : {}),
    // 非 ISO 可解析字符串 → 丢弃（按长期有效处理）
    ...(typeof validFrom === 'string' && !Number.isNaN(Date.parse(validFrom)) ? { validFrom } : {}),
    ...(typeof validUntil === 'string' && !Number.isNaN(Date.parse(validUntil)) ? { validUntil } : {}),
    ...(typeof r.nextRunAt === 'string' ? { nextRunAt: r.nextRunAt } : {}),
    ...(typeof r.runningSince === 'string' ? { runningSince: r.runningSince } : {}),
    ...(typeof r.projectId === 'string' && r.projectId ? { projectId: r.projectId } : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    ...(isRunRecord(r.lastRun) ? { lastRun: r.lastRun } : {}),
    runs: Array.isArray(r.runs) ? r.runs.filter(isRunRecord).slice(-MAX_RUN_HISTORY) : [],
  };
  if (!base.projectId && projectRoots?.length) {
    const hit = projectRoots.find((p) => cwdMatchesRoot(base.cwd, p.root));
    if (hit) base.projectId = hit.id;
  }
  return base;
}

/** 运行记录结构校验（宽松：核心字段存在即可）。 */
function isRunRecord(raw: unknown): raw is CronRunRecord {
  if (raw === null || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.startedAt === 'string' &&
    typeof r.finishedAt === 'string' &&
    typeof r.status === 'string' &&
    (r.trigger === undefined || r.trigger === 'schedule' || r.trigger === 'manual')
  );
}
