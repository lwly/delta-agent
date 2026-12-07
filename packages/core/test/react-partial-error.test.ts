/**
 * B3 —— chatStream 部分流错误被当成功的回归单测。
 *
 * 关键场景：provider 先产出部分文本（text_delta）再发 error 事件。
 * 修复前：`streamError && !text && !acc.hasAny()` 只覆盖「零产出」的错误，
 * 已有 partial text 时错误被忽略、截断文本被静默当终稿。
 * 修复后：任何流错误都进入重试/抛错路径，绝不把 partial text 当 success 返回。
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

describe('chatStream 部分流错误（B3）', () => {
  it('partial text + retriable 错误 → 重试并返回重试后的完整文本，不静默截断', async () => {
    const provider = new StreamScriptProvider([
      // 第一次：先吐部分文本，再流中断（可重试）
      () => [
        { type: 'text_delta', text: '部分' },
        { type: 'error', message: 'mid-stream reset', retriable: true },
      ],
      // 重试：完整答案
      () => [
        { type: 'text_delta', text: '完整' },
        { type: 'text_delta', text: '答案' },
        { type: 'usage', input: 10, output: 5 },
        { type: 'done' },
      ],
    ]);
    const events = await collect(runReAct(makeCtx(provider), [], 'hi'));
    // 触发了一次重试
    expect(provider.calls).toBe(2);
    // 不产生 error 事件（成功重试），正常 done 收尾
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events[events.length - 1]!.type).toBe('done');
    // 终稿 = 重试轮的完整文本，不含截断的旧 partial text 拼接成「最终结论」
    const deltas = events
      .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(deltas).toBe('部分完整答案');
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
