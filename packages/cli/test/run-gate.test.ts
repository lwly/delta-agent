import { describe, expect, it } from 'vitest';
import { authorizeCliRun } from '../src/run-gate.js';

describe('authorizeCliRun（CLI 入口 RunGateway 装配）', () => {
  it('default 档放行并产出默认 RunPolicy', async () => {
    const gate = await authorizeCliRun({
      sessionId: 's1',
      projectId: 'p1',
      model: 'fake-model',
      permissionMode: 'default',
      yoloConfirmed: false,
    });

    expect(gate.ok).toBe(true);
    expect(gate.policy).toEqual({
      permissionMode: 'default',
      spawnPermissionArgs: [],
      readOnly: false,
    });
  });

  it('plan 档放行且标记只读', async () => {
    const gate = await authorizeCliRun({
      permissionMode: 'plan',
      yoloConfirmed: false,
    });

    expect(gate.ok).toBe(true);
    expect(gate.policy?.permissionMode).toBe('plan');
    expect(gate.policy?.readOnly).toBe(true);
    expect(gate.policy?.spawnPermissionArgs).toEqual(['--permission', 'plan']);
  });

  it('yolo 未经第二开关确认时拒绝；确认后产出双 flag', async () => {
    const denied = await authorizeCliRun({
      permissionMode: 'yolo',
      yoloConfirmed: false,
    });
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe('permission_denied');
    expect(denied.policy).toBeUndefined();

    const allowed = await authorizeCliRun({
      permissionMode: 'yolo',
      yoloConfirmed: true,
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.policy?.spawnPermissionArgs).toEqual(['--permission', 'yolo', '--yolo']);
  });
});
