import { describe, expect, it, beforeEach } from 'vitest';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import type { AgentEvent, ChatMessage, ChatRequest, LLMProvider, Plan, StreamEvent, TaskNode } from '@delta/shared';
import { BudgetManager } from '../src/context/budget.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolContext } from '../src/tools/types.js';
import { SessionStore } from '../src/session/store.js';
import { TaskStore } from '../src/session/tasks.js';
import { PlanRunStore } from '../src/session/plan-runs.js';
import type { RunContext } from '../src/engine/react.js';
import { runPlanExecute } from '../src/engine/plan-execute.js';
import { runMultiAgent, requeueFailed } from '../src/engine/orchestrator.js';
import { isContinueIntent } from '../src/engine/plan-resume.js';

class MockProvider implements LLMProvider {
  readonly id = 'mock';
  readonly requests: ChatRequest[] = [];
  constructor(
    private script: Array<{ text?: string }>,
    private onFirstRequest?: () => void,
  ) {}
  async *chat(req: ChatRequest): AsyncIterable<StreamEvent> {
    this.requests.push(req);
    if (this.requests.length === 1) this.onFirstRequest?.();
    const next = this.script.shift();
    if (!next) {
      yield { type: 'error', message: 'mock script exhausted', retriable: false };
      return;
    }
    if (next.text) for (const chunk of next.text.match(/.{1,5}/gs) ?? []) yield { type: 'text_delta', text: chunk };
    yield { type: 'usage', input: 10, output: 5 };
    yield { type: 'done' };
  }
  estimateTokens(messages: ChatMessage[]): number {
    return messages.reduce((n, m) => n + m.content.length, 0);
  }
}

let tmpRoot = '';
let store: SessionStore;
let tasks: TaskStore;
let planRuns: PlanRunStore;

beforeEach(async () => {
  tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'yz-plan-resume-'));
  store = new SessionStore(path.join(tmpRoot, 'test.db'));
  tasks = new TaskStore(store.db);
  planRuns = new PlanRunStore(store.db);
});

function node(id: string, deps: string[] = [], over: Partial<TaskNode> = {}): TaskNode {
  return { id, goal: `goal ${id}`, deps, suggestedTools: [], status: 'pending', retries: 0, ...over };
}

function planOf(nodes: TaskNode[]): Plan {
  return { goal: '长任务总目标', nodes, revision: 1, createdAt: Date.now() };
}

function makeCtx(provider: LLMProvider, over: Partial<RunContext> = {}): RunContext {
  const toolCtx: ToolContext = {
    projectRoot: tmpRoot,
    signal: new AbortController().signal,
    confirm: async () => ({ kind: 'allow' }),
    askUser: async () => 'ok',
    todos: [],
  };
  return {
    sessionId: 's1',
    projectId: 'p1',
    mode: 'plan-execute',
    model: 'mock-model',
    systemPrompt: 'SYS',
    maxTurns: 10,
    signal: new AbortController().signal,
    provider,
    registry: new ToolRegistry(),
    toolContext: toolCtx,
    budget: new BudgetManager({ maxTokens: 10_000_000, maxCostUsd: 1000 }),
    windowTokens: 200_000,
    tasks,
    plan: { resume: true },
    ...over,
  };
}

async function collect(gen: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

function seedActiveRun(plan: Plan, input = '原始长任务', mode = 'plan-execute') {
  tasks.createPlan('s1', plan);
  return planRuns.create({ sessionId: 's1', mode, input, plan });
}

describe('plan_runs 持久化', () => {
  it('create 原子终结旧 active run；update/finish 往返', () => {
    const plan = planOf([node('n1')]);
    const first = planRuns.create({ sessionId: 's1', mode: 'plan-execute', input: 'one', plan });
    const second = planRuns.create({ sessionId: 's1', mode: 'plan-execute', input: 'two', plan });
    expect(planRuns.get(first.id)!.status).toBe('canceled');
    expect(planRuns.active('s1')!.id).toBe(second.id);

    plan.revision = 3;
    planRuns.update(second.id, plan, 2);
    expect(planRuns.get(second.id)!.revision).toBe(3);
    expect(planRuns.get(second.id)!.round).toBe(2);
    expect(planRuns.parsePlan(planRuns.get(second.id)!)!.revision).toBe(3);

    planRuns.finish(second.id, 'completed');
    expect(planRuns.active('s1')).toBeUndefined();
    expect(planRuns.get(second.id)!.finished_at).not.toBeNull();
  });

  it('硬删除会话时级联清除 plan_runs 与 tasks', () => {
    const plan = planOf([node('n1')]);
    const run = seedActiveRun(plan);
    store.hardDeleteSession('s1');
    expect(planRuns.get(run.id)).toBeUndefined();
    expect(tasks.list('s1')).toHaveLength(0);
  });

  it('syncPlan 保留 checkpoint，且不把好节点回 queued', () => {
    const plan = planOf([node('n1'), node('n2')]);
    tasks.createPlan('s1', plan);
    tasks.complete('s1', 'n1', 'done result');
    tasks.checkpoint('s1', 'n2', { steps: ['write_file(a.ts)'], files: ['a.ts'], updatedAt: 1 });

    plan.nodes[0]!.status = 'done';
    plan.nodes[0]!.result = 'done result';
    plan.nodes[1]!.status = 'pending';
    tasks.syncPlan('s1', plan);

    expect(tasks.get('s1', 'n1')!.status).toBe('completed');
    expect(tasks.get('s1', 'n2')!.status).toBe('queued');
    expect(tasks.getCheckpoint('s1', 'n2')!.files).toEqual(['a.ts']);
  });
});

describe('plan-execute 断点恢复', () => {
  it('显式 resume：done 节点不重跑，queued 节点带 checkpoint 续跑并汇总', async () => {
    const plan = planOf([node('n1'), node('n2', ['n1'])]);
    const run = seedActiveRun(plan);
    tasks.complete('s1', 'n1', 'n1 已完成');
    tasks.checkpoint('s1', 'n2', { steps: ['write_file(a.ts)'], files: ['a.ts'], updatedAt: 1 });

    const provider = new MockProvider([
      { text: 'n2 续跑完成' },
      { text: '## 最终汇总' },
    ]);
    const events = await collect(runPlanExecute(makeCtx(provider), [], '继续'));

    expect(events.some((e) => e.type === 'subtask_start' && e.nodeId === 'n1')).toBe(false);
    expect(events.some((e) => e.type === 'subtask_start' && e.nodeId === 'n2')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(planRuns.get(run.id)!.status).toBe('completed');
    expect(provider.requests).toHaveLength(2); // n2 + summarizer，无 planner/classifier
    const subtaskSystem = provider.requests[0]!.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(subtaskSystem).toContain('断点续跑');
    expect(subtaskSystem).toContain('write_file(a.ts)');
  });

  it('暂停保留 active Plan：running 节点回 queued，不计重试，再次继续后完成', async () => {
    const plan = planOf([node('n1')]);
    const run = seedActiveRun(plan);
    const controller = new AbortController();
    const pauseProvider = new MockProvider([], () => controller.abort('pause'));

    await collect(runPlanExecute(makeCtx(pauseProvider, { signal: controller.signal }), [], '继续'));

    expect(planRuns.get(run.id)!.status).toBe('active');
    expect(tasks.get('s1', 'n1')!.status).toBe('queued');
    expect(tasks.get('s1', 'n1')!.retries).toBe(0);

    const provider = new MockProvider([{ text: 'n1 恢复完成' }, { text: '## 汇总' }]);
    const events = await collect(runPlanExecute(makeCtx(provider), [], '继续'));

    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(provider.requests).toHaveLength(2); // n1 + summarizer
    expect(planRuns.get(run.id)!.status).toBe('completed');
  });

  it('普通停止终结 active Plan：节点不回 queued，后续无 active run 可恢复', async () => {
    const plan = planOf([node('n1')]);
    const run = seedActiveRun(plan);
    const controller = new AbortController();
    const stopProvider = new MockProvider([], () => controller.abort());

    await collect(runPlanExecute(makeCtx(stopProvider, { signal: controller.signal }), [], '继续'));

    expect(planRuns.get(run.id)!.status).toBe('canceled');
    expect(planRuns.active('s1')).toBeUndefined();
    expect(tasks.get('s1', 'n1')!.status).toBe('failed');
  });

  it('崩溃 orphan：过期 running 回收为 queued，retries+1 后继续执行', async () => {
    const plan = planOf([node('n1'), node('n2', ['n1'])]);
    const run = seedActiveRun(plan);
    tasks.complete('s1', 'n1', 'n1 已完成');
    tasks.claim('s1', 'n2', 'w1');
    tasks.checkpoint('s1', 'n2', { steps: ['write_file(part.ts)'], files: ['part.ts'], updatedAt: 2 });
    store.db.prepare("UPDATE tasks SET lease_until = 1 WHERE id = 's1:n2'").run();

    const provider = new MockProvider([
      { text: 'n2 恢复完成' },
      { text: '## 汇总' },
    ]);
    const events = await collect(runPlanExecute(makeCtx(provider), [], '继续'));

    expect(events.some((e) => e.type === 'subtask_start' && e.nodeId === 'n2')).toBe(true);
    expect(tasks.get('s1', 'n2')!.retries).toBe(1);
    expect(planRuns.get(run.id)!.status).toBe('completed');
  });

  it('崩溃落在首次失败落库后/requeue 前：未达重试上限的 failed 节点恢复为 queued', async () => {
    const plan = planOf([node('n1'), node('n2', ['n1'])]);
    const run = seedActiveRun(plan);
    tasks.fail('s1', 'n1', 1, 'first attempt crashed');
    tasks.checkpoint('s1', 'n1', { steps: ['write_file(part.ts)'], files: ['part.ts'], updatedAt: 3 });

    const provider = new MockProvider([
      { text: 'n1 重试完成' },
      { text: 'n2 完成' },
      { text: '## 汇总' },
    ]);
    const events = await collect(runPlanExecute(makeCtx(provider), [], '继续'));

    expect(events.some((e) => e.type === 'subtask_start' && e.nodeId === 'n1')).toBe(true);
    expect(events.some((e) => e.type === 'subtask_start' && e.nodeId === 'n2')).toBe(true);
    expect(planRuns.get(run.id)!.status).toBe('completed');
  });

  it('崩溃发生在执行后/汇总前：无 pending 节点时直接汇总，不重复执行', async () => {
    const plan = planOf([node('n1'), node('n2')]);
    const run = seedActiveRun(plan);
    tasks.complete('s1', 'n1', 'r1');
    tasks.complete('s1', 'n2', 'r2');

    const provider = new MockProvider([{ text: '## 只汇总' }]);
    const events = await collect(runPlanExecute(makeCtx(provider), [], '继续'));

    expect(events.some((e) => e.type === 'subtask_start')).toBe(false);
    expect(provider.requests).toHaveLength(1);
    expect(planRuns.get(run.id)!.status).toBe('completed');
  });

  it('running 节点租约仍有效：不抢占可能存活的执行进程', async () => {
    const plan = planOf([node('n1')]);
    const run = seedActiveRun(plan);
    tasks.claim('s1', 'n1', 'w1'); // 默认租约在未来；模拟另一个进程仍可能存活

    const provider = new MockProvider([]);
    const events = await collect(runPlanExecute(makeCtx(provider), [], '继续'));

    const err = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    expect(err?.message).toContain('租约');
    expect(provider.requests).toHaveLength(0);
    expect(planRuns.get(run.id)!.status).toBe('active');
  });

  it('无显式参数时，短指令「继续」也会命中恢复（Web/普通会话入口）', async () => {
    const plan = planOf([node('n1')]);
    const run = seedActiveRun(plan);

    const provider = new MockProvider([
      { text: 'n1 完成' },
      { text: '## 汇总' },
    ]);
    const ctx = makeCtx(provider, { plan: undefined });
    const events = await collect(runPlanExecute(ctx, [], '继续'));

    expect(events.some((e) => e.type === 'subtask_start' && e.nodeId === 'n1')).toBe(true);
    expect(provider.requests).toHaveLength(2); // 无 planner/classifier
    expect(planRuns.get(run.id)!.status).toBe('completed');
  });

  it('新任务不命中恢复：开始新 Plan 时旧 active run 被终结', async () => {
    const oldPlan = planOf([node('old')]);
    const oldRun = seedActiveRun(oldPlan, '旧任务');
    const newPlanJson = JSON.stringify({ goal: '新目标', nodes: [{ id: 'n1', goal: '新节点' }] });
    const provider = new MockProvider([
      { text: newPlanJson },
      { text: '新节点完成' },
      { text: '## 新汇总' },
    ]);
    const ctx = makeCtx(provider, { plan: { force: 'plan' } });
    const events = await collect(runPlanExecute(ctx, [], '新的复杂任务'));

    expect(events.some((e) => e.type === 'plan_created')).toBe(true);
    expect(planRuns.get(oldRun.id)!.status).toBe('canceled');
    const active = planRuns.active('s1');
    expect(active).toBeUndefined(); // 新 run 已正常 completed，不应停留在 active
    expect(provider.requests).toHaveLength(3);
  });

  it('显式 resume 但无 active run：不重新规划，直接提示', async () => {
    const provider = new MockProvider([]);
    const events = await collect(runPlanExecute(makeCtx(provider), [], '继续'));
    expect(events.some((e) => e.type === 'plan_created')).toBe(false);
    expect(provider.requests).toHaveLength(0);
    const text = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.text).join('');
    expect(text).toContain('没有可恢复');
  });
});

describe('multi-agent 断点恢复', () => {
  it('执行后/审查前崩溃：恢复后直接 Reviewer，不重跑 worker', async () => {
    const plan = planOf([node('n1'), node('n2')]);
    const run = seedActiveRun(plan, '原始多代理任务', 'multi-agent');
    tasks.complete('s1', 'n1', 'r1');
    tasks.complete('s1', 'n2', 'r2');

    const provider = new MockProvider([
      { text: '{"pass":true,"failures":[],"feedback":"ok"}' }, // reviewer
      { text: '## 汇总' }, // summarizer；verifier 无 run_tests 时不耗 LLM
    ]);
    const ctx = makeCtx(provider, { mode: 'multi-agent' });
    const events = await collect(runMultiAgent(ctx, [], '继续'));

    expect(events.some((e) => e.type === 'subtask_start')).toBe(false);
    expect(events.some((e) => e.type === 'review_verdict')).toBe(true);
    expect(provider.requests).toHaveLength(2);
    expect(planRuns.get(run.id)!.status).toBe('completed');
  });

  it('requeueFailed 在 critical 节点重跑时复活其连带跳过的独立节点', () => {
    const plan = planOf([
      node('crit', [], { status: 'failed', error: 'bad', critical: true }),
      node('free', [], { status: 'skipped', error: 'critical node crit failed' }),
      node('child', ['free'], { status: 'skipped', error: 'critical node crit failed' }),
    ]);
    requeueFailed(plan, { pass: false, failures: [{ nodeId: 'crit', reason: '修正' }] });
    expect(plan.nodes.map((n) => n.status)).toEqual(['pending', 'pending', 'pending']);
  });

  it('requeueFailed 复活因上游失败而跳过的下游节点', () => {
    const plan = planOf([
      node('n1', [], { status: 'failed', error: 'bad' }),
      node('n2', ['n1'], { status: 'skipped', error: 'upstream n1 failed' }),
      node('n3', ['n2'], { status: 'skipped', error: 'upstream n1 failed' }),
    ]);
    const requeued = requeueFailed(plan, { pass: false, failures: [{ nodeId: 'n1', reason: '修一下' }] });
    expect(requeued.map((n) => n.id)).toEqual(['n1']);
    expect(plan.nodes.map((n) => n.status)).toEqual(['pending', 'pending', 'pending']);
  });
});

describe('续跑输入识别', () => {
  it('只识别短续跑指令，不吞掉普通新任务', () => {
    expect(isContinueIntent('继续')).toBe(true);
    expect(isContinueIntent('continue')).toBe(true);
    expect(isContinueIntent('继续实施另一个新任务')).toBe(false);
  });
});
