/**
 * 模式提示词（prompt-design §5）
 * 模式段始终位于 Prompt 末尾：切换模式只替换最后一小段，静态缓存前缀完全不动。
 */

export type EngineMode = 'chat';

export function modeSegment(_mode: EngineMode): string {
  return '';
}
