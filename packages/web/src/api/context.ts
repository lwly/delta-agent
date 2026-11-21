/**
 * F-60 上下文用量面板 —— GET /api/sessions/:id/context 封装。
 * 响应类型为 core ContextBreakdown 的手写镜像（web 不 import core 运行时，snake_case 对齐）。
 */
import { apiFetch } from './client';

export interface ContextCategoryItemView {
  /** 逐层 = layer id / 逐工具 = tool name / 逐 skill = skill id */
  id: string;
  label: string;
  tokens: number;
  /** 占窗口百分比，0..100，1 位小数 */
  pct: number;
}

export interface ContextCategoryView {
  /** 固定顺序：prompt_layers | tools_subagents | messages | connectors_mcp | skills */
  id: string;
  label: string;
  tokens: number;
  pct: number;
  /** 逐项明细；messages 类恒为空数组 */
  items: ContextCategoryItemView[];
}

export interface ContextBreakdownView {
  window_tokens: number;
  /** 5 类之和 */
  used_tokens: number;
  /** used_tokens / window_tokens * 100，1 位小数 */
  pct: number;
  updated_at: string;
  /** 恒 5 项（空类 = 0，不隐藏） */
  categories: ContextCategoryView[];
  /** true = 引擎未提供 windowTokens，回落默认 200K */
  window_fallback: boolean;
}

export interface ContextWindowSetting {
  contextWindowTokens: number;
  options: number[];
  default: number;
}

export async function fetchContextWindowSetting(): Promise<ContextWindowSetting> {
  const res = await apiFetch('/api/settings/context-window');
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as ContextWindowSetting;
}

export async function updateContextWindowSetting(contextWindowTokens: number): Promise<number> {
  const res = await apiFetch('/api/settings/context-window', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contextWindowTokens }),
  });
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error ?? `HTTP ${res.status}`);
  }
  const result = (await res.json()) as { contextWindowTokens: number };
  return result.contextWindowTokens;
}

/** 拉取当前会话上下文占用（运行中返回服务端当前快照） */
export async function fetchContextBreakdown(sessionId: string): Promise<ContextBreakdownView> {
  const res = await apiFetch(`/api/sessions/${sessionId}/context`);
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as ContextBreakdownView;
}
