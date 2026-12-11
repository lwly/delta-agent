/**
 * F-61 P0 Fleet 聚合（设计稿 design-f61 §3.1）：一次返回「谁在线 / 谁在跑 / 近窗口战绩」。
 * 纯读：agent 清单与 GET /api/external-agents、router/preflight.ts 同源（同一份 detect 结果 +
 * 同一个 checkLoginState 判据），任务计数与 token 只读 worker_tasks + usage，不写任何表。
 * 本模块不 import server/（依赖方向红线）。
 */
import { checkLoginState, type DetectedAgent, type KnownAgentDef } from '../external/detect.js';
import type { WorkerTaskStore } from './store.js';

/** 内置引擎在 fleet 中的 executor 键（worker_tasks.executor 为 NULL）。 */
export const FLEET_BUILTIN_ID = 'builtin';
export const FLEET_DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** online = 探测命中且已登录；login_required = 探测命中未登录；offline = 任务里出现过但当前探测不到。 */
export type FleetAgentState = 'online' | 'offline' | 'login_required';

export interface FleetAgent {
  id: string;
  label: string;
  tier: string | null;
  version: string | null;
  state: FleetAgentState;
  active: { queued: number; preflight: number; running: number; needs_decision: number };
  recent: { done: number; failed: number; canceled: number };
  tokens: { input: number; output: number };
  /** 仅 metered 口径金额；subscription 不造虚拟单价（F-55 §7 红线） */
  meteredCostUsd: number;
}

export interface FleetSnapshot {
  generatedAt: number;
  windowMs: number;
  agents: FleetAgent[];
}

export interface FleetDeps {
  store: Pick<WorkerTaskStore, 'executorStats'>;
  detect: () => Promise<DetectedAgent[]>;
  checkLogin?: (def: KnownAgentDef) => boolean;
  now?: number;
  windowMs?: number;
}

function emptyAgent(id: string, label: string, tier: string | null, version: string | null, state: FleetAgentState): FleetAgent {
  return {
    id,
    label,
    tier,
    version,
    state,
    active: { queued: 0, preflight: 0, running: 0, needs_decision: 0 },
    recent: { done: 0, failed: 0, canceled: 0 },
    tokens: { input: 0, output: 0 },
    meteredCostUsd: 0,
  };
}

export async function buildFleetSnapshot(deps: FleetDeps): Promise<FleetSnapshot> {
  const now = deps.now ?? Date.now();
  const windowMs = deps.windowMs ?? FLEET_DEFAULT_WINDOW_MS;
  const checkLogin = deps.checkLogin ?? checkLoginState;
  // 探测失败与 /api/external-agents 同口径：静默空态
  const detected = await deps.detect().catch(() => [] as DetectedAgent[]);

  const agents = new Map<string, FleetAgent>();
  agents.set(FLEET_BUILTIN_ID, emptyAgent(FLEET_BUILTIN_ID, '内置引擎', null, null, 'online'));
  for (const d of detected) {
    const state: FleetAgentState = checkLogin(d.def) ? 'online' : 'login_required';
    agents.set(d.def.id, emptyAgent(d.def.id, d.displayName ?? d.def.label, d.def.tier, d.version || null, state));
  }

  for (const row of deps.store.executorStats(now - windowMs)) {
    const id = row.executor ?? FLEET_BUILTIN_ID;
    let agent = agents.get(id);
    if (!agent) {
      agent = emptyAgent(id, id, null, null, 'offline');
      agents.set(id, agent);
    }
    if (row.status in agent.active) agent.active[row.status as keyof FleetAgent['active']] += row.n;
    else if (row.status in agent.recent) {
      agent.recent[row.status as keyof FleetAgent['recent']] += row.n;
      agent.tokens.input += row.input_tokens;
      agent.tokens.output += row.output_tokens;
      agent.meteredCostUsd += row.metered_cost_usd;
    }
  }

  return { generatedAt: now, windowMs, agents: [...agents.values()] };
}
