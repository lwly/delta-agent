/**
 * B3 / P1-2 —— chatStream 部分流错误的回归单测。
 *
 * 关键场景：provider 先产出部分文本（text_delta）再发 error 事件。
 * B3 修复：任何流错误都进入重试/抛错路径，绝不把 partial text 当 success 返回。
 * P1-2 修正：已向 UI 下发过 text_delta 的失败尝试不再重试——hub/Web 按 delta 即时
 * 累计，重试会让「失败尝试的 partial + 重试全文」一起落库/渲染（历史重复内容），
 * 改为显式 fatal error 终止本轮。零产出（text 为空）的错误仍走重试，行为不变。
 */
import { describe, expect, it } from 'vitest';
import type { AgentEvent, ChatMessage, ChatRequest, LLMProvider, StreamEvent } from '@delta/shared';
import { BudgetManager } from '../src/context/budget.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { runReAct, type RunContext } from '../src/engine/react.js';
import type { ToolContext } from '../src/tools/types.js';

/**
 * 流错误脚本 mock：script[i] 决定第 i 次 chat() 产出的事件序列，
 * 支持「先吐部分文本、再发 error」的 mid-stream 失败形态。
 */
class StreamScriptProvider implements LLMProvider {
  readonly id = 'mock';
  calls = 0;
  constructor(private script: Array<() => StreamEvent[]>) {}
  async *chat(_req: ChatRequest): AsyncIterable<StreamEvent> {
    const idx = this.calls;
    this.calls++;
    const produce = this.script[idx];
    const events: StreamEvent[] = produce
      ? produce()
      : [{ type: 'error', message: 'script exhausted', retriable: false }];
    for (const ev of events) {
      // 复刻真实 provider 逐事件异步产出
      await Promise.resolve();
      yield ev;
    }
  }
  estimateTokens(messages: ChatMessage[]): number {
    return messages.reduce((n, m) => n + m.content.length, 0);
  }
}

function makeCtx(provider: LLMProvider, over: Partial<RunContext> = {}): RunContext {
  const toolCtx: ToolContext = {
    projectRoot: process.cwd(),
    signal: new AbortController().signal,
    confirm: async () => ({ kind: 'allow' }),
    askUser: async () => 'ok',
    todos: [],
  };
  return {
    sessionId: 's1',
    projectId: 'p1',
    mode: 'react',
    model: 'mock-model',
    systemPrompt: 'SYS',
    maxTurns: 10,
    signal: new AbortController().signal,
    provider,
    registry: new ToolRegistry(),
    toolContext: toolCtx,
    budget: new BudgetManager({ maxTokens: 1_000_000, maxCostUsd: 1000 }),
    windowTokens: 200_000,
    ...over,
  };
}

async function collect(gen: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe('chatStream 部分流错误（B3 / P1-2）', () => {
  // P1-2：已下发过 text_delta 的失败尝试不再重试——重试会让 partial 与重试全文
  // 一起落库/渲染（hub assistantText += 与 Web streamingText += 均不回撤）。
  it('partial text + retriable 错误 → 不重试，显式 fatal error，provider 只调 1 次', async () => {
    const provider = new StreamScriptProvider([
      // 第一次：先吐部分文本，再流中断（可重试）
      () => [
        { type: 'text_delta', text: '部分' },
        { type: 'error', message: 'mid-stream reset', retriable: true },
      ],
      // 若发生重试会产出「重试全文」——按 P1-2 语义不应发生
      () => [
        { type: 'text_delta', text: '重试全文' },
        { type: 'usage', input: 10, output: 5 },
        { type: 'done' },
      ],
    ]);
    const events = await collect(runReAct(makeCtx(provider), [], 'hi'));
    // 已下发过文本：不重试，provider 只被调用 1 次
    expect(provider.calls).toBe(1);
    // 显式 fatal error（hub/Web 据此终止本轮，而不是拿 partial + 重试全文的拼接当终稿）
    const err = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    expect(err).toBeDefined();
    expect(err!.fatal).toBe(true);
    expect(err!.message).toContain('llm stream failed');
    expect(err!.message).toContain('mid-stream reset');
    // 不产生第二次成功终稿（无第二轮 turn_start，无「重试全文」）
    expect(events.some((e) => e.type === 'turn_start' && e.turn === 2)).toBe(false);
    const deltas = events
      .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    // 只下发过失败尝试的 partial 文本，无重复拼接
    expect(deltas).toBe('部分');
    expect(deltas).not.toContain('重试全文');
    // done 收尾仍在（finally 兜底）
    expect(events[events.length - 1]!.type).toBe('done');
  });

  it('partial text + 非 retriable 错误 → 显式 error 事件，绝不把 partial text 当 success', async () => {
    const provider = new StreamScriptProvider([
      () => [
        { type: 'text_delta', text: '部分文本' },
        { type: 'error', message: 'fatal policy violation', retriable: false },
      ],
    ]);
    const events = await collect(runReAct(makeCtx(provider), [], 'hi'));
    expect(provider.calls).toBe(1); // 不可重试：不重试
    const err = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    expect(err).toBeDefined();
    expect(err!.fatal).toBe(true);
    expect(err!.message).toContain('llm stream failed');
    expect(err!.message).toContain('fatal policy violation');
    // done 收尾仍在（finally 兜底），但 error 已显式上报
    expect(events[events.length - 1]!.type).toBe('done');
  });

  it('partial text + retriable 错误但重试耗尽（maxRetries=0）→ 显式抛错', async () => {
    const provider = new StreamScriptProvider([
      () => [
        { type: 'text_delta', text: '部分文本' },
        { type: 'error', message: 'always flaky', retriable: true },
      ],
    ]);
    const events = await collect(
      runReAct(makeCtx(provider, { maxRetries: 0 }), [], 'hi'),
    );
    expect(provider.calls).toBe(1);
    const err = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    expect(err).toBeDefined();
    expect(err!.fatal).toBe(true);
    expect(err!.message).toContain('llm stream failed');
  });

  it('零产出 + 错误（原有路径回归）→ 行为不变：可重试则重试', async () => {
    const provider = new StreamScriptProvider([
      () => [{ type: 'error', message: 'connection refused', retriable: true }],
      () => [
        { type: 'text_delta', text: '重试成功' },
        { type: 'usage', input: 10, output: 5 },
        { type: 'done' },
      ],
    ]);
    const events = await collect(runReAct(makeCtx(provider), [], 'hi'));
    expect(provider.calls).toBe(2);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const deltas = events
      .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(deltas).toBe('重试成功');
  });

  // QA 补测：acc.hasAny() 分支 —— 半截 tool_call 参数 + 错误同样不得当成功。
  // 修复前条件含 !acc.hasAny()，已累计部分 tool_call 时错误会被静默吞掉，
  // 半截 JSON 参数会流入 acc.finalize() 成为终稿。
  it('partial tool_call 参数 + retriable 错误 → 重试并丢弃半截调用', async () => {
    const provider = new StreamScriptProvider([
      () => [
        { type: 'tool_call_delta', index: 0, id: 't1', name: 'run_command', argsDelta: '{"comm' },
        { type: 'error', message: 'stream reset', retriable: true },
      ],
      () => [
        { type: 'text_delta', text: '重试成功' },
        { type: 'usage', input: 10, output: 5 },
        { type: 'done' },
      ],
    ]);
    const events = await collect(runReAct(makeCtx(provider), [], 'hi'));
    expect(provider.calls).toBe(2); // 触发了一次重试
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events[events.length - 1]!.type).toBe('done');
    // 终稿不含半截 tool_call（重试轮重新累计，无 tool_call_start 事件）
    const toolStart = events.find((e) => e.type === 'tool_call_start');
    expect(toolStart).toBeUndefined();
    const deltas = events
      .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(deltas).toBe('重试成功');
  });
});
