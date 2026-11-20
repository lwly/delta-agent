/**
 * F-60 上下文用量面板 —— 5 类统计纯函数（docs/design-f60-context-panel.md §3.1）
 *
 * 口径（PRD 已确认，不可推翻）：
 * - 「当前上下文占用」= 当前会话下一轮将发送给模型的全部内容占上下文窗口的百分比；
 * - 分子 = prompt 全部分层（assemble sections）+ 工具 schema（含 MCP，逐工具估算）+
 *   skills（索引 + 已加载内容）+ 当前 messages；分母 = windowTokens（与 compaction 同源）。
 * - 本模块是唯一估算出口的编排层：token 估算一律走 context/tokens.ts
 *   （estimateTextTokens / estimateMessagesTokens），禁止新造估算器。
 *
 * 纯函数无状态、无 IO：hub（Web 链路）与 CLI（进程内直调）各自收集输入后调用，
 * 从机制上保证两端数字一致（design §1.1-4）。
 */
import { estimateMessagesTokens, estimateTextTokens } from './tokens.js';

/** 上下文窗口兜底常量（与 compaction / host 默认 200K 同源；hub/CLI 引用，不再散写魔法数） */
export const DEFAULT_WINDOW_TOKENS = 200_000;

/** 5 类固定枚举与展示顺序（进度条与列表顺序一致；Web/CLI 共用此顺序） */
export const CONTEXT_CATEGORY_IDS = [
  'prompt_layers', // 系统提示词
  'tools_subagents', // 工具及子智能体（非 mcp__ 前缀，含内置 task）
  'messages', // 对话消息
  'connectors_mcp', // 连接器及MCP（mcp__ 前缀）
  'skills', // 技能（索引 + 已加载内容）
] as const;
export type ContextCategoryId = (typeof CONTEXT_CATEGORY_IDS)[number];

/** 中文展示名由 core 固定输出，Web/CLI 不再各自维护文案（共享知识 2） */
export const CONTEXT_CATEGORY_LABELS: Record<ContextCategoryId, string> = {
  prompt_layers: '系统提示词',
  tools_subagents: '工具及子智能体',
  messages: '对话消息',
  connectors_mcp: '连接器及MCP',
  skills: '技能',
};

/**
 * assemble sections 中归入「系统提示词」的层 id 白名单。
 * tools 段不采用（内置/MCP 混合口径，改逐工具估算）；skills 段单列进「技能」类。
 */
const PROMPT_LAYER_IDS: ReadonlySet<string> = new Set([
  'identity',
  'environment',
  'project',
  'expert',
  'memory',
  'session',
]);

/** MCP 工具命名前缀（packages/core/src/mcp/client.ts toAgentTool：`mcp__<server>__<tool>`） */
const MCP_TOOL_PREFIX = 'mcp__';

/** 分类逐项明细（P1-1）：逐层 / 逐工具 / 逐 skill */
export interface ContextCategoryItem {
  /** 逐层 = layer id / 逐工具 = tool name / 逐 skill = skill id */
  id: string;
  label: string;
  tokens: number;
  /** 占窗口百分比，0..100，保留 1 位小数 */
  pct: number;
}

export interface ContextCategory {
  id: ContextCategoryId;
  /** 中文展示名（core 固定输出） */
  label: string;
  tokens: number;
  pct: number;
  /** 逐项明细；messages 类为空数组（PRD 非目标：不做逐条消息） */
  items: ContextCategoryItem[];
}

/** REST 响应体（snake_case，对齐 builtin-routes 口径） */
export interface ContextBreakdown {
  window_tokens: number;
  /** 5 类之和（无重复计账，单测断言） */
  used_tokens: number;
  /** used_tokens / window_tokens * 100，1 位小数 */
  pct: number;
  /** ISO 8601 UTC */
  updated_at: string;
  /** 恒为 5 项（空类 = 0，不隐藏，P1-3） */
  categories: ContextCategory[];
  /** true 表示引擎未提供 windowTokens、回落 DEFAULT_WINDOW_TOKENS（P1-3 兜底标注） */
  window_fallback: boolean;
}

/** 消息快照元素（role/content 为 ChatMessage 结构子集；tokens 缺省时回退估算器） */
export interface ContextBreakdownMessage {
  role: string;
  content: string;
  /** 服务端已带估算时优先采用（与 BudgetManager.contextTokens 同源） */
  tokens?: number;
  /** assistant 消息的工具调用参数（口径 = 下一轮发送的全部内容，估算器按 argsJson 计价） */
  toolCalls?: Array<{ argsJson: string }>;
  /** 图片附件按 estimateMessagesTokens 的图片口径计价（Q2 裁决：含最近输入与附件） */
  images?: Array<{ mediaType: string; base64: string }>;
}

export interface ContextBreakdownInput {
  /** ≤0 / 非有限值 = 引擎未提供 → 回落 DEFAULT_WINDOW_TOKENS 并置 window_fallback */
  windowTokens: number;
  /** 下一轮发送的 messages 快照（含最近 user 输入与附件，Q2 裁决） */
  messages: ContextBreakdownMessage[];
  /** run 同源 registry 视图（L4 白名单口径）；schemaJson = JSON.stringify(schema) */
  tools: Array<{ name: string; schemaJson: string }>;
  /** split-assembler 逐段统计（同 buildDebugReport 输入口径；含 skills/tools 段） */
  promptSections: Array<{ id: string; tokens: number }>;
  /** 已加载 skill 内容（SkillsLayer 同源）；索引 token 由 skills 段并入 skills 类 */
  skillItems: Array<{ id: string; label: string; tokens: number }>;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** 占窗口百分比（window 由调用方保证 > 0） */
function pctOf(tokens: number, windowTokens: number): number {
  return round1((tokens / windowTokens) * 100);
}

/** 单条消息 token：tokens 字段优先（BudgetManager.contextTokens 同源），缺字段回退估算器 */
function messageTokens(m: ContextBreakdownMessage): number {
  if (typeof m.tokens === 'number' && Number.isFinite(m.tokens) && m.tokens > 0) return m.tokens;
  return estimateMessagesTokens([
    {
      role: m.role,
      content: m.content,
      toolCalls: m.toolCalls,
      images: m.images,
    },
  ]);
}

/**
 * 计算 5 类上下文占用。恒返回 5 项分类（固定顺序），空类 tokens=0 / items=[]。
 * used_tokens = 5 类之和（各分类独立统计、互不重叠：tools 段 token 不进 prompt_layers，
 * skills 段 token 与 skillItems 不重复计账——收集方传入的 assemble ctx 不含已加载 skill 内容）。
 */
export function computeContextBreakdown(input: ContextBreakdownInput): ContextBreakdown {
  // 窗口兜底（P1-3）：不可得时回落默认值并标注
  const windowProvided = Number.isFinite(input.windowTokens) && input.windowTokens > 0;
  const windowTokens = windowProvided ? input.windowTokens : DEFAULT_WINDOW_TOKENS;

  // ① 系统提示词：白名单层逐段聚合（items = 逐层明细）
  const promptLayerSections = input.promptSections.filter((s) => PROMPT_LAYER_IDS.has(s.id));
  const promptTokens = promptLayerSections.reduce((sum, s) => sum + s.tokens, 0);

  // ②/④ 工具拆分：逐工具 estimateTextTokens(JSON.stringify(schema))，按 mcp__ 前缀归类。
  // 前缀判定只用 startsWith（server/tool 名都可能含下划线，`mcp__` 双下划线本身是唯一边界）；
  // 逐项明细按工具粒度输出（id = 完整工具名），无歧义且可直接定位。
  const builtinItems: ContextCategoryItem[] = [];
  const mcpItems: ContextCategoryItem[] = [];
  for (const t of input.tools) {
    const tokens = estimateTextTokens(t.schemaJson);
    const item: ContextCategoryItem = {
      id: t.name,
      label: t.name,
      tokens,
      pct: pctOf(tokens, windowTokens),
    };
    (t.name.startsWith(MCP_TOOL_PREFIX) ? mcpItems : builtinItems).push(item);
  }
  const builtinTokens = builtinItems.reduce((sum, i) => sum + i.tokens, 0);
  const mcpTokens = mcpItems.reduce((sum, i) => sum + i.tokens, 0);

  // ③ 对话消息：逐条估算（不做逐条明细，PRD 非目标 4）
  const messagesTokens = input.messages.reduce((sum, m) => sum + messageTokens(m), 0);

  // ⑤ 技能：skills 段（索引）+ 已加载内容 skillItems（收集方保证 assemble ctx 不含已加载内容）
  const skillsSection = input.promptSections.find((s) => s.id === 'skills');
  const skillItemTokens = input.skillItems.reduce((sum, i) => sum + i.tokens, 0);
  const skillsTokens = (skillsSection?.tokens ?? 0) + skillItemTokens;

  const byId: Record<ContextCategoryId, { tokens: number; items: ContextCategoryItem[] }> = {
    prompt_layers: {
      tokens: promptTokens,
      items: promptLayerSections.map((s) => ({
        id: s.id,
        label: s.id,
        tokens: s.tokens,
        pct: pctOf(s.tokens, windowTokens),
      })),
    },
    tools_subagents: { tokens: builtinTokens, items: builtinItems },
    messages: { tokens: messagesTokens, items: [] },
    connectors_mcp: { tokens: mcpTokens, items: mcpItems },
    skills: {
      tokens: skillsTokens,
      items: input.skillItems.map((i) => ({
        id: i.id,
        label: i.label,
        tokens: i.tokens,
        pct: pctOf(i.tokens, windowTokens),
      })),
    },
  };

  const categories: ContextCategory[] = CONTEXT_CATEGORY_IDS.map((id) => ({
    id,
    label: CONTEXT_CATEGORY_LABELS[id],
    tokens: byId[id].tokens,
    pct: pctOf(byId[id].tokens, windowTokens),
    items: byId[id].items,
  }));

  const usedTokens = categories.reduce((sum, c) => sum + c.tokens, 0);

  return {
    window_tokens: windowTokens,
    used_tokens: usedTokens,
    pct: pctOf(usedTokens, windowTokens),
    updated_at: new Date().toISOString(),
    categories,
    window_fallback: !windowProvided,
  };
}
