/**
 * F-61 P0 GET /api/fleet 聚合（design-f61 §3.1）：真 SQLite + 注入 detect，零子进程。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChatMessage, ChatRequest, LLMProvider, StreamEvent } from '@delta/shared';
import { SessionService } from '../src/session/service.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { SessionHub, createWebServer } from '../src/server/index.js';
import { buildFleetSnapshot, FLEET_BUILTIN_ID, FLEET_DEFAULT_WINDOW_MS } from '../src/router/fleet.js';
import type { DetectedAgent, KnownAgentDef } from '../src/external/detect.js';
import type { WorkerTaskStatus } from '../src/router/types.js';

const NOW = 1_800_000_000_000;

function fakeAgent(id: string, version = '1.0.0'): DetectedAgent {
  const def = {
    id,
    label: id.toUpperCase(),
    kind: 'stream-json-jsonl',
    tier: 'B',
    executable: id,
    probeArgs: ['--version'],
    loginStateFiles: [],
    permissionArgs: { plan: [], default: [], yolo: [] },
  } as unknown as KnownAgentDef;
  return { def, command: `/bin/${id}`, version, source: 'path' };
}

let tmp = '';
let service: SessionService;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'delta-fleet-'));
  service = new SessionService(path.join(tmp, 'db.sqlite'));
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

/** 造一条任务并直接落指定状态（测试专用：绕过状态机，只验证聚合口径） */
function seedTask(executor: string | null, status: WorkerTaskStatus, finishedAt: number | null = null, usage?: { in: number; out: number; cost: number; billing?: 'metered' | 'subscription' }): void {
  const row = service.workerTasks.create({ projectId: 'p1', routerSessionId: 'r1', title: 't', goal: 'g', executor });
  const workerSession = `ws-${row.id}`;
  service.store.db
    .prepare('UPDATE worker_tasks SET status = ?, finished_at = ?, worker_session_id = ? WHERE id = ?')
    .run(status, finishedAt, workerSession, row.id);
  if (usage) service.store.recordUsage(workerSession, 1, usage.in, usage.out, usage.cost, '', usage.billing ?? 'metered');
}

const snapshot = (detected: DetectedAgent[] = [], checkLogin: (d: KnownAgentDef) => boolean = () => true) =>
  buildFleetSnapshot({ store: service.workerTasks, detect: async () => detected, checkLogin, now: NOW });

describe('buildFleetSnapshot', () => {
  it('空库：只有内置引擎且计数全 0', async () => {
    const s = await snapshot();
    expect(s.agents).toEqual([
      expect.objectContaining({ id: FLEET_BUILTIN_ID, state: 'online', active: { queued: 0, preflight: 0, running: 0, needs_decision: 0 } }),
    ]);
  });

  it('agent 三态：已登录 online / 未登录 login_required / 任务里出现但探测不到 offline', async () => {
    seedTask('cli:ghost', 'running');
    const s = await snapshot([fakeAgent('cli:a'), fakeAgent('cli:b')], (d) => d.id === 'cli:a');
    const state = Object.fromEntries(s.agents.map((a) => [a.id, a.state]));
    expect(state).toEqual({ [FLEET_BUILTIN_ID]: 'online', 'cli:a': 'online', 'cli:b': 'login_required', 'cli:ghost': 'offline' });
  });

  it('活跃态全量计数；终态只算窗口内；NULL executor 归内置', async () => {
    seedTask(null, 'running');
    seedTask(null, 'queued');
    seedTask(null, 'needs_decision');
    seedTask(null, 'done', NOW - 1000);
    seedTask(null, 'failed', NOW - FLEET_DEFAULT_WINDOW_MS - 1); // 窗口外
    seedTask('cli:a', 'failed', NOW - 1000);
    const s = await snapshot([fakeAgent('cli:a')]);
    const builtin = s.agents.find((a) => a.id === FLEET_BUILTIN_ID)!;
    expect(builtin.active).toEqual({ queued: 1, preflight: 0, running: 1, needs_decision: 1 });
    expect(builtin.recent).toEqual({ done: 1, failed: 0, canceled: 0 });
    expect(s.agents.find((a) => a.id === 'cli:a')!.recent.failed).toBe(1);
  });

  it('token 按 worker 会话聚合；金额只计 metered（subscription 不计）', async () => {
    seedTask('cli:a', 'done', NOW - 1000, { in: 100, out: 50, cost: 0.5 });
    seedTask('cli:a', 'done', NOW - 2000, { in: 10, out: 5, cost: 9, billing: 'subscription' });
    const a = (await snapshot([fakeAgent('cli:a')])).agents.find((x) => x.id === 'cli:a')!;
    expect({ tokens: a.tokens, cost: a.meteredCostUsd }).toEqual({ tokens: { input: 110, output: 55 }, cost: 0.5 });
  });

  it('探测抛错 → 静默空态，仍返回内置引擎', async () => {
    const s = await buildFleetSnapshot({ store: service.workerTasks, detect: async () => { throw new Error('boom'); }, now: NOW });
    expect(s.agents.map((a) => a.id)).toEqual([FLEET_BUILTIN_ID]);
  });
});

class MockProvider implements LLMProvider {
  readonly id = 'mock';
  async *chat(_req: ChatRequest): AsyncIterable<StreamEvent> {
    yield { type: 'done' };
  }
  estimateTokens(messages: ChatMessage[]): number {
    return messages.length;
  }
}

describe('GET /api/fleet', () => {
  it('200 + 快照结构（走声明式路由，注入 externalDetect）', async () => {
    seedTask('cli:a', 'running');
    const hub = new SessionHub({ service, registry: new ToolRegistry(), resolveProvider: async () => new MockProvider() });
    const server = createWebServer({ service, hub, port: 0, externalDetect: async () => [fakeAgent('cli:a')] });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const res = await fetch(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/api/fleet`);
      const body = (await res.json()) as { windowMs: number; agents: Array<{ id: string; active: { running: number } }> };
      expect({ status: res.status, windowMs: body.windowMs, running: body.agents.find((a) => a.id === 'cli:a')?.active.running }).toEqual({
        status: 200,
        windowMs: FLEET_DEFAULT_WINDOW_MS,
        running: 1,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
