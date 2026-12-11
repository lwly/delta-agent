/**
 * CLI 侧运行入口的 RunGateway 请求装配（TUI 交互与 evals 共用）。
 * 语义与 serve/hub 的 chat origin 一致：本模块只组装纯数据请求，真实探测步骤由 core 注入。
 */
import { authorizeRun, type GateResult } from '@delta/core/gateway';
import type { PermissionMode } from '@delta/core/permissions';

export interface CliRunGateInput {
  sessionId?: string;
  projectId?: string;
  model?: string | null;
  permissionMode: PermissionMode;
  /** CLI 双重开启第二开关（--yolo）；是否已按入口语义归一由调用方保证 */
  yoloConfirmed: boolean;
}

export function authorizeCliRun(input: CliRunGateInput): Promise<GateResult> {
  return authorizeRun({
    origin: 'chat',
    sessionId: input.sessionId,
    projectId: input.projectId,
    model: input.model ?? null,
    permissionMode: input.permissionMode,
    yoloConfirmed: input.yoloConfirmed,
  });
}
