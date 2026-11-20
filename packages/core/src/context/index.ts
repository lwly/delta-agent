/** `@delta/core/context` 公开入口。主桶 `@delta/core` 仍再导出这些符号。 */
export { estimateTextTokens, estimateMessagesTokens } from './tokens.js';
export {
  compact,
  partition,
  foldToolResults,
  shouldCompact,
  KEEP_TURNS,
  TOOL_RESULT_FOLD_LIMIT,
  SAFETY_RESERVE_TOKENS,
  type CompactionResult,
  type CompressorDeps,
} from './compressor.js';
// F-60 上下文用量面板：5 类统计类型 + 纯函数 + 窗口兜底常量（Web/CLI 两端唯一估算出口）
export {
  computeContextBreakdown,
  DEFAULT_WINDOW_TOKENS,
  CONTEXT_CATEGORY_IDS,
  CONTEXT_CATEGORY_LABELS,
  type ContextCategoryId,
  type ContextCategory,
  type ContextCategoryItem,
  type ContextBreakdown,
  type ContextBreakdownInput,
  type ContextBreakdownMessage,
} from './breakdown.js';
