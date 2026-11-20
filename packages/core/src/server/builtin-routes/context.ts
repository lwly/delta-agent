import type { RouteDef } from '../routes.js';
import type { BuiltinHttpRouteContext } from './types.js';

/**
 * F-60 上下文用量面板：GET api/sessions/:id/context（docs/design-f60-context-panel.md §3.2）。
 * 响应口径 = computeContextBreakdown 的 snake_case 输出
 * （window_tokens / used_tokens / pct / updated_at / categories / window_fallback）。
 * 鉴权与 404 口径对齐 sessions 只读路由（Q3 裁决）；运行中会话照常返回当前快照（Q2 裁决）。
 */
export function appendContextBuiltinRoutes(routeTable: RouteDef[], ctx: BuiltinHttpRouteContext): void {
  const { service, hub, json, err } = ctx;
  routeTable.push({
    method: 'GET',
    pattern: 'api/sessions/:id/context',
    auth: 'token',
    permission: 'read',
    description: 'F-60 当前上下文占用（5 类拆解 + 窗口大小；运行中返回当前快照）',
    handler: async ({ res, params }) => {
      const sessionId = params.id!;
      if (!service.getSession(sessionId)) return err(res, 404, 'session not found');
      return json(res, 200, await hub.getContextBreakdown(sessionId));
    },
  });
}
