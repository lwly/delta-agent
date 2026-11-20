/**
 * F-60 computeContextBreakdown 纯函数单测（docs/design-f60-context-panel.md §7 T01 验收）：
 * - 类别映射：各层白名单聚合 / mcp__ 前缀拆分（多下划线名边界）/ skills 段 + skillItems
 * - 边界：空 messages、无 MCP、无 skill → 空类显 0（categories 恒 5 项）
 * - 百分比 1 位小数；used_tokens = 5 类之和（无重复计账，G2）
 * - window_fallback 兜底；messages tokens 字段优先（BudgetManager.contextTokens 同源）
 */
import { describe, expect, it } from 'vitest';
import {
  computeContextBreakdown,
  DEFAULT_WINDOW_TOKENS,
  CONTEXT_CATEGORY_IDS,
  type ContextBreakdownInput,
} from '../src/context/breakdown.js';

const baseInput = (over: Partial<ContextBreakdownInput> = {}): ContextBreakdownInput => ({
  windowTokens: DEFAULT_WINDOW_TOKENS,
  messages: [],
  tools: [],
  promptSections: [],
  skillItems: [],
  ...over,
});

describe('F-60 computeContextBreakdown（类别映射）', () => {
  it('prompt 各白名单层聚合为 prompt_layers，tools 段不计入（混合口径排除）', () => {
    const b = computeContextBreakdown(
      baseInput({
        promptSections: [
          { id: 'identity', tokens: 100 },
          { id: 'environment', tokens: 50 },
          { id: 'project', tokens: 30 },
          { id: 'expert', tokens: 20 },
          { id: 'memory', tokens: 10 },
          { id: 'session', tokens: 40 },
          { id: 'tools', tokens: 999 }, // 不采用：逐工具估算为准
          { id: 'skills', tokens: 60 },
        ],
      }),
    );
    const prompt = b.categories.find((c) => c.id === 'prompt_layers')!;
    expect(prompt.tokens).toBe(250); // 100+50+30+20+10+40，tools 999 不进
    expect(prompt.items.map((i) => i.id)).toEqual([
      'identity',
      'environment',
      'project',
      'expert',
      'memory',
      'session',
    ]);
    expect(prompt.items.find((i) => i.id === 'identity')!.tokens).toBe(100);
    const skills = b.categories.find((c) => c.id === 'skills')!;
    expect(skills.tokens).toBe(60);
    expect(b.used_tokens).toBe(250 + 60);
  });

  it('tools 按 mcp__ 前缀拆分：多下划线 server/tool 名不影响归类', () => {
    const b = computeContextBreakdown(
      baseInput({
        tools: [
          { name: 'read_file', schemaJson: 'a'.repeat(30) },
          { name: 'mcp__github__create_issue', schemaJson: 'b'.repeat(60) },
          { name: 'mcp__web_search__fetch_page', schemaJson: 'c'.repeat(90) }, // server 与 tool 均含下划线
        ],
      }),
    );
    const tools = b.categories.find((c) => c.id === 'tools_subagents')!;
    const mcp = b.categories.find((c) => c.id === 'connectors_mcp')!;
    expect(tools.items.map((i) => i.id)).toEqual(['read_file']);
    expect(mcp.items.map((i) => i.id)).toEqual(['mcp__github__create_issue', 'mcp__web_search__fetch_page']);
    // 逐工具估算 = estimateTextTokens(JSON.stringify(schema))（纯 ASCII 30 字符 → ceil(30/3)=10）
    expect(tools.items[0]!.tokens).toBe(10);
    expect(mcp.items.map((i) => i.tokens)).toEqual([20, 30]);
    expect(tools.tokens).toBe(10);
    expect(mcp.tokens).toBe(50);
  });

  it('skills 类 = skills 段（索引）+ skillItems（已加载内容），不重复计账', () => {
    const b = computeContextBreakdown(
      baseInput({
        promptSections: [{ id: 'skills', tokens: 40 }],
        skillItems: [
          { id: 'pdf', label: 'PDF 处理', tokens: 200 },
          { id: 'xlsx', label: '表格', tokens: 100 },
        ],
      }),
    );
    const skills = b.categories.find((c) => c.id === 'skills')!;
    expect(skills.tokens).toBe(340);
    expect(skills.items.map((i) => i.id)).toEqual(['pdf', 'xlsx']);
    expect(skills.items[0]!.tokens).toBe(200);
  });

  it('messages：tokens 字段优先，缺字段回退估算器（含 toolCalls / 图片口径）', () => {
    const b = computeContextBreakdown(
      baseInput({
        messages: [
          { role: 'user', content: 'a'.repeat(30), tokens: 7 }, // 优先字段
          {
            role: 'assistant',
            content: 'a'.repeat(30), // 回退：ceil(30/3)=10 + ROLE_OVERHEAD 4
            toolCalls: [{ argsJson: 'a'.repeat(9) }], // ceil(9/3)=3 + name/id overhead 8
          },
          {
            role: 'user',
            content: '',
            images: [{ mediaType: 'image/png', base64: 'x'.repeat(3000) }],
          },
        ],
      }),
    );
    const messages = b.categories.find((c) => c.id === 'messages')!;
    // 7 +（10+4）+（3+8）+（图片 3000*0.75=2250B → ceil(2250/750)=3，加 ROLE_OVERHEAD 4）
    expect(messages.tokens).toBe(7 + 14 + 11 + 3 + 4);
    expect(messages.items).toEqual([]); // PRD 非目标：不做逐条消息明细
  });

  it('空输入：categories 恒 5 项、顺序固定、空类显 0 且 items 为空数组', () => {
    const b = computeContextBreakdown(baseInput());
    expect(b.categories.map((c) => c.id)).toEqual([...CONTEXT_CATEGORY_IDS]);
    expect(b.categories).toHaveLength(5);
    for (const c of b.categories) {
      expect(c.tokens).toBe(0);
      expect(c.pct).toBe(0);
      expect(c.items).toEqual([]);
    }
    expect(b.used_tokens).toBe(0);
    expect(b.pct).toBe(0);
    expect(b.window_tokens).toBe(DEFAULT_WINDOW_TOKENS);
    expect(b.window_fallback).toBe(false);
    expect(b.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('F-60 computeContextBreakdown（百分比与兜底）', () => {
  it('pct = used/window*100，1 位小数；逐项 pct 同口径', () => {
    const b = computeContextBreakdown(
      baseInput({
        windowTokens: 1000,
        promptSections: [{ id: 'identity', tokens: 137 }],
      }),
    );
    expect(b.used_tokens).toBe(137);
    expect(b.pct).toBe(13.7);
    const prompt = b.categories.find((c) => c.id === 'prompt_layers')!;
    expect(prompt.pct).toBe(13.7);
    expect(prompt.items[0]!.pct).toBe(13.7);
  });

  it('windowTokens 不可得（0/负数/NaN）→ 回落 DEFAULT_WINDOW_TOKENS 并置 window_fallback', () => {
    for (const w of [0, -1, Number.NaN]) {
      const b = computeContextBreakdown(baseInput({ windowTokens: w, promptSections: [{ id: 'identity', tokens: 100 }] }));
      expect(b.window_tokens).toBe(DEFAULT_WINDOW_TOKENS);
      expect(b.window_fallback).toBe(true);
      expect(b.pct).toBe(0.1); // 100 / 200000 * 100 = 0.05 → 1 位小数 round half up = 0.1
    }
  });

  it('G2：5 类之和 = used_tokens（无重复计账）', () => {
    const b = computeContextBreakdown(
      baseInput({
        windowTokens: 50_000,
        messages: [{ role: 'user', content: '你好，帮我检查构建失败的原因'.repeat(5) }],
        tools: [
          { name: 'read_file', schemaJson: 'a'.repeat(120) },
          { name: 'mcp__fs__stat', schemaJson: 'b'.repeat(60) },
        ],
        promptSections: [
          { id: 'identity', tokens: 120 },
          { id: 'session', tokens: 45 },
          { id: 'tools', tokens: 888 }, // 排除
          { id: 'skills', tokens: 25 },
        ],
        skillItems: [{ id: 'commit', label: 'commit', tokens: 75 }],
      }),
    );
    expect(b.used_tokens).toBe(b.categories.reduce((s, c) => s + c.tokens, 0));
    expect(b.used_tokens).toBeGreaterThan(0);
    // pct 与 used_tokens 同一分子
    expect(b.pct).toBeCloseTo((b.used_tokens / 50_000) * 100, 1);
  });

  it('满窗口边界：used = window → pct = 100', () => {
    const b = computeContextBreakdown(
      baseInput({
        windowTokens: 100,
        // ceil(288/3)=96 + ROLE_OVERHEAD 4 = 100 tokens
        messages: [{ role: 'user', content: 'a'.repeat(288) }],
      }),
    );
    expect(b.pct).toBe(100);
  });
});
