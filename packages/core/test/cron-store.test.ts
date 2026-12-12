/**
 * F-22 定时任务 —— 调度存储单测（P1 整改后：SQLite 存储）：
 * CRUD、name 唯一、nextRunAt 预计算/重算、坏 legacy JSON 拒写与降级读、
 * 非法条目跳过、运行历史截断 20 条、legacy cron.json 自动迁移、原子 CAS 抢锁。
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  acquireCronLock,
  addCronJob,
  cronJobToJson,
  findCronJob,
  formatCronLockToken,
  isInValidWindow,
  loadCronJobs,
  MAX_RUN_HISTORY,
  parseCronLockTime,
  releaseCronLock,
  removeCronJob,
  saveCronJobs,
  updateCronJob,
  userCronConfigPath,
  type CronJob,
} from '../src/cron/store.js';
import { nextRun } from '../src/cron/parse.js';

/** 临时 home 目录（含 .delta） */
function tmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-cron-home-'));
  fs.mkdirSync(path.join(dir, '.delta'), { recursive: true });
  return dir;
}

/** 临时项目目录（作为 cwd） */
function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'delta-cron-proj-'));
}

const FROM = new Date(2026, 9, 1, 8, 0, 0, 0); // 2026-10-01 08:00 本地

function addSample(home: string, name = 'job-a', cron = '30 8 * * *'): CronJob {
  return addCronJob({ name, cron, prompt: '整理日报', cwd: tmpProject(), from: FROM }, home);
}

describe('F-22 cron 存储 CRUD', () => {
  it('空文件清单加载：无任务无警告不 corrupt', () => {
    const home = tmpHome();
    const r = loadCronJobs(home);
    expect(r.jobs).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.corrupt).toBe(false);
  });

  it('addCronJob：生成 id / 预计算 nextRunAt / cwd 绝对路径化', () => {
    const home = tmpHome();
    const job = addSample(home);
    expect(job.id).toMatch(/^cron-/);
    expect(job.enabled).toBe(true);
    expect(job.runs).toEqual([]);
    expect(path.isAbsolute(job.cwd)).toBe(true);
    expect(job.nextRunAt).toBe(nextRun('30 8 * * *', FROM)!.toISOString());
    // 落盘可读回
    expect(loadCronJobs(home).jobs).toHaveLength(1);
  });

  it('addCronJob：name 重复 / 空 name / 非法 cron / 目录不存在 → 拒绝', () => {
    const home = tmpHome();
    addSample(home, 'dup');
    expect(() => addCronJob({ name: 'dup', cron: '* * * * *', prompt: 'x', cwd: tmpProject() }, home)).toThrow(/已存在/);
    expect(() => addCronJob({ name: '  ', cron: '* * * * *', prompt: 'x', cwd: tmpProject() }, home)).toThrow(/名称/);
    expect(() => addCronJob({ name: 'bad', cron: '60 * * * *', prompt: 'x', cwd: tmpProject() }, home)).toThrow(/分钟/);
    expect(() => addCronJob({ name: 'noCwd', cron: '* * * * *', prompt: 'x', cwd: '/definitely/not/exist-xyz' }, home)).toThrow(/不存在/);
  });

  it('updateCronJob：改 cron 重算 nextRunAt；disable→enable 从当下重算', () => {
    const home = tmpHome();
    const job = addSample(home, 'u1');
    const updated = updateCronJob('u1', { cron: '0 22 * * *' }, home);
    expect(updated.cron).toBe('0 22 * * *');
    expect(updated.nextRunAt).toBe(nextRun('0 22 * * *', new Date())!.toISOString());
    // 改名冲突检测
    addSample(home, 'u2');
    expect(() => updateCronJob('u1', { name: 'u2' }, home)).toThrow(/已存在/);
    // disable 后 enable：nextRunAt 重算且 > now
    updateCronJob('u1', { enabled: false }, home);
    const reEnabled = updateCronJob('u1', { enabled: true }, home);
    expect(Date.parse(reEnabled.nextRunAt!)).toBeGreaterThan(Date.now() - 1000);
  });

  it('updateCronJob / removeCronJob：未找到任务 → 报错', () => {
    const home = tmpHome();
    expect(() => updateCronJob('ghost', { enabled: false }, home)).toThrow(/未找到/);
    expect(() => removeCronJob('ghost', home)).toThrow(/未找到/);
  });

  it('removeCronJob：按 name 删除并落盘', () => {
    const home = tmpHome();
    addSample(home, 'gone');
    const removed = removeCronJob('gone', home);
    expect(removed.name).toBe('gone');
    expect(loadCronJobs(home).jobs).toHaveLength(0);
  });

  it('findCronJob：id 与 name 均可命中', () => {
    const home = tmpHome();
    const job = addSample(home, 'f1');
    expect(findCronJob(loadCronJobs(home).jobs, job.id)!.name).toBe('f1');
    expect(findCronJob(loadCronJobs(home).jobs, 'f1')!.id).toBe(job.id);
    expect(findCronJob(loadCronJobs(home).jobs, 'nope')).toBeUndefined();
  });
});

describe('F-22 cron 存储健壮性', () => {
  it('坏 JSON：读降级（corrupt + warning），写拒绝', () => {
    const home = tmpHome();
    fs.writeFileSync(userCronConfigPath(home), '{ broken json', 'utf8');
    const r = loadCronJobs(home);
    expect(r.corrupt).toBe(true);
    expect(r.jobs).toEqual([]);
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(() => addSample(home)).toThrow(/无法解析/);
    expect(() => removeCronJob('x', home)).toThrow(/无法解析/);
  });

  it('非法条目跳过并警告；jobs 缺数组视为空清单', () => {
    const home = tmpHome();
    const file = userCronConfigPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, jobs: [{ id: 'x', name: 'n', cron: '* * * * *', prompt: 'p', cwd: '/tmp', createdAt: 't', updatedAt: 't' }, 'junk', { nope: 1 }] }),
      'utf8',
    );
    const r = loadCronJobs(home);
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0]!.name).toBe('n');
    expect(r.corrupt).toBe(false);
    expect(r.warnings).toHaveLength(2); // junk 与 {nope:1} 各一条

    // jobs 缺数组视为空清单（独立 home：迁移完成后 cron.json 已改名 .migrated，
    // 重写它不会再影响库内容——SQLite 语义下「重铺文件」不等于「重铺存储」）
    const home2 = tmpHome();
    const file2 = userCronConfigPath(home2);
    fs.mkdirSync(path.dirname(file2), { recursive: true });
    fs.writeFileSync(file2, JSON.stringify({ version: 1 }), 'utf8');
    expect(loadCronJobs(home2).jobs).toEqual([]);
  });

  it('运行历史截断：超过 20 条滚动淘汰最旧', () => {
    const home = tmpHome();
    const job = addSample(home, 'hist');
    job.runs = Array.from({ length: 25 }, (_, i) => ({
      trigger: 'schedule' as const,
      startedAt: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
      finishedAt: `2026-01-01T00:${String(i).padStart(2, '0')}:30.000Z`,
      durationMs: 30000,
      status: 'completed' as const,
      exitCode: 0,
    }));
    const { jobs } = loadCronJobs(home);
    jobs[0]!.runs = job.runs;
    saveCronJobs(jobs, home);
    const reloaded = loadCronJobs(home).jobs[0]!;
    expect(reloaded.runs).toHaveLength(MAX_RUN_HISTORY);
    expect(reloaded.runs[0]!.startedAt).toContain('05'); // 最旧 5 条被淘汰（25-20=5）
  });

  it('saveCronJobs 原子写：不留 tmp 文件', () => {
    const home = tmpHome();
    addSample(home);
    const dir = path.dirname(userCronConfigPath(home));
    const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
    expect(leftovers).toEqual([]);
  });
});

describe('F-22b 有效期与权限字段', () => {
  it('addCronJob 携带新字段落盘并读回；cronJobToJson 输出 snake_case（存在才输出）', () => {
    const home = tmpHome();
    const job = addCronJob(
      {
        name: 'f22b',
        cron: '30 8 * * *',
        prompt: 'p',
        cwd: tmpProject(),
        permission: 'yolo',
        validFrom: '2026-01-01T00:00:00.000Z',
        validUntil: '2026-12-31T23:59:59.000Z',
      },
      home,
    );
    expect(job.permission).toBe('yolo');
    expect(job.validFrom).toBe('2026-01-01T00:00:00.000Z');
    const disk = loadCronJobs(home).jobs[0]!;
    expect(disk.permission).toBe('yolo');
    expect(disk.validUntil).toBe('2026-12-31T23:59:59.000Z');
    // 传输口径：snake_case，存在才输出
    const json = cronJobToJson(disk) as Record<string, unknown>;
    expect(json.permission).toBe('yolo');
    expect(json.valid_from).toBe('2026-01-01T00:00:00.000Z');
    expect(json.valid_until).toBe('2026-12-31T23:59:59.000Z');
    // 缺省任务：三字段均不输出（缺省 = default / 长期有效）
    const plainJob = addSample(home, 'plain');
    const plain = cronJobToJson(plainJob) as Record<string, unknown>;
    expect('permission' in plain).toBe(false);
    expect('valid_from' in plain).toBe(false);
    expect('valid_until' in plain).toBe(false);
  });

  it('updateCronJob：null 清除（恢复缺省）；undefined 不动；旧文件（无新字段）读写不丢原有字段', () => {
    const home = tmpHome();
    addCronJob(
      {
        name: 'patched',
        cron: '30 8 * * *',
        prompt: 'p',
        cwd: tmpProject(),
        permission: 'plan',
        validFrom: '2026-01-01T00:00:00.000Z',
        validUntil: '2026-12-31T23:59:59.000Z',
      },
      home,
    );
    // undefined = 不动
    let job = updateCronJob('patched', { prompt: 'p2' }, home);
    expect(job.permission).toBe('plan');
    expect(job.validFrom).toBeDefined();
    // null = 清除
    job = updateCronJob('patched', { permission: null, validFrom: null, validUntil: null }, home);
    expect(job.permission).toBeUndefined();
    expect(job.validFrom).toBeUndefined();
    expect(job.validUntil).toBeUndefined();
    // 落盘确认：字段被移除（存储缺省即清除态，不落 null）
    const disk = loadCronJobs(home).jobs[0]!;
    expect(disk.permission).toBeUndefined();
    expect(disk.validUntil).toBeUndefined();
    // legacy cron.json（无新字段）= 长期有效 + default：独立 home 写 legacy 文件走真实迁移路径，
    // 迁移后读写不丢原有字段
    const homeL = tmpHome();
    const fileL = userCronConfigPath(homeL);
    fs.writeFileSync(
      fileL,
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: 'legacy-1',
            name: 'legacy',
            cron: '* * * * *',
            prompt: 'p',
            cwd: '/tmp',
            enabled: true,
            maxCostUsd: 0.5,
            createdAt: 't',
            updatedAt: 't',
            nextRunAt: '2026-01-01T00:00:00.000Z',
            runs: [],
          },
        ],
      }),
      'utf8',
    );
    const reloaded = loadCronJobs(homeL).jobs.find((j) => j.name === 'legacy')!;
    expect(reloaded.permission).toBeUndefined();
    expect(reloaded.validFrom).toBeUndefined();
    expect(reloaded.validUntil).toBeUndefined();
    expect(reloaded.maxCostUsd).toBe(0.5);
    expect(reloaded.nextRunAt).toBe('2026-01-01T00:00:00.000Z');
    const saved = updateCronJob('legacy', { enabled: false }, homeL);
    expect(saved.maxCostUsd).toBe(0.5);
  });

  it('normalize 字段级降级：单字段非法只丢该字段，不丢整条任务', () => {
    const home = tmpHome();
    const file = userCronConfigPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: 'x1',
            name: 'degraded',
            cron: '* * * * *',
            prompt: 'p',
            cwd: '/tmp',
            enabled: true,
            createdAt: 't',
            updatedAt: 't',
            permission: 'sudo', // 非法枚举 → 丢弃（按 default 处理）
            validFrom: 'not-a-date', // 非 ISO → 丢弃
            validUntil: 12345, // 非字符串 → 丢弃
            runs: [],
          },
        ],
      }),
      'utf8',
    );
    const r = loadCronJobs(home);
    expect(r.warnings).toHaveLength(0); // 字段级降级不产生整条 warning
    expect(r.jobs).toHaveLength(1);
    const job = r.jobs[0]!;
    expect(job.name).toBe('degraded');
    expect(job.permission).toBeUndefined();
    expect(job.validFrom).toBeUndefined();
    expect(job.validUntil).toBeUndefined();
  });

  it('isInValidWindow 三态（窗口前/内/后）+ 含两端边界 + 非法日期字段视为无界', () => {
    const due = new Date(2026, 5, 1, 9, 0, 0);
    // 缺省字段 = 无界
    expect(isInValidWindow({}, due)).toBe(true);
    // 仅 validFrom：前 false / 等于（边界含）/ 后 true
    expect(isInValidWindow({ validFrom: new Date(2026, 5, 1, 9, 0, 1).toISOString() }, due)).toBe(false);
    expect(isInValidWindow({ validFrom: due.toISOString() }, due)).toBe(true);
    expect(isInValidWindow({ validFrom: new Date(2026, 4, 1).toISOString() }, due)).toBe(true);
    // 仅 validUntil：due 早于终点 true / 等于（边界含）true / due 晚于终点（窗口已过）false
    expect(isInValidWindow({ validUntil: new Date(2026, 5, 1, 9, 0, 1).toISOString() }, due)).toBe(true);
    expect(isInValidWindow({ validUntil: due.toISOString() }, due)).toBe(true);
    expect(isInValidWindow({ validUntil: new Date(2026, 5, 1, 8, 59, 59).toISOString() }, due)).toBe(false);
    // 双字段：窗口内 / 窗口外
    const win = { validFrom: new Date(2026, 4, 1).toISOString(), validUntil: new Date(2026, 5, 30).toISOString() };
    expect(isInValidWindow(win, due)).toBe(true);
    expect(isInValidWindow({ ...win, validUntil: new Date(2026, 4, 30).toISOString() }, due)).toBe(false);
    // 非法日期字段（normalize 后不应出现，但函数容错）：视为无界
    expect(isInValidWindow({ validFrom: 'garbage', validUntil: 'garbage' }, due)).toBe(true);
  });
});

describe('F-22 收口：运行锁 token 与 check-and-set', () => {
  it('formatCronLockToken：pid:epochMs:rand 三段；parseCronLockTime 取回时刻；旧版裸 ISO 串兼容', () => {
    const now = new Date(2026, 10, 9, 15, 0, 0);
    const token = formatCronLockToken(now);
    const parts = token.split(':');
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe(String(process.pid));
    expect(Number(parts[1])).toBe(now.getTime());
    expect(parts[2]!.length).toBeGreaterThan(0);
    expect(parseCronLockTime(token)).toBe(now.getTime());
    // 旧版裸 ISO 串（存量 cron.json）仍可解析
    const iso = '2026-01-01T00:00:00.000Z';
    expect(parseCronLockTime(iso)).toBe(Date.parse(iso));
    expect(parseCronLockTime('garbage')).toBeUndefined();
  });

  it('acquireCronLock：无锁 → 拿到并落盘；有锁未过期 → 拒绝；残留过期 → 覆盖抢锁', () => {
    const home = tmpHome();
    const job = addSample(home, 'locky');
    const t1 = formatCronLockToken();
    expect(acquireCronLock(job.id, t1, home)).toBe(true);
    expect(loadCronJobs(home).jobs[0]!.runningSince).toBe(t1);
    const t2 = formatCronLockToken();
    expect(acquireCronLock(job.id, t2, home)).toBe(false); // 未过期：另一进程持有
    expect(loadCronJobs(home).jobs[0]!.runningSince).toBe(t1);
    // 25h 前的崩溃残留 → 覆盖抢锁
    const { jobs } = loadCronJobs(home);
    jobs[0]!.runningSince = `${process.pid}:${Date.now() - 25 * 3600_000}:stalepid`;
    saveCronJobs(jobs, home);
    expect(acquireCronLock(job.id, t2, home)).toBe(true);
    expect(loadCronJobs(home).jobs[0]!.runningSince).toBe(t2);
  });

  it('releaseCronLock：归属匹配才清除；token 不匹配不动；重复释放幂等', () => {
    const home = tmpHome();
    const job = addSample(home, 'unlocky');
    const t1 = formatCronLockToken();
    acquireCronLock(job.id, t1, home);
    releaseCronLock(job.id, 'not-mine', home);
    expect(loadCronJobs(home).jobs[0]!.runningSince).toBe(t1);
    releaseCronLock(job.id, t1, home);
    expect(loadCronJobs(home).jobs[0]!.runningSince).toBeUndefined();
    releaseCronLock(job.id, t1, home); // 幂等：已清除不动
  });

  it('acquireCronLock：任务不存在 / cron.json 损坏 → false', () => {
    const home = tmpHome();
    expect(acquireCronLock('ghost', formatCronLockToken(), home)).toBe(false);
    const job = addSample(home, 'corruptcase');
    fs.writeFileSync(userCronConfigPath(home), '{ nope', 'utf8');
    expect(acquireCronLock(job.id, formatCronLockToken(), home)).toBe(false);
  });

  it('同一任务先后两次 acquire（不同 token）：恰一次成功（重读校验放行赢家）', () => {
    const home = tmpHome();
    const job = addSample(home, 'cas');
    // token 内嵌时刻必须是「刚刚」（远古时间戳会被判定为崩溃残留而放行覆盖）
    const t1 = `p1:${Date.now()}:aaa`;
    const t2 = `p2:${Date.now()}:bbb`;
    const r1 = acquireCronLock(job.id, t1, home);
    const r2 = acquireCronLock(job.id, t2, home);
    expect([r1, r2].filter(Boolean)).toHaveLength(1);
    expect(loadCronJobs(home).jobs[0]!.runningSince).toBe(r1 ? t1 : t2);
  });
});

describe('架构收口 T6：projectId 惰性回填与编辑落盘', () => {
  const ROOT = '/tmp/t6-proj-a';

  function addJobAtRoot(home: string, name: string): CronJob {
    fs.mkdirSync(`${ROOT}/sub`, { recursive: true }); // addCronJob 校验 cwd 存在
    // cwd 落在项目根内（子目录），但任务本身无 projectId（模拟旧文件）
    return addCronJob({ name, cron: '30 8 * * *', prompt: 'p', cwd: `${ROOT}/sub`, from: FROM }, home);
  }

  it('loadCronJobs 携带 projectRoots：旧任务按 cwd 前缀在内存回填 projectId，磁盘不变', () => {
    const home = tmpHome();
    const job = addJobAtRoot(home, 'backfill');
    expect(job.projectId).toBeUndefined(); // addCronJob 不回填（写入即所见）
    // 库存无 projectId（不带 roots 直读即磁盘真相——SQLite 语义下没有可旁路的 raw 文件）
    expect(loadCronJobs(home).jobs[0]!.projectId).toBeUndefined();

    const { jobs, warnings } = loadCronJobs(home, { projectRoots: [{ id: 'p-a', root: ROOT }] });
    expect(warnings).toHaveLength(0);
    expect(jobs[0]!.projectId).toBe('p-a'); // 内存回填
    // 库仍未写（惰性）：不带 roots 再读依旧无 projectId
    expect(loadCronJobs(home).jobs[0]!.projectId).toBeUndefined();
  });

  it('不传 projectRoots 不回填；cwd 不匹配的根不误归属', () => {
    const home = tmpHome();
    addJobAtRoot(home, 'nomatch');
    expect(loadCronJobs(home).jobs[0]!.projectId).toBeUndefined();
    const r = loadCronJobs(home, { projectRoots: [{ id: 'p-other', root: '/tmp/t6-other' }] });
    expect(r.jobs[0]!.projectId).toBeUndefined();
  });

  it('编辑该任务时回填值随补丁一并落盘（惰性 → 持久化）', () => {
    const home = tmpHome();
    addJobAtRoot(home, 'editme');
    const roots = [{ id: 'p-a', root: ROOT }];
    const updated = updateCronJob('editme', { prompt: 'p2' }, home, { projectRoots: roots });
    expect(updated.projectId).toBe('p-a');
    // 落盘确认：编辑后磁盘出现 projectId
    const disk = loadCronJobs(home).jobs.find((j) => j.name === 'editme')!;
    expect(disk.projectId).toBe('p-a');
  });

  it('PATCH projectId null 清除恢复全局任务；「移动目录」后归属仍以 projectId 为准', () => {
    const home = tmpHome();
    fs.mkdirSync(`${ROOT}/sub`, { recursive: true });
    const elsewhere = tmpProject(); // 已存在的另一个目录（updateCronJob 校验 cwd 存在）
    addCronJob({ name: 'pinned', cron: '30 8 * * *', prompt: 'p', cwd: `${ROOT}/sub`, from: FROM, projectId: 'p-a' }, home);
    // cwd 移到别处：projectId 不受 cwd 前缀影响（不再因前缀失配而丢失）
    const moved = updateCronJob('pinned', { cwd: elsewhere }, home, { projectRoots: [{ id: 'p-b', root: elsewhere }] });
    expect(moved.projectId).toBe('p-a'); // 归属以 projectId 为准
    // null 清除
    const cleared = updateCronJob('pinned', { projectId: null }, home);
    expect(cleared.projectId).toBeUndefined();
    expect(loadCronJobs(home).jobs[0]!.projectId).toBeUndefined();
  });
});

describe('P1 整改：legacy cron.json → cron.db 自动迁移', () => {
  function writeLegacy(home: string, jobs: unknown[]): void {
    const file = userCronConfigPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, jobs }), 'utf8');
  }
  const legacyJob = (id: string, name: string): Record<string, unknown> => ({
    id,
    name,
    cron: '30 8 * * *',
    prompt: 'p',
    cwd: '/tmp',
    enabled: true,
    createdAt: 't',
    updatedAt: 't',
    nextRunAt: '2026-01-01T00:00:00.000Z',
    lastRun: { trigger: 'schedule', startedAt: 's', finishedAt: 'f', durationMs: 1, status: 'completed', exitCode: 0 },
    runs: [{ trigger: 'schedule', startedAt: 's', finishedAt: 'f', durationMs: 1, status: 'completed', exitCode: 0 }],
  });

  it('首次打开自动迁移：任务/运行历史/lastRun 完整入库，原文件改名 .migrated', () => {
    const home = tmpHome();
    writeLegacy(home, [legacyJob('j1', 'mig')]);
    const r = loadCronJobs(home);
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0]!.name).toBe('mig');
    expect(r.jobs[0]!.runs).toHaveLength(1);
    expect(r.jobs[0]!.lastRun?.status).toBe('completed');
    // 原文件已改名，二次加载不重复迁移（INSERT OR IGNORE 幂等）
    expect(fs.existsSync(userCronConfigPath(home))).toBe(false);
    expect(fs.existsSync(`${userCronConfigPath(home)}.migrated`)).toBe(true);
    expect(loadCronJobs(home).jobs).toHaveLength(1);
  });

  it('迁移幂等：cron.json 与库中已有同 id 任务时不覆盖库内新版本', () => {
    const home = tmpHome();
    writeLegacy(home, [legacyJob('j1', 'mig')]);
    loadCronJobs(home); // 触发迁移
    // 库内演进（改名），再人为放回一份旧 cron.json（如降级版本写过）
    updateCronJob('mig', { prompt: 'new-prompt' }, home);
    writeLegacy(home, [legacyJob('j1', 'mig')]);
    const r = loadCronJobs(home);
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0]!.prompt).toBe('new-prompt'); // INSERT OR IGNORE：库内优先
  });

  it('坏 legacy JSON：不迁移、corrupt=true、写拒绝；修复后可正常迁移', () => {
    const home = tmpHome();
    const file = userCronConfigPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ broken', 'utf8');
    expect(loadCronJobs(home).corrupt).toBe(true);
    expect(() => addCronJob({ name: 'x', cron: '* * * * *', prompt: 'p', cwd: '/tmp' }, home)).toThrow(/无法解析/);
    // 修复后能正常走迁移路径
    writeLegacy(home, [legacyJob('j1', 'fixed')]);
    const r = loadCronJobs(home);
    expect(r.corrupt).toBe(false);
    expect(r.jobs.map((j) => j.name)).toContain('fixed');
  });

  it('原子 CAS：并发语义序列——先 acquire 成功后，二次 acquire（不同 token）必失败', () => {
    const home = tmpHome();
    const job = addSample(home, 'cas-atomic');
    expect(acquireCronLock(job.id, `p1:${Date.now()}:aaa`, home)).toBe(true);
    // 锁未过期时第二个进程（不同 token）抢锁失败——SQLite 单 UPDATE 原子守卫
    expect(acquireCronLock(job.id, `p2:${Date.now()}:bbb`, home)).toBe(false);
    // 释放后可再抢
    releaseCronLock(job.id, loadCronJobs(home).jobs[0]!.runningSince!, home);
    expect(acquireCronLock(job.id, `p3:${Date.now()}:ccc`, home)).toBe(true);
  });
});
