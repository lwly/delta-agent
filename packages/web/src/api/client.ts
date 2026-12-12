/**
 * API client：`delta serve` REST 端点封装（technical-design §8.2）。
 * 同源部署（serve 内嵌托管）+ dev 代理，均走相对路径。
 * 桌面宿主鉴权：token 由 api/auth.ts 承载（fetch 头 + 下载链接 query）。
 */
import { authHeaders, authQuery } from './auth';
import type {
  BackgroundTaskStatus, BackgroundTaskView, BranchInfo, BranchSwitchResult,
  BrowseEntry, BrowseScope, BrowseTreeResponse, BudgetSetting,
  ChangeFile, ChangeStatus, ChangesResponse, ConfirmRequest,
  CronJobInput, CronJobPatch, CronJobView, CronListResponse,
  CronRunRecordView, DiffResponse, DiffRow, DiffRowType,
  DispatchRequest, ExpertDetail, ExpertListItem, ExpertMemberView,
  ExpertType, ExternalAgentInfo, ExternalAgentTemplate, FailureKind,
  FilePreviewResponse, HubEntryView, HubEvent, HubInstallInput,
  HubListResponse, HubSourceConfig, HubSourceStatus, InboxItem,
  InboxKind, InboxSeverity, LocalizedText, LogEntryView,
  MarketEntryView, MarketInstallMcpResponse, MarketInstallResponse, MarketItemResponse,
  MarketItemView, MarketSnapshotResponse, MarketSourceConfig, MarketSourceStatus,
  McpConfigResponse, McpFileState, McpServerEntry, MemoryItem,
  MemoryRecallHit,
  MemoryUsage, MessageHit, MessageImage, MessagePage,
  PlanNode, PlanPayload, PluginsResponse, PreviewKind,
  ProjectRow, ProviderView, PurgeBatchFailure, PurgeBatchResult,
  RunStep, RunSummary, RunTimeline, SessionExpertState,
  SessionGitState, SessionPage, SessionRow, SkillCandidate,
  SkillDetailResponse, SkillDetailView, SkillSaveInput, StatusResponse,
  TaskArtifact, TrashItem, UsageModelRow, UsageProjectRow,
  UsageRange, UsageSessionRow, UsageSessions, UsageSummary,
  UsageTotals, WorkerTaskStatus, WorkerTaskView,
} from '@delta/shared';

// P2-4 整改：协议 DTO 单一事实来源收进 @delta/shared（type-only 引用，零运行时依赖）；
// 此处再导出保持 web 内既有 import 路径不变（下游零改动）。
export type {
  BackgroundTaskStatus, BackgroundTaskView, BranchInfo, BranchSwitchResult,
  BrowseEntry, BrowseScope, BrowseTreeResponse, BudgetSetting,
  ChangeFile, ChangeStatus, ChangesResponse, ConfirmRequest,
  CronJobInput, CronJobPatch, CronJobView, CronListResponse,
  CronRunRecordView, DiffResponse, DiffRow, DiffRowType,
  DispatchRequest, ExpertDetail, ExpertListItem, ExpertMemberView,
  ExpertType, ExternalAgentInfo, ExternalAgentTemplate, FailureKind,
  FilePreviewResponse, HubEntryView, HubEvent, HubInstallInput,
  HubListResponse, HubSourceConfig, HubSourceStatus, InboxItem,
  InboxKind, InboxSeverity, LocalizedText, LogEntryView,
  MarketEntryView, MarketInstallMcpResponse, MarketInstallResponse, MarketItemResponse,
  MarketItemView, MarketSnapshotResponse, MarketSourceConfig, MarketSourceStatus,
  McpConfigResponse, McpFileState, McpServerEntry, MemoryItem,
  MemoryRecallHit,
  MemoryUsage, MessageHit, MessageImage, MessagePage,
  PlanNode, PlanPayload, PluginsResponse, PreviewKind,
  ProjectRow, ProviderView, PurgeBatchFailure, PurgeBatchResult,
  RunStep, RunSummary, RunTimeline, SessionExpertState,
  SessionGitState, SessionPage, SessionRow, SkillCandidate,
  SkillDetailResponse, SkillDetailView, SkillSaveInput, StatusResponse,
  TaskArtifact, TrashItem, UsageModelRow, UsageProjectRow,
  UsageRange, UsageSessionRow, UsageSessions, UsageSummary,
  UsageTotals, WorkerTaskStatus, WorkerTaskView,
} from '@delta/shared';

// ── ChatMessage（Web UI 增强型）：协议原语在 @delta/shared，本界面附 UI 本地字段 ──
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: Array<{ id: string; name: string; argsJson: string }>;
  toolCallId?: string;
  /** F-25 多模态：user 消息的图片附件 */
  images?: MessageImage[];
  /**
   * F-30 沙箱徽标（R8）：来自 tool_result 事件的 result.meta.sandbox，
   * 只在实时流式期间展示；历史回看（落库不含 meta）不显示。
   */
  sandboxMeta?: {
    mode: string;
    network?: string;
    ms?: number;
    degraded?: boolean;
  };
  // ── 以下均为 Web UI 本地字段（非服务端协议），仅对 SSE 实时到达的消息记录 ──
  /** UI-本地：消息本地接收时间（ms）；历史会话拉回的消息无此字段 → 不显示时间戳 */
  ts?: number;
  /** F-39：专家团成员显示名（UI 本地字段；实时 = meta.agent_name，回放由 content 前缀解析回填） */
  agentName?: string;
  /** UI-本地：thinking_delta 累积的思考文本（随其后落库的 assistant 消息保留展示） */
  thinking?: string;
  /** UI-本地：工具本地计时耗时（ms）；tool_call_start→tool_result 差值，非服务端口径 */
  durationMs?: number;
  /** UI-本地：本次会话内工具调用序号（store 递增计数，按 callId 关联） */
  toolSeq?: number;
  /** UI-本地：tool_result 事件 ok 原值（落库不含 ok，重拉后由 store 回带） */
  ok?: boolean;
  // ── F-53 消息分页端点协议字段 ──
  /** 服务端落库序号（仅消息分页端点下发；SSE 实时消息无此字段） */
  seq?: number;
  /** 服务端摘要化标记：true = content 已截断，全文走 getMessageContent 懒加载 */
  contentTruncated?: boolean;
  /** 摘要化前的完整内容长度（字符） */
  contentLength?: number;
}


async function request<T>(method: string, p: string, body?: unknown): Promise<T> {
  const res = await fetch(p, {
    method,
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json as { error?: string }).error ?? `HTTP ${res.status}`);
  return json as T;
}

/**
 * 统一 fetch 封装：供未走 `api` 对象的调用方（面板组件直连端点等）使用。
 * 桌面宿主对 /api/* 强制校验 x-delta-auth，任何裸 fetch 都会 401，
 * 必须经此函数（或 request()）发起请求。
 * token 为空（CLI serve / 浏览器形态）时原样透传 headers，不附加任何凭据。
 */
/** F-47：终端 WebSocket URL（桌面宿主鉴权走 query 参数，浏览器 WS 无法附带自定义 header） */
export function terminalWsUrl(terminalId: string): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const auth = authQuery();
  return `${proto}//${location.host}/ws/terminal?tid=${encodeURIComponent(terminalId)}${auth ? '&' + auth.slice(1) : ''}`;
}

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  return fetch(input, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), ...authHeaders() },
  });
}

/** browse 端点的作用域前缀（session 主 / project 回落） */
const browseBase = (scope: BrowseScope): string =>
  scope.kind === 'session' ? `/api/sessions/${scope.id}` : `/api/projects/${scope.id}`;

export const api = {
  // projects
  // 架构收口 T2（B2 裁决）：sessionKind='chat' → session_count 只计 chat 会话（侧栏口径）
  listProjects: (opts?: { sessionKind?: 'chat' }) =>
    request<ProjectRow[]>(
      'GET',
      `/api/projects${opts?.sessionKind === 'chat' ? '?session_kind=chat' : ''}`,
    ),
  createProject: (root: string) => request<ProjectRow>('POST', '/api/projects', { root }),
  removeProject: (id: string, confirmName: string, hard = false) =>
    request<{ ok: boolean }>('DELETE', `/api/projects/${id}`, { confirmName, hard }),
  // 侧栏更多菜单：重命名（仅显示名）/ 在系统文件管理器打开目录
  renameProject: (id: string, name: string) =>
    request<{ id: string; name: string }>('POST', `/api/projects/${id}/rename`, { name }),
  revealProject: (id: string) => request<{ ok: boolean }>('POST', `/api/projects/${id}/reveal`),
  // Composer「@ 文件引用」候选：项目根内相对路径（服务端已做忽略目录/符号链接过滤）
  listProjectFiles: (projectId: string, q = '') =>
    request<{ files: string[] }>('GET', `/api/projects/${projectId}/files?q=${encodeURIComponent(q)}`),
  // Composer「/ 技能」候选：三层发现的 skill 元数据
  listSkills: (projectId?: string) =>
    request<{ skills: SkillCandidate[]; errors: string[] }>(
      'GET',
      `/api/skills${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
    ),

  // sessions
  // 架构收口 T2（D2 裁决）：kind='chat' 过滤；'all'/不传 = 全量（旧口径）。
  // 注意：日志归属（LogsView）、搜索、用量、回收站等全量消费方必须保持不带 kind。
  listSessions: (projectId: string, opts?: { kind?: 'chat' | 'all' }) =>
    request<SessionRow[]>(
      'GET',
      `/api/projects/${projectId}/sessions${opts?.kind === 'chat' ? '?kind=chat' : ''}`,
    ),
  // F-53 会话列表游标分页（AC-53-2）
  listSessionsPage: (projectId: string, opts?: { limit?: number; before?: string; kind?: 'chat' | 'all' }) => {
    const q = new URLSearchParams();
    q.set('limit', String(opts?.limit ?? 50));
    if (opts?.before) q.set('before', opts.before);
    if (opts?.kind === 'chat') q.set('kind', 'chat');
    return request<SessionPage>('GET', `/api/projects/${projectId}/sessions?${q.toString()}`);
  },
  createSession: (projectId: string, opts?: { title?: string; model?: string; mode?: string; expert?: string }) =>
    request<SessionRow>('POST', `/api/projects/${projectId}/sessions`, opts),
  // F-39 专家库（列表不含 body/头像内容；头像按 name 拉取后前端缓存）
  listExperts: (projectId?: string) =>
    request<{ experts: ExpertListItem[]; errors: string[]; disabled?: string[] }>(
      'GET',
      `/api/experts${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
    ),
  getExpert: (name: string) => request<ExpertDetail>('GET', `/api/experts/${encodeURIComponent(name)}`),
  getExpertAvatar: (name: string) =>
    request<{ data_url: string | null }>('GET', `/api/experts/${encodeURIComponent(name)}/avatar`),
  // 会话绑定状态（唯一权威来源：包删除 → missing:true）
  getSessionExpert: (sessionId: string) =>
    request<SessionExpertState>('GET', `/api/sessions/${sessionId}/expert`),
  // F-39 P1：空会话就地改绑/解绑（有消息或运行中 → 409，调用方回退新建会话）
  rebindSessionExpert: (sessionId: string, expert: string | null) =>
    request<{ ok: boolean; expert: string | null; expertType: string | null }>(
      'PATCH',
      `/api/sessions/${sessionId}/expert`,
      { expert },
    ),
  // F-39 P1（T16）：信任 / 撤销信任
  trustExpert: (name: string, toolsHash: string) =>
    request<{ ok: boolean }>('POST', `/api/experts/${encodeURIComponent(name)}/trust`, { tools_hash: toolsHash }),
  revokeTrust: (name: string) =>
    request<{ ok: boolean }>('DELETE', `/api/experts/${encodeURIComponent(name)}/trust`),
  // F-39 P1（T15）：停用/恢复 / 删除 / 创建 / 导入 / 导出（导出走浏览器下载）
  setExpertDisabled: (name: string, disabled: boolean) =>
    request<{ ok: boolean }>('PATCH', `/api/experts/${encodeURIComponent(name)}/disabled`, { disabled }),
  deleteExpert: (name: string) =>
    request<{ ok: boolean }>('DELETE', `/api/experts/${encodeURIComponent(name)}`),
  createExpert: (form: { name: string; displayName: string; profession: string; description?: string; expertType: 'agent' | 'team'; layer?: 'user' | 'project' }) =>
    request<{ ok: boolean; name: string; dir: string }>('POST', '/api/experts/create', form),
  importExpert: (b64: string, layer: 'user' | 'project' = 'user', force = false) =>
    request<{ ok: boolean; name: string; warnings: string[] }>('POST', '/api/experts/import', { b64, layer, force }),
  exportExpertUrl: (name: string) => `/api/experts/${encodeURIComponent(name)}/export${authQuery()}`,
  getSession: (id: string) => request<{ session: SessionRow; messages: ChatMessage[] }>('GET', `/api/sessions/${id}`),
  // F-53：仅会话元信息（不带 messages；首屏历史走 getSessionMessages 游标分页，AC-53-3）
  getSessionMeta: (id: string) => request<{ session: SessionRow }>('GET', `/api/sessions/${id}/meta`),
  // F-53：消息历史游标分页（无参 = 最近一屏；before 向上翻页；after 增量校准）
  getSessionMessages: async (id: string, opts?: { limit?: number; before?: number; after?: number }) => {
    const q = new URLSearchParams();
    if (opts?.limit != null) q.set('limit', String(opts.limit));
    if (opts?.before != null) q.set('before', String(opts.before));
    if (opts?.after != null) q.set('after', String(opts.after));
    const qs = q.toString();
    const r = await request<{ messages: Array<{ seq: number; message: ChatMessage }>; has_more: boolean; next_before: number | null }>(
      'GET',
      `/api/sessions/${id}/messages${qs ? `?${qs}` : ''}`,
    );
    // seq 展平进消息对象：store 侧统一按 ChatMessage{seq} 消费
    return { messages: r.messages.map((it) => ({ ...it.message, seq: it.seq })), has_more: r.has_more, next_before: r.next_before } satisfies MessagePage;
  },
  // F-53：tool_result 大字段懒加载（按 seq 取单条消息全文，AC-53-4）
  getMessageContent: (id: string, seq: number) =>
    request<{ seq: number; message: ChatMessage }>('GET', `/api/sessions/${id}/messages/${seq}/content`),
  renameSession: (id: string, title: string) => request<{ ok: boolean }>('PATCH', `/api/sessions/${id}`, { title }),
  // F-56：切换会话模型（含 cli:/acp: 外部 id；空串 = 回退默认模型）——下一条消息生效
  setSessionModel: (id: string, model: string) => request<{ ok: boolean }>('PATCH', `/api/sessions/${id}`, { model }),
  // F-46 会话分叉：copy-on-write 复制 [0, after_index) 前缀 → 新会话；run=true 以 content 触发重跑
  forkSession: (id: string, afterIndex: number, opts?: { content?: string; run?: boolean }) =>
    request<{ ok: boolean; session_id: string; run: boolean }>('POST', `/api/sessions/${id}/fork`, {
      after_index: afterIndex,
      ...opts,
    }),
  removeSession: (id: string, hard = false) =>
    request<{ ok: boolean }>('DELETE', `/api/sessions/${id}?hard=${hard}`),
  // PASI-9：暂停执行中的会话（中止本轮 + 状态落库 paused；发消息即恢复）
  pause: (sessionId: string) => request<{ ok: boolean }>('POST', `/api/sessions/${sessionId}/pause`),
  // 会话级权限模式（plan 只读 / default 询问确认 / yolo 全部放行）
  getPermission: (sessionId: string) =>
    request<{ mode: 'plan' | 'default' | 'yolo'; yolo_confirmed?: boolean }>('GET', `/api/sessions/${sessionId}/permission`),
  setPermission: (sessionId: string, mode: 'plan' | 'default' | 'yolo') =>
    request<{ ok: boolean; mode: 'plan' | 'default' | 'yolo' }>(
      'PATCH',
      `/api/sessions/${sessionId}/permission`,
      { mode },
    ),
  // P2-7：yolo 二次确认专用可信通道——服务端生成时间戳并随会话持久化；
  // 必须先登记再 PATCH mode=yolo，请求体 confirmed 标记已无效力
  confirmYolo: (sessionId: string) =>
    request<{ ok: boolean; confirmed_at: string }>('POST', `/api/sessions/${sessionId}/yolo-confirm`),
  // PASI-9：运行中的会话 id 列表（侧栏 ⏸/✕ 切换与删除门禁）；
  // projects = 有会话运行中的项目 id（旧服务端可能不返回，调用方需兼容 undefined）
  runningSessions: () => request<{ ids: string[]; projects?: string[] }>('GET', '/api/running-sessions'),

  // 系统集成工具清单（设置页「功能」面板：内置 + MCP 工具）
  toolList: () =>
    request<{ items: Array<{ name: string; description: string; danger: 'safe' | 'confirm' }> }>(
      'GET', '/api/tools',
    ),

  // F-55 外部 Agent 探测清单（设置页「外部 Agent」面板：只读展示，不提供安装/卸载）
  externalAgents: () =>
    request<{ agents: ExternalAgentInfo[] }>('GET', '/api/external-agents'),
  // F-56 手动注册：模板网格 / 注册（upsert）/ 移除
  externalAgentTemplates: () =>
    request<{ templates: ExternalAgentTemplate[] }>('GET', '/api/external-agents/templates'),
  // F-56 自动获取模型：跑 CLI 列举命令（失败静默回落静态清单），source = probed | static
  externalAgentModels: (templateId: string, command?: string) =>
    request<{ models: string[]; source: 'probed' | 'static' }>(
      'GET',
      `/api/external-agents/models?templateId=${encodeURIComponent(templateId)}&command=${encodeURIComponent(command ?? '')}`,
    ),
  registerExternalAgent: (input: {
    templateId: string;
    command?: string;
    displayName?: string;
    description?: string;
    model?: string;
  }) => request<{ ok: boolean; entry: unknown }>('POST', '/api/external-agents', input),
  removeExternalAgent: (id: string) =>
    request<{ ok: boolean }>('DELETE', `/api/external-agents/${encodeURIComponent(id)}`),
  // F-56 增补：修改任意条目（手动/自动探测）的指定模型；空串 = 清除恢复 CLI 默认模型
  setExternalAgentModel: (id: string, model: string) =>
    request<{ ok: boolean; entry: unknown }>(
      'PATCH',
      `/api/external-agents/${encodeURIComponent(id)}/model`,
      { model },
    ),

  // F-47 Web 内置终端（node-pty 可选能力；不可用时 available:false 由 UI 降级）
  terminalStatus: () =>
    request<{ available: boolean; reason?: string; active: number; max: number }>('GET', '/api/terminal/status'),
  createTerminal: (sessionId: string) =>
    request<{ ok: boolean; terminal_id?: string; work_root?: string; shell?: string; error?: string }>(
      'POST', `/api/sessions/${sessionId}/terminal`,
    ),
  closeTerminal: (terminalId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/terminal/${encodeURIComponent(terminalId)}`),

  // F-42 模型路由（设置页「路由」面板：辅助任务 → 目标模型规则）
  routingGet: () =>
    request<{
      knownKinds: string[];
      routing: { enabled: boolean; rules: Record<string, { provider?: string; model: string }> };
    }>('GET', '/api/models/routing'),
  routingSet: (payload: { enabled: boolean; rules: Record<string, { provider?: string; model: string }> }) =>
    request<{ ok: boolean; routing: { enabled: boolean; rules: Record<string, { provider?: string; model: string }> } }>(
      'PUT', '/api/models/routing', payload,
    ),

  // F-37 git 分支切换 + worktree（session 作用域，与 /permission 同级同风格）
  gitState: (sessionId: string) => request<SessionGitState>('GET', `/api/sessions/${sessionId}/git`),
  listBranches: (sessionId: string) =>
    request<{ ok: true; branches: BranchInfo[] }>('GET', `/api/sessions/${sessionId}/branches`),
  checkoutBranch: (sessionId: string, opts: { branch?: string; newBranch?: string }) =>
    request<BranchSwitchResult>('POST', `/api/sessions/${sessionId}/checkout`, opts),
  setWorktree: (sessionId: string, enabled: boolean, opts?: { branch?: string; newBranch?: string }) =>
    request<BranchSwitchResult>('POST', `/api/sessions/${sessionId}/worktree`, { enabled, ...opts }),

  // 运行（images = F-25 多模态图片附件，base64 不含 data: 前缀）
  send: (sessionId: string, input: string, images?: MessageImage[]) =>
    request<{ ok: boolean }>('POST', `/api/sessions/${sessionId}/messages`, { input, images }),
  abort: (sessionId: string) => request<{ ok: boolean }>('POST', `/api/sessions/${sessionId}/abort`),
  confirm: (sessionId: string, requestId: string, decision: Record<string, unknown>) =>
    request<{ ok: boolean }>('POST', `/api/sessions/${sessionId}/confirm`, { requestId, decision }),
  answer: (sessionId: string, requestId: string, answer: string) =>
    request<{ ok: boolean }>('POST', `/api/sessions/${sessionId}/answer`, { requestId, answer }),
  // F-14 计划审批
  approvePlan: (sessionId: string, requestId: string, decision: Record<string, unknown>) =>
    request<{ ok: boolean }>('POST', `/api/sessions/${sessionId}/plan`, { requestId, decision }),

  // trash / search
  listTrash: () => request<TrashItem[]>('GET', '/api/trash'),
  restore: (kind: 'project' | 'session', id: string) => request<{ ok: boolean }>('POST', `/api/trash/restore/${kind}/${id}`),
  purgeTrash: (kind: 'project' | 'session', id: string) => request<{ ok: boolean }>('DELETE', `/api/trash/${kind}/${id}`),
  purgeTrashBatch: (items: Array<{ kind: 'project' | 'session'; id: string }>) =>
    request<PurgeBatchResult>('POST', '/api/trash/purge-batch', { items }),
  search: (q: string) => request<SessionRow[]>('GET', `/api/search?q=${encodeURIComponent(q)}`),
  // F-17 对话检索：全文/语义搜索历史消息
  searchMessages: (q: string, mode?: 'auto' | 'fulltext' | 'semantic') => {
    const params = new URLSearchParams({ q });
    if (mode) params.set('mode', mode);
    return request<MessageHit[]>('GET', `/api/search/messages?${params.toString()}`);
  },

  // F-18 会话回放
  listRuns: (sessionId: string) => request<RunSummary[]>('GET', `/api/sessions/${sessionId}/runs`),
  getRunTimeline: (sessionId: string, index: number) =>
    request<RunTimeline>('GET', `/api/sessions/${sessionId}/runs/${index}`),
  // F-49 会话导出：拉取自包含 HTML/MD 文件并触发浏览器下载（桌面宿主鉴权必须走 apiFetch）
  exportSession: async (sessionId: string, format: 'html' | 'md'): Promise<void> => {
    const res = await apiFetch(`/api/sessions/${sessionId}/export?format=${format}`);
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(j.error ?? `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `delta-export-${sessionId}.${format}`;
    a.click();
    URL.revokeObjectURL(url);
  },

  // memory（F-06a 记忆面板）
  listMemory: (scope?: string, kind?: string, status?: string) => {
    const q = new URLSearchParams();
    if (scope) q.set('scope', scope);
    if (kind) q.set('kind', kind);
    if (status) q.set('status', status);
    const qs = q.toString();
    return request<{ items: MemoryItem[]; usage?: MemoryUsage }>('GET', `/api/memory${qs ? `?${qs}` : ''}`);
  },
  saveMemory: (input: { scope: string; kind: string; content: string; importance?: number; confidence?: number }) =>
    request<{ ok: boolean; action: string; id: string }>('POST', '/api/memory', input),
  updateMemory: (id: string, patch: { content?: string; importance?: number; kind?: string; confidence?: number }) =>
    request<{ ok: boolean }>('PATCH', `/api/memory/${id}`, patch),
  removeMemory: (id: string, hard = false) => request<{ ok: boolean }>('DELETE', `/api/memory/${id}?hard=${hard}`),
  restoreMemory: (id: string) => request<{ ok: boolean }>('POST', `/api/memory/${id}/restore`),
  listMemoryTrash: () => request<MemoryItem[]>('GET', '/api/memory/trash'),
  approveMemory: (id: string) => request<{ ok: boolean }>('POST', `/api/memory/${id}/approve`),
  rejectMemory: (id: string) => request<{ ok: boolean }>('POST', `/api/memory/${id}/reject`),
  batchMemory: (action: 'approve' | 'reject' | 'restore', ids: string[]) =>
    request<{ ok: boolean; results: Array<{ id: string; ok: boolean }> }>('POST', '/api/memory/batch', { action, ids }),
  previewRecall: (query: string, scopes?: string[]) =>
    request<MemoryRecallHit[]>('POST', '/api/memory/recall', { query, scopes }),

  // usage（F-31 成本与用量报告）
  usageSummary: (range?: UsageRange, project?: string) => {
    const q = new URLSearchParams();
    if (range) q.set('range', range);
    if (project) q.set('project', project);
    const qs = q.toString();
    return request<UsageSummary>('GET', `/api/usage/summary${qs ? `?${qs}` : ''}`);
  },
  usageSessions: (range?: UsageRange, project?: string) => {
    const q = new URLSearchParams();
    if (range) q.set('range', range);
    if (project) q.set('project', project);
    const qs = q.toString();
    return request<UsageSessions>('GET', `/api/usage/sessions${qs ? `?${qs}` : ''}`);
  },

  // 会话预算（settings.json 的 budget 键；修改后下一轮运行生效）
  getBudgetSetting: () =>
    request<BudgetSetting & { defaults: { maxTokens: number; maxCostUsd: number } }>('GET', '/api/settings/budget'),
  updateBudgetSetting: (patch: { maxTokens?: number | null; maxCostUsd?: number | null }) =>
    request<{ ok: boolean } & BudgetSetting>('PUT', '/api/settings/budget', patch),
  // 方案 D「追加预算继续」：给该会话的**当前任务**追加 multiply 份额度（默认 2 份），
  // 下一个 send（自动发送的「继续」）即生效；不写 settings，不影响其它会话
  extendBudget: (sessionId: string, multiply = 2) =>
    request<{ ok: boolean; maxTokens: number; maxCostUsd: number; usedTokens: number; usedCostUsd: number }>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionId)}/budget/extend`,
      { multiply },
    ),

  // cron（F-22 定时任务面板；F-22b WorkBuddy 化改版）
  cronList: (opts?: { projectId?: string }) =>
    request<CronListResponse>(
      'GET',
      `/api/cron${opts?.projectId ? `?project_id=${encodeURIComponent(opts.projectId)}` : ''}`,
    ),
  status: () => request<StatusResponse>('GET', '/api/status'),
  plugins: () => request<PluginsResponse>('GET', '/api/plugins'),
  cronGet: (id: string) => request<CronJobView>('GET', `/api/cron/${id}`),
  cronAdd: (input: CronJobInput) => request<CronJobView>('POST', '/api/cron', input),
  cronUpdate: (id: string, patch: CronJobPatch) => request<CronJobView>('PATCH', `/api/cron/${id}`, patch),
  cronRemove: (id: string) => request<{ ok: boolean }>('DELETE', `/api/cron/${id}`),
  cronRun: (id: string) => request<{ ok: boolean; running: boolean }>('POST', `/api/cron/${id}/run`),

  // F-41 运行日志（尾读；实时流走 subscribeLogs）
  logsTail: (limit = 200, opts?: { projectId?: string }) =>
    request<{ items: LogEntryView[] }>(
      'GET',
      `/api/logs?limit=${limit}${opts?.projectId ? `&project_id=${encodeURIComponent(opts.projectId)}` : ''}`,
    ),

  // F-54 会话内后台任务（列表 running 在前；DELETE 终止运行中任务）
  backgroundTasks: (sessionId: string) =>
    request<BackgroundTaskView[]>('GET', `/api/sessions/${sessionId}/background-tasks`),
  killBackgroundTask: (sessionId: string, taskId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/sessions/${sessionId}/background-tasks/${encodeURIComponent(taskId)}`),

  // ── F-58 Router–Worker 调度（任务台数据源；形状与 core router/types.ts 的 WorkerTaskView / InboxItem 同构）──

  // POST /api/projects/:id/router：取或建 Router 会话（幂等，返回 {session}）
  createRouterSession: (projectId: string) =>
    request<{ session: SessionRow }>('POST', `/api/projects/${projectId}/router`),

  // GET /api/projects/:id/worker-tasks?status=&limit=：任务列表（任务台数据源）
  listWorkerTasks: (projectId: string, opts?: { status?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (opts?.status) q.set('status', opts.status);
    if (opts?.limit != null) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return request<{ tasks: WorkerTaskView[] }>('GET', `/api/projects/${projectId}/worker-tasks${qs ? `?${qs}` : ''}`);
  },

  // POST /api/projects/:id/worker-tasks：手工建任务（body 同 dispatch_task；dispatch:true 立即派发）
  createWorkerTask: (
    projectId: string,
    body: DispatchRequest & { dispatch?: boolean },
  ) => request<{ task: WorkerTaskView }>('POST', `/api/projects/${projectId}/worker-tasks`, body),

  // POST /api/worker-tasks/:id/decision：needs_decision 的人工裁决（retry/cancel/accept）
  decideWorkerTask: (taskId: string, decision: 'retry' | 'cancel' | 'accept') =>
    request<{ task: WorkerTaskView }>('POST', `/api/worker-tasks/${encodeURIComponent(taskId)}/decision`, { decision }),

  // POST /api/worker-tasks/:id/cancel：取消（queued/running/needs_decision 均可；幂等）
  cancelWorkerTask: (taskId: string) =>
    request<{ task: WorkerTaskView }>('POST', `/api/worker-tasks/${encodeURIComponent(taskId)}/cancel`),

  // GET /api/projects/:id/inbox?delivered=0：未送达条目（Web 红点数据源；仅支持 delivered=0）
  listUndeliveredInbox: (projectId: string) =>
    request<{ items: InboxItem[] }>('GET', `/api/projects/${projectId}/inbox?delivered=0`),

  // skills / mcp 配置中心（设置页面板）
  skillDetails: (projectId?: string) =>
    request<SkillDetailResponse>(
      'GET',
      `/api/skills/detail${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
    ),
  saveSkill: (name: string, input: SkillSaveInput) =>
    request<{ ok: boolean; path: string }>('POST', `/api/skills/${encodeURIComponent(name)}`, input),
  deleteSkill: (name: string, scope: 'user' | 'project', projectId?: string) => {
    const q = new URLSearchParams({ scope });
    if (projectId) q.set('projectId', projectId);
    return request<{ ok: boolean }>('DELETE', `/api/skills/${encodeURIComponent(name)}?${q.toString()}`);
  },
  mcpConfigs: (projectId?: string) =>
    request<McpConfigResponse>(
      'GET',
      `/api/mcp${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
    ),
  saveMcpServers: (scope: 'global' | 'project', mcpServers: Record<string, McpServerEntry>, projectId?: string) =>
    request<{ ok: boolean; path: string }>('PUT', '/api/mcp', {
      scope,
      mcpServers,
      ...(projectId ? { projectId } : {}),
    }),

  // skill hub（技能市场；安装/卸载落盘走 writeSkill/deleteSkill，口径与 Skills 面板一致）
  hubList: (projectId?: string) =>
    request<HubListResponse>(
      'GET',
      `/api/skill-hub${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
    ),
  hubItem: (source: string, name: string, projectId?: string) => {
    const q = new URLSearchParams({ source, name });
    if (projectId) q.set('projectId', projectId);
    return request<HubEntryView>('GET', `/api/skill-hub/item?${q.toString()}`);
  },
  hubInstall: (input: HubInstallInput) =>
    request<{ ok: boolean; name: string; path: string }>('POST', '/api/skill-hub/install', input),
  hubSources: () => request<{ sources: HubSourceConfig[]; error?: string }>('GET', '/api/skill-hub/sources'),
  hubSaveSources: (sources: HubSourceConfig[]) =>
    request<{ ok: boolean; path: string }>('PUT', '/api/skill-hub/sources', { sources }),

  // ── F-52 市场（registry 订阅源 + Skill/MCP 一键安装；设置页市场面板）────────
  marketList: (projectId?: string) =>
    request<MarketSnapshotResponse>(
      'GET',
      `/api/market${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
    ),
  marketItem: (kind: 'skill' | 'mcp', source: string, name: string, projectId?: string) => {
    const q = new URLSearchParams({ kind, source, name });
    if (projectId) q.set('projectId', projectId);
    return request<MarketItemResponse>('GET', `/api/market/item?${q.toString()}`);
  },
  /** 安装：Skill scripts 未确认时服务端返回 409 + scripts 清单（request 会丢体，走 apiFetch 直读） */
  marketInstall: async (
    input: {
      kind: 'skill' | 'mcp';
      source: string;
      name: string;
      scope: 'user' | 'project' | 'global';
      confirmScripts?: boolean;
      force?: boolean;
      projectId?: string;
    },
  ): Promise<{ httpStatus: number; body: Record<string, unknown> }> => {
    const res = await apiFetch('/api/market/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { httpStatus: res.status, body };
  },
  marketRemove: (kind: 'skill' | 'mcp', name: string, scope: 'user' | 'project' | 'global', projectId?: string) => {
    const q = new URLSearchParams({ kind, name, scope });
    if (projectId) q.set('projectId', projectId);
    return request<{ ok: boolean; path: string }>('DELETE', `/api/market/item?${q.toString()}`);
  },
  marketSources: () =>
    request<{ sources: MarketSourceConfig[]; legacy?: boolean; error?: string }>('GET', '/api/market/sources'),
  marketSaveSources: (sources: MarketSourceConfig[]) =>
    request<{ ok: boolean; path: string }>('PUT', '/api/market/sources', { sources }),

  // ── F-38 文件浏览器 + 变更面板（只读；path 一律工作根相对路径）──────────────
  browseTree: (scope: BrowseScope, path = '') =>
    request<BrowseTreeResponse>('GET', `${browseBase(scope)}/browse/tree?path=${encodeURIComponent(path)}`),
  browseFile: (scope: BrowseScope, path: string) =>
    request<FilePreviewResponse>('GET', `${browseBase(scope)}/browse/file?path=${encodeURIComponent(path)}`),
  browseChanges: (scope: BrowseScope) => request<ChangesResponse>('GET', `${browseBase(scope)}/browse/changes`),
  browseDiff: (scope: BrowseScope, path: string) =>
    request<DiffResponse>('GET', `${browseBase(scope)}/browse/diff?path=${encodeURIComponent(path)}`),
  /** 在系统文件管理器中显示（省略 path = 工作根）；唯一允许的 POST，不写任何项目文件 */
  browseReveal: (scope: BrowseScope, path = '') =>
    request<{ ok: boolean }>('POST', `${browseBase(scope)}/browse/reveal`, { path }),
};

