/**
 * SSE 客户端：订阅 /api/sessions/:id/events，回传 HubEvent 流。
 * 原生 EventSource 断线自动重连；组件卸载时 close()。
 */
import type { HubEvent, LogEntryView } from './client';

export function subscribeSession(sessionId: string, onEvent: (ev: HubEvent) => void): () => void {
  // P3 审计整改：鉴权改走 HttpOnly cookie（serve 在 index.html / 首个 API 响应下发），
  // token 不再出现在 URL（EventSource 无法自定义请求头，此前只能挂 query 进历史/日志）
  const es = new EventSource(`/api/sessions/${sessionId}/events`);
  es.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(msg.data) as HubEvent);
    } catch {
      // 忽略坏帧
    }
  };
  return () => es.close();
}

/** F-41 运行日志实时流（/api/logs/stream；连入即补发尾部，此后逐条推送；断线自动重连）。
 *  T6：opts.projectId 传入时按项目作用域过滤（切项目/切作用域由调用方重连换口径）。 */
export function subscribeLogs(onEntry: (e: LogEntryView) => void, opts?: { projectId?: string }): () => void {
  const params = new URLSearchParams();
  if (opts?.projectId) params.set('project_id', opts.projectId);
  const qs = params.toString();
  const es = new EventSource(`/api/logs/stream${qs ? `?${qs}` : ''}`);
  es.onmessage = (msg) => {
    try {
      onEntry(JSON.parse(msg.data) as LogEntryView);
    } catch {
      // 忽略坏帧
    }
  };
  return () => es.close();
}
