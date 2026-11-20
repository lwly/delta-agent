/**
 * F-60 CLI 上下文面板 —— 单测（docs/design-f60-context-panel.md §7 T04 验收）：
 * - collectCliBreakdownInput：history / registry / prompt 输入映射与字段保真
 * - formatContextPanel：布局（百分比行 / 分段条 / 5 类明细 / 底部窗口标注）与边界（0%、无 MCP）
 */
import { describe, expect, it } from 'vitest';
import { computeContextBreakdown, DEFAULT_WINDOW_TOKENS, type ContextBreakdown } from '@delta/core/context';
import { ToolRegistry } from '@delta/core/tools';
import type { ChatMessage } from '@delta/shared';
import { collectCliBreakdownInput, formatContextPanel } from '../src/context-panel.js';

const TOOL_WITH_SCHEMA = {
  name: 'test_tool',
  description: '测试工具',
  schema: { type: 'object', properties: { path: { type: 'string' } } },
};

function makeRegistry(extra: Array<{ name: string; description: string; schema: object }> = []): ToolRegistry {
  const reg = new ToolRegistry();
  for (const t of extra) {
    reg.register({ ...TOOL_WITH_SCHEMA, name: t.name, description: t.description, schema: t.schema });
  }
  return reg;
}

const PROMPT_SOURCE = {
  sections: [
    { id: 'identity', tokens: 100 },
    { id: 'tools', tokens: 0 }, // tools 段不采信（逐工具估算口径）
    { id: 'skills', tokens: 40 },
    { id: 'session', tokens: 30 },
  ],
  skillItems: [{ id: 'demo-skill', label: 'demo-skill', tokens: 60 }],
};

describe('collectCliBreakdownInput', () => {
  it('history / registry / prompt 三路输入映射保真（含 tokens 字段与 MCP 前缀工具）', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'test_tool', argsJson: '{"path":"x"}' }], tokens: 55 },
    ];
    const registry = makeRegistry([
      { name: 'test_tool', description: '测试工具', schema: TOOL_WITH_SCHEMA.schema },
      { name: 'mcp__fs__read_file', description: 'MCP 读文件', schema: { type: 'object' } },
    ]);
    const input = collectCliBreakdownInput({ history, registry, prompt: PROMPT_SOURCE, windowTokens: 100_000 });
    expect(input.windowTokens).toBe(100_000);
    expect(input.messages).toHaveLength(2);
    expect(input.messages[1]).toMatchObject({ role: 'assistant', tokens: 55, toolCalls: [{ argsJson: '{"path":"x"}' }] });
    // 注册表构造期已内置全部 builtin 工具；此处断言注入的两个工具都在列
    expect(input.tools.map((t) => t.name)).toContain('test_tool');
    expect(input.tools.map((t) => t.name)).toContain('mcp__fs__read_file');
    expect(input.tools.every((t) => typeof t.schemaJson === 'string' && t.schemaJson.length > 0)).toBe(true);
    expect(input.promptSections).toEqual(PROMPT_SOURCE.sections);
    expect(input.skillItems).toEqual(PROMPT_SOURCE.skillItems);
  });

  it('windowTokens 缺省回落 DEFAULT_WINDOW_TOKENS', () => {
    const input = collectCliBreakdownInput({ history: [], registry: makeRegistry(), prompt: PROMPT_SOURCE });
    const b = computeContextBreakdown(input);
    expect(b.window_tokens).toBe(DEFAULT_WINDOW_TOKENS);
  });
});

describe('formatContextPanel', () => {
  const breakdown: ContextBreakdown = computeContextBreakdown({
    windowTokens: 200_000,
    messages: [{ role: 'user', content: '你好，帮我看看这个文件的实现思路' }],
    tools: [
      { name: 'read_file', schemaJson: '{"type":"object"}' },
      { name: 'mcp__fs__read_file', schemaJson: '{"type":"object"}' },
    ],
    promptSections: PROMPT_SOURCE.sections,
    skillItems: PROMPT_SOURCE.skillItems,
  });

  it('布局：百分比行 + 分段条 + 5 类行（固定顺序）+ 逐项明细 + 底部窗口标注', () => {
    const text = formatContextPanel(breakdown);
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^上下文占用：\d+\.\d%（已使用 \d+\.\dK \/ 200\.0K）$/);
    expect(lines[2]).toMatch(/^\[█*░*\]$/); // 分段条（无 TTY 环境无 ANSI 着色）
    const catLines = lines.filter((l) => l.includes('●'));
    expect(catLines).toHaveLength(5);
    for (const label of ['系统提示词', '工具及子智能体', '对话消息', '连接器及MCP', '技能']) {
      expect(catLines.some((l) => l.includes(label))).toBe(true);
    }
    expect(text).toContain('· read_file'); // 内置工具逐项
    expect(text).toContain('· mcp__fs__read_file'); // MCP 工具逐项
    expect(text).toContain('· demo-skill'); // 已加载 skill 逐项
    expect(lines[lines.length - 1]).toBe('200K 上下文 · 默认');
  });

  it('无 TTY / NO_COLOR 时输出不含 ANSI 转义', () => {
    const text = formatContextPanel(breakdown);
    expect(text).not.toContain('\x1b[');
  });

  it('边界：全空输入 → 0.0%，分段条为纯余量░，5 类恒在', () => {
    const empty = computeContextBreakdown({
      windowTokens: 200_000,
      messages: [],
      tools: [],
      promptSections: [],
      skillItems: [],
    });
    const text = formatContextPanel(empty);
    expect(text).toContain('上下文占用：0.0%（已使用 0.0K / 200.0K）');
    expect(text.split('\n')[2]).toBe(`[${'░'.repeat(30)}]`);
    expect(text.split('\n').filter((l) => l.includes('●'))).toHaveLength(5);
  });
});
