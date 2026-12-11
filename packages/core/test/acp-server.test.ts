/**
 * F-61 §3.5 ACP server 协议适配（design-f61 §7 裁决 6）：fake hub，零 LLM、零子进程。
 */
import { describe, expect, it } from 'vitest';
import type { ConfirmDecision, PlanDecision } from '@delta/shared';
import { AcpServer, type AcpServerDeps } from '../src/acp-server/index.js';
import type { HubEvent } from '../src/server/hub.js';

type Msg = Record<string, any>;

/** fake hub：send 时按脚本发事件；confirm_request 会等 client 作答后才继续 */
function setup(script: (emit: (ev: HubEvent) => void, hub: FakeHub) => Promise<void> = async () => {}) {
  const out: Msg[] = [];
  const hub = new FakeHub(script);
  const deps: AcpServerDeps = {
    hub,
    service: {
      ensureProject: (root: string) => ({ id: `p:${root}`, name: root, created: true }),
      createSession: () => ({ id: 's1' }) as any,
      getSession: (id: string) => (id === 's1' ? ({ id } as any) : undefined),
    },
    write: (line) => out.push(JSON.parse(line)),
    version: '9.9.9',
  };
  const server = new AcpServer(deps);
  const rpc = (id: number, method: string, params: Msg = {}) => server.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  return { out, hub, server, rpc, response: (id: number | string) => out.find((m) => m.id === id && !m.method) };
}

class FakeHub {
  subs = new Set<(ev: HubEvent) => void>();
  confirms: Array<[string, ConfirmDecision]> = [];
  answers: Array<[string, string]> = [];
  plans: Array<[string, PlanDecision]> = [];
  modes: string[] = [];
  aborted: string[] = [];
  confirmWaiter: (() => void) | null = null;
  constructor(private readonly script: (emit: (ev: HubEvent) => void, hub: FakeHub) => Promise<void>) {}
  subscribe(_id: string, fn: (ev: HubEvent) => void) {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }
  async send() {
    await this.script((ev) => this.subs.forEach((f) => f(ev)), this);
  }
  confirm(id: string, d: ConfirmDecision) {
    this.confirms.push([id, d]);
    this.confirmWaiter?.();
    return true;
  }
  answer(id: string, a: string) {
    this.answers.push([id, a]);
    return true;
  }
  planDecision(id: string, d: PlanDecision) {
    this.plans.push([id, d]);
    return true;
  }
  abort(id: string) {
    this.aborted.push(id);
    return true;
  }
  setPermissionMode(_id: string, mode: string) {
    this.modes.push(mode);
  }
  waitConfirm() {
    return new Promise<void>((r) => (this.confirmWaiter = r));
  }
}

const prompt = (text: string) => ({ sessionId: 's1', prompt: [{ type: 'text', text }] });

describe('AcpServer', () => {
  it('initialize 声明协议版本与 agentInfo，无需认证', async () => {
    const t = setup();
    await t.rpc(1, 'initialize', { protocolVersion: 1 });
    expect(t.response(1)?.result).toMatchObject({ protocolVersion: 1, authMethods: [], agentInfo: { name: 'delta', version: '9.9.9' } });
  });

  it('session/new 按 cwd 建项目会话，权限缺省 default；缺 cwd 报 -32602', async () => {
    const t = setup();
    await t.rpc(1, 'session/new', { cwd: '/repo', mcpServers: [] });
    await t.rpc(2, 'session/new', {});
    await t.rpc(3, 'session/new', { cwd: 'relative/path' });
    expect({ r1: t.response(1)?.result, modes: t.hub.modes, e2: t.response(2)?.error?.code, e3: t.response(3)?.error?.code }).toEqual({ r1: { sessionId: 's1' }, modes: ['default'], e2: -32602, e3: -32602 });
  });

  it('prompt：文本/工具事件映射为 session/update，回包 end_turn', async () => {
    const t = setup(async (emit) => {
      emit({ type: 'text_delta', text: 'hi' });
      emit({ type: 'tool_call_start', call: { id: 'c1', name: 'read_file', argsJson: '{}', args: { path: 'a' } } });
      emit({ type: 'tool_result', call: { id: 'c1', name: 'read_file', argsJson: '{}' }, result: { callId: 'c1', name: 'read_file', ok: true, content: 'X' }, ms: 1 });
    });
    await t.rpc(3, 'session/prompt', prompt('go'));
    const updates = t.out.filter((m) => m.method === 'session/update').map((m) => m.params.update.sessionUpdate);
    expect({ updates, result: t.response(3)?.result }).toEqual({
      updates: ['agent_message_chunk', 'tool_call', 'tool_call_update'],
      result: { stopReason: 'end_turn' },
    });
    const created = t.out.find((m) => m.params?.update?.sessionUpdate === 'tool_call')?.params.update;
    expect({ name: created?.name, kind: created?.kind, status: created?.status }).toEqual({ name: 'read_file', kind: 'read', status: 'pending' });
  });

  it('confirm_request 反向桥接 request_permission：allow_always → allow_session', async () => {
    const t = setup(async (emit, hub) => {
      const done = hub.waitConfirm();
      emit({ type: 'confirm_request', request: { id: 'cf1', tool: 'write_file', args: {}, reason: 'w' } });
      await done;
    });
    const running = t.rpc(4, 'session/prompt', prompt('write'));
    await new Promise((r) => setImmediate(r));
    const req = t.out.find((m) => m.method === 'session/request_permission')!;
    expect(req.params.toolCall).toMatchObject({ toolCallId: 'cf1', title: 'w', name: 'write_file', kind: 'edit' });
    await t.server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } }));
    await running;
    expect(t.hub.confirms).toEqual([['cf1', { kind: 'allow_session', tool: 'write_file' }]]);
  });

  it('request_permission 被 client 取消 → 按拒绝处理（权限不可绕过）', async () => {
    const t = setup(async (emit, hub) => {
      const done = hub.waitConfirm();
      emit({ type: 'confirm_request', request: { id: 'cf2', tool: 'run_command', args: {}, reason: 'x' } });
      await done;
    });
    const running = t.rpc(5, 'session/prompt', prompt('rm'));
    await new Promise((r) => setImmediate(r));
    const req = t.out.find((m) => m.method === 'session/request_permission')!;
    await t.server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { outcome: { outcome: 'cancelled' } } }));
    await running;
    expect(t.hub.confirms[0]?.[1].kind).toBe('reject');
  });

  it('run_error（门禁拒绝等）→ JSON-RPC error 回包', async () => {
    const t = setup(async (emit) => emit({ type: 'run_error', message: '会话预算已耗尽' }));
    await t.rpc(6, 'session/prompt', prompt('x'));
    expect(t.response(6)?.error).toEqual({ code: -32603, message: '会话预算已耗尽' });
  });

  it('session/cancel → hub.abort，prompt 回包 stopReason=cancelled', async () => {
    let release!: () => void;
    const t = setup(() => new Promise<void>((r) => (release = r)));
    const running = t.rpc(7, 'session/prompt', prompt('long'));
    await t.server.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } }));
    release();
    await running;
    expect({ aborted: t.hub.aborted, result: t.response(7)?.result }).toEqual({ aborted: ['s1'], result: { stopReason: 'cancelled' } });
  });

  it('ask_user 自动应答、plan 审批自动批准（对齐 headless 非交互语义）', async () => {
    const t = setup(async (emit) => {
      emit({ type: 'ask_user', requestId: 'q1', question: '?' });
      emit({ type: 'plan_approval_request', request: { id: 'pl1', plan: {} as any } });
    });
    await t.rpc(8, 'session/prompt', prompt('plan'));
    expect({ answered: t.hub.answers.map(([id]) => id), plans: t.hub.plans }).toEqual({ answered: ['q1'], plans: [['pl1', { kind: 'approve' }]] });
  });

  it('未知方法 -32601；未知 sessionId / 空 prompt -32602；非法 JSON 忽略', async () => {
    const t = setup();
    await t.rpc(9, 'fs/read_text_file');
    await t.rpc(10, 'session/prompt', { sessionId: 'nope', prompt: [{ type: 'text', text: 'x' }] });
    await t.rpc(11, 'session/prompt', { sessionId: 's1', prompt: [{ type: 'image' }] });
    await t.server.handleLine('{not json');
    expect([9, 10, 11].map((id) => t.response(id)?.error?.code)).toEqual([-32601, -32602, -32602]);
  });
});
