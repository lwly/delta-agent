// F-61 §3.5：delta 以 ACP server 形态对外暴露（JSON-RPC 2.0 over stdio，换行分隔 JSON）。
//
// 职责切分：
//   - 本文件只做协议适配：ACP 请求 → SessionHub 调用；HubEvent → session/update 通知
//   - 运行前门禁 / 配额 / 权限三档 / 沙箱全部沿用 hub（不另起校验，RunGateway 收口口径）
//   - 字段口径与 external/acp.ts（client 侧）对称：agent_message_chunk / tool_call /
//     tool_call_update / session/request_permission（allow_once / allow_always / reject_once）
//
// 权限红线（design-f61 §7 裁决 6）：hub 的 confirm_request 反向桥接为 ACP
// session/request_permission，由 ACP client（BotMaestro 等）作答；ACP 通道只接受
// plan / default 两档，yolo 的双重确认无法经协议完成，不开放。
import { isAbsolute } from 'node:path';
import type { ConfirmDecision, PermissionMode } from '@delta/shared';
import type { HubEvent, SessionHub } from '../server/hub.js';
import type { SessionService } from '../session/service.js';

export const ACP_PROTOCOL_VERSION = 1;

/** ACP 通道可用的权限档（yolo 不开放，见文件头） */
export type AcpPermissionMode = Exclude<PermissionMode, 'yolo'>;

const PERMISSION_OPTIONS = [
  { optionId: 'allow_once', name: '允许', kind: 'allow_once' },
  { optionId: 'allow_always', name: '本会话始终允许', kind: 'allow_always' },
  { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
] as const;

/** ask_user 在 ACP 下无对应交互：自动应答（对齐 headless 非交互语义），引导模型自行决策 */
const ASK_USER_AUTO_ANSWER = '（ACP 通道不支持交互式提问，请基于现有信息自行做出合理决定并说明理由）';

export interface AcpServerDeps {
  hub: Pick<SessionHub, 'subscribe' | 'send' | 'confirm' | 'answer' | 'planDecision' | 'abort' | 'setPermissionMode'>;
  service: Pick<SessionService, 'ensureProject' | 'createSession' | 'getSession'>;
  /** 写一行 JSON（stdout）；调用方负责换行分隔 */
  write: (line: string) => void;
  permissionMode?: AcpPermissionMode;
  version?: string;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** ACP prompt ContentBlock[] → 纯文本（text / resource 文本 / resource_link 以 URI 引用；其余忽略） */
function promptToText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return '';
  const parts: string[] = [];
  for (const block of prompt as Array<Record<string, unknown>>) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block?.type === 'resource_link' && typeof block.uri === 'string') parts.push(`@${block.uri}`);
    else if (block?.type === 'resource') {
      const r = block.resource as Record<string, unknown> | undefined;
      if (typeof r?.text === 'string') parts.push(`<resource uri="${String(r.uri ?? '')}">\n${r.text}\n</resource>`);
    }
  }
  return parts.join('\n\n');
}

/** delta 工具名 → ACP ToolKind（展示分类，不参与授权判定；未知/MCP 工具保守 other）。 */
function acpToolKind(tool: string): string {
  switch (tool) {
    case 'read_file':
    case 'list_dir':
    case 'task_output':
    case 'task_status':
    case 'recall_memory':
      return 'read';
    case 'glob_search':
    case 'grep_search':
      return 'search';
    case 'web_fetch':
      return 'fetch';
    case 'write_file':
    case 'edit_file':
    case 'save_memory':
      return 'edit';
    case 'run_command':
    case 'run_tests':
    case 'task':
      return 'execute';
    case 'todo_write':
      return 'think';
    default:
      return 'other';
  }
}

export class AcpServer {
  private nextId = 1;
  private readonly pending = new Map<string, (msg: RpcMessage) => void>();
  private readonly cancelled = new Set<string>();

  constructor(private readonly deps: AcpServerDeps) {}

  /** 处理 stdin 的一行；非法 JSON 静默忽略（宽容原则，与 client 侧一致） */
  async handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(trimmed) as RpcMessage;
    } catch {
      return;
    }
    // 我方发出请求（request_permission）的回包
    if (msg.method === undefined && msg.id !== undefined) {
      const resolve = this.pending.get(String(msg.id));
      this.pending.delete(String(msg.id));
      resolve?.(msg);
      return;
    }
    if (msg.method === undefined) return;
    if (msg.id === undefined) {
      this.handleNotification(msg.method, msg.params ?? {});
      return;
    }
    try {
      this.send({ jsonrpc: '2.0', id: msg.id, result: await this.handleRequest(msg.method, msg.params ?? {}) });
    } catch (e) {
      const code = e instanceof RpcError ? e.code : -32603;
      this.send({ jsonrpc: '2.0', id: msg.id, error: { code, message: (e as Error).message } });
    }
  }

  private send(msg: RpcMessage): void {
    this.deps.write(JSON.stringify(msg));
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  private request(method: string, params: Record<string, unknown>): Promise<RpcMessage> {
    const id = `delta-${this.nextId++}`;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'session/cancel' && typeof params.sessionId === 'string') {
      this.cancelled.add(params.sessionId);
      this.deps.hub.abort(params.sessionId);
    }
  }

  private async handleRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: true } },
          authMethods: [],
          agentInfo: { name: 'delta', version: this.deps.version ?? '' },
        };
      case 'authenticate':
        return {};
      case 'session/new':
        return this.newSession(params);
      case 'session/prompt':
        return this.prompt(params);
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  private newSession(params: Record<string, unknown>): Record<string, unknown> {
    if (typeof params.cwd !== 'string' || params.cwd === '' || !isAbsolute(params.cwd)) throw new RpcError(-32602, 'session/new 需要 cwd（绝对路径）');
    const project = this.deps.service.ensureProject(params.cwd);
    const session = this.deps.service.createSession(project.id, { title: 'ACP' });
    this.deps.hub.setPermissionMode(session.id, this.deps.permissionMode ?? 'default');
    return { sessionId: session.id };
  }

  private async prompt(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!this.deps.service.getSession(sessionId)) throw new RpcError(-32602, `unknown sessionId: ${sessionId}`);
    const text = promptToText(params.prompt);
    if (!text) throw new RpcError(-32602, 'prompt 为空（仅支持 text / resource / resource_link 内容块）');

    this.cancelled.delete(sessionId);
    let runError: string | undefined;
    const unsubscribe = this.deps.hub.subscribe(sessionId, (ev) => {
      if (ev.type === 'run_error') runError = ev.message;
      else this.forward(sessionId, ev);
    });
    try {
      await this.deps.hub.send(sessionId, text);
    } finally {
      unsubscribe();
    }
    if (this.cancelled.delete(sessionId)) return { stopReason: 'cancelled' };
    if (runError !== undefined) throw new RpcError(-32603, runError);
    return { stopReason: 'end_turn' };
  }

  /** HubEvent → ACP session/update（未映射事件忽略：ACP 无对应语义） */
  private forward(sessionId: string, ev: HubEvent): void {
    const update = (u: Record<string, unknown>) => this.notify('session/update', { sessionId, update: u });
    switch (ev.type) {
      case 'text_delta':
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ev.text } });
        break;
      case 'thinking_delta':
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ev.text } });
        break;
      case 'tool_call_start':
        update({ sessionUpdate: 'tool_call', toolCallId: ev.call.id, title: ev.call.name, name: ev.call.name, kind: acpToolKind(ev.call.name), status: 'pending', rawInput: ev.call.args ?? ev.call.argsJson });
        break;
      case 'tool_result':
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: ev.call.id,
          status: ev.result.ok ? 'completed' : 'failed',
          content: [{ type: 'content', content: { type: 'text', text: ev.result.ok ? ev.result.content : ev.result.error ?? ev.result.content } }],
        });
        break;
      case 'confirm_request':
        void this.bridgePermission(sessionId, ev.request.id, ev.request.tool, ev.request.args, ev.request.reason);
        break;
      case 'ask_user':
        this.deps.hub.answer(ev.requestId, ASK_USER_AUTO_ANSWER);
        break;
      case 'plan_approval_request':
        // 计划审批对齐 headless：自动批准（执行期每个写操作仍逐次走权限确认）
        this.deps.hub.planDecision(ev.request.id, { kind: 'approve' });
        break;
      default:
        break;
    }
  }

  /** hub 确认卡 → ACP session/request_permission；client 取消/异常回包一律按拒绝处理 */
  private async bridgePermission(sessionId: string, requestId: string, tool: string, args: Record<string, unknown>, reason?: string): Promise<void> {
    const reply = await this.request('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: requestId, title: reason || tool, name: tool, kind: acpToolKind(tool), rawInput: args },
      options: PERMISSION_OPTIONS,
    });
    const outcome = (reply.result?.outcome ?? {}) as Record<string, unknown>;
    const optionId = outcome.outcome === 'selected' ? outcome.optionId : undefined;
    const decision: ConfirmDecision =
      optionId === 'allow_once'
        ? { kind: 'allow' }
        : optionId === 'allow_always'
          ? { kind: 'allow_session', tool }
          : { kind: 'reject', reason: 'ACP client 拒绝或取消' };
    this.deps.hub.confirm(requestId, decision);
  }
}
