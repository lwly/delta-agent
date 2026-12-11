import { ensureExternalAdapters } from '../../external/detect.js';
import { buildFleetSnapshot } from '../../router/fleet.js';
import type { RouteDef } from '../routes.js';
import type { BuiltinHttpRouteContext } from './types.js';

export function appendFleetBuiltinRoutes(routeTable: RouteDef[], ctx: BuiltinHttpRouteContext): void {
  const { opts, service, json } = ctx;

  routeTable.push({
    method: 'GET',
    pattern: 'api/fleet',
    auth: 'token',
    permission: 'read',
    description: 'F-61 Fleet 聚合（agent 在线态 + 活跃任务 + 近 24h 终态/用量；纯读）',
    handler: async ({ res }) =>
      json(
        res,
        200,
        await buildFleetSnapshot({
          store: service.workerTasks,
          detect: opts.externalDetect ?? ensureExternalAdapters,
        }),
      ),
  });
}
