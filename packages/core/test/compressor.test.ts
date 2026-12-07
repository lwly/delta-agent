import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@delta/shared';
import {
  partition,
  foldToolResults,
  shouldCompact,
  compact,
  mergeSummaryIntoKeepZone,
  TOOL_RESULT_FOLD_LIMIT,
  type CompressorDeps,
} from '../src/context/compressor.js';

function turn(i: number, toolResultLen = 10): ChatMessage[] {
  return [
    { role: 'user', content: `question ${i}`, tokens: 10 },
    { role: 'assistant', content: `answer ${i}`, tokens: 10 },
    ...(toolResultLen > 0
      ? [{ role: 'tool' as const, content: 'x'.repeat(toolResultLen), toolCallId: `c${i}`, tokens: toolResultLen }]
      : []),
  ];
}

const deps: CompressorDeps = {
  windowTokens: 1000,
  summarize: async (prev, transcript) => `SUMMARY(${prev.length}):${transcript.length}`,
};

describe('partition', () => {
  it('keeps the last 6 turns verbatim', () => {
    const messages = Array.from({ length: 10 }, (_, i) => turn(i)).flat();
    const { compactZone, keepZone } = partition(messages);
    // 10 turns of 3 messages = 30; keep last 6 turns = 18 messages
    expect(keepZone).toHaveLength(18);
    expect(compactZone).toHaveLength(12);
    expect(keepZone[0]!.content).toBe('question 4');
  });

  it('never splits a turn at message boundary', () => {
    const messages = Array.from({ length: 8 }, (_, i) => turn(i)).flat();
    const { keepZone } = partition(messages);
    expect(keepZone[0]!.role).toBe('user');
  });

  it('keeps everything when fewer than 6 turns', () => {
    const messages = Array.from({ length: 3 }, (_, i) => turn(i)).flat();
    const { compactZone } = partition(messages);
    expect(compactZone).toHaveLength(0);
  });
});

describe('foldToolResults', () => {
  it('folds oversized tool results', () => {
    const big = 'y'.repeat(TOOL_RESULT_FOLD_LIMIT + 1000);
    const messages: ChatMessage[] = [{ role: 'tool', content: big, toolCallId: 'c1' }];
    const folded = foldToolResults(messages);
    expect(folded[0]!.content.length).toBeLessThan(3000);
    expect(folded[0]!.content).toContain('已折叠');
  });

  it('leaves small tool results untouched', () => {
    const messages: ChatMessage[] = [{ role: 'tool', content: 'short', toolCallId: 'c1' }];
    expect(foldToolResults(messages)[0]!.content).toBe('short');
  });
});

describe('shouldCompact', () => {
  // latin: 3 chars ≈ 1 token → 5000 chars ≈ 1667 tokens
  const deps4k: CompressorDeps = { ...deps, windowTokens: 4000 }; // threshold 4000*0.65-1024 = 1576（E-2：65% 触发）
  it('triggers at 65% of window minus reserve', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'a'.repeat(5000), tokens: 1667 }];
    expect(shouldCompact(messages, deps4k)).toBe(true);
  });
  it('does not trigger below 65% of window', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'a'.repeat(3000), tokens: 1000 }];
    expect(shouldCompact(messages, deps4k)).toBe(false);
  });
  it('does not trigger for small contexts', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'hello', tokens: 10 }];
    expect(shouldCompact(messages, deps4k)).toBe(false);
  });
});

describe('compact', () => {
  it('produces summary + keep zone and reduces tokens', async () => {
    const messages = Array.from({ length: 12 }, (_, i) => turn(i, TOOL_RESULT_FOLD_LIMIT + 500)).flat();
    const result = await compact(messages, '', deps);
    // B4：摘要并入 keepZone 首条 user 消息，不再新增独立摘要消息
    expect(result.messages[0]!.content).toContain('<context_summary>');
    expect(result.messages[0]!.content).toContain('question 6');
    // 12 turns -> compact 6, keep 6（摘要并入首条，总数即 keepZone 长度）
    expect(result.messages).toHaveLength(18);
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
  });

  it('compact 后消息序列无相邻同角色（B4：Anthropic roles must alternate）', async () => {
    const messages = Array.from({ length: 12 }, (_, i) => turn(i)).flat();
    const result = await compact(messages, '', deps);
    for (let i = 1; i < result.messages.length; i++) {
      expect(result.messages[i]!.role).not.toBe(result.messages[i - 1]!.role);
    }
  });

  it('is a no-op when nothing to compact', async () => {
    const messages = turn(1);
    const result = await compact(messages, 'old', deps);
    expect(result.messages).toBe(messages);
    expect(result.summary).toBe('old');
  });
});

describe('mergeSummaryIntoKeepZone (B4)', () => {
  const summary = '这是一段滚动摘要';

  it('keepZone 首条为 user：摘要并入该条 content，消息数不变', () => {
    const keepZone: ChatMessage[] = [
      { role: 'user', content: 'question 6', tokens: 20 },
      { role: 'assistant', content: 'answer 6', tokens: 10 },
    ];
    const out = mergeSummaryIntoKeepZone(summary, keepZone);
    expect(out).toHaveLength(2);
    expect(out[0]!.role).toBe('user');
    expect(out[0]!.content).toContain('<context_summary>');
    expect(out[0]!.content).toContain('question 6');
    // 摘要段在前，原内容紧随其后
    expect(out[0]!.content.indexOf('<context_summary>')).toBeLessThan(out[0]!.content.indexOf('question 6'));
    // tokens 叠加摘要段估算
    expect(out[0]!.tokens).toBeGreaterThan(20);
    expect(out[1]).toBe(keepZone[1]);
  });

  it('keepZone 首条非 user：摘要仍为独立 user 消息（现状分支）', () => {
    const keepZone: ChatMessage[] = [
      { role: 'assistant', content: 'answer 6', tokens: 10 },
      { role: 'user', content: 'question 7', tokens: 10 },
    ];
    const out = mergeSummaryIntoKeepZone(summary, keepZone);
    expect(out).toHaveLength(3);
    expect(out[0]!.role).toBe('user');
    expect(out[0]!.content).toContain('<context_summary>');
    expect(out[1]!.role).toBe('assistant');
    // 无相邻同角色
    for (let i = 1; i < out.length; i++) {
      expect(out[i]!.role).not.toBe(out[i - 1]!.role);
    }
  });

  it('空 keepZone：仅返回摘要消息', () => {
    const out = mergeSummaryIntoKeepZone(summary, []);
    expect(out).toHaveLength(1);
    expect(out[0]!.role).toBe('user');
  });
});
