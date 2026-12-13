/**
 * HTTP/SSE 协议 DTO（P2-4 审计整改：从 web/src/api/client.ts 收口进 shared）。
 *
 * 单一事实来源：serve REST/SSE 的传输形状以本文件为准，web 以 type-only 方式引用
 * （`import type`，不产生运行时依赖，不违反「web 不 import core 运行时」边界）。
 * core 序列化器逐步对齐本文件口径；改动这里的字段会同时在两侧编译期暴露。
 *
 * 注意：ChatMessage / MessageImage / ConfirmRequest 的权威定义在 ./index.js
 * （LLM 消息原语），本文件的 MessagePage 直接引用；web 侧 UI 增强字段
 * （ts/thinking/durationMs 等本地展示态）仍留在 web，不进协议层。
 */
import type { ChatMessage } from './index.js';

export interface ProjectRow {
  id: string;
  name: string;
  root_path: string;
  created_at: string;
  session_count: number;
}

export interface SessionRow {
  id: string;
  project_id: string;
  title: string;
  mode: string;
  model: string;
  status: string;
  created_at: string;
  updated_at: string;
  /** F-37：worktree 绑定路径；NULL = 主工作区 */
  worktree_path: string | null;
  /** F-37：切入 worktree 时的分支（恢复校验/展示用） */
  worktree_branch: string | null;
  /** F-39：绑定专家 name；NULL = 无专家 */
  expert: string | null;
  /** F-39：'agent' | 'team'；NULL = 无专家 */
  expert_type: string | null;
  /** F-55（v6）：外部会话 resume 令牌（CLI 侧 session id）；NULL = 非外部会话或尚未建立 */
  external_id: string | null;
  /** F-55（v6）：外部 agent 虚拟 id（cli:* / acp:*）；与 external_id 成对写入 */
  external_agent: string | null;
  /** F-58（v7）：会话种类 'chat' | 'router' | 'worker'；历史行为 'chat' */
  kind: string;
  /** F-58（v7）：仅 UI 标签（任务台展示），不进 prompt、不参与任何引擎分支 */
  role_label: string | null;
  /** F-58（v7）：worker 会话反查所属任务（worker_tasks.id）；router/chat 会话为 NULL */
  task_id: string | null;
}

/** F-53：会话列表分页响应（AC-53-2） */
export interface SessionPage {
  sessions: SessionRow[];
  has_more: boolean;
  next_cursor: string | null;
}

/** F-53：消息历史分页响应（message 已展开合并 seq，AC-53-3） */
export interface MessagePage {
  messages: ChatMessage[];
  has_more: boolean;
  next_before: number | null;
}

// ── F-39 专家 / 专家团（与 core ExpertListItem / 详情 DTO 同构）────────────

export interface LocalizedText {
  en: string;
  zh: string;
}

export type ExpertType = 'agent' | 'team';

export interface ExpertListItem {
  /** P1（T16）：user/project 层已信任（builtin 恒 true）；召唤前信任门的数据源 */
  trusted?: boolean;
  name: string;
  displayName: LocalizedText;
  profession: LocalizedText;
  expertType: ExpertType;
  layer: 'builtin' | 'user' | 'project';
  description: string;
  keywords: string[];
  categoryId: string | null;
  memberCount: number;
  missingMcp: string[];
  hasAvatar: boolean;
}

export interface ExpertMemberView {
  id: string;
  name: LocalizedText;
  profession: LocalizedText;
  role: 'lead' | 'member';
  avatar: boolean;
  skills: string[];
}

export interface ExpertDetail {
  name: string;
  version: string;
  description: string;
  author: { name: string; email?: string };
  expertType: ExpertType;
  displayName: LocalizedText;
  profession: LocalizedText;
  layer: 'builtin' | 'user' | 'project';
  skills: string[];
  tools: string[] | null;
  tool_stats: { restricted: number; total: number; unrestricted: boolean };
  /** P1（T16）：工具集指纹（信任确认回传用；服务端重算复核） */
  tools_hash: string;
  keywords: string[];
  members: ExpertMemberView[];
  prompt_preview: string;
  prompt_stats: { chars: number; tokens: number; truncated: boolean };
  hasAvatar: boolean;
}

export interface SessionExpertState {
  bound: null | {
    name: string;
    displayName?: LocalizedText;
    profession?: LocalizedText;
    expertType?: ExpertType;
    layer?: 'builtin' | 'user' | 'project';
    hasAvatar?: boolean;
  };
  missing: boolean;
  mode_forced: boolean;
}

// ── F-37 git 分支切换 + worktree 会话级隔离（与 core SessionGitState 同构）────

export interface BranchInfo {
  name: string;
  current: boolean;
}

export interface SessionGitState {
  isRepo: boolean;
  projectName: string;
  branch: string | null;
  worktree: { enabled: boolean; path: string | null; branch: string | null };
  running: boolean;
}

export interface BranchSwitchResult {
  ok: boolean;
  reason?: string;
  branch?: string;
  path?: string;
}

export interface TrashItem {
  kind: 'project' | 'session';
  id: string;
  name: string;
  deleted_at: string;
  project_id?: string;
}

/** 回收站批量彻底清除：单条失败明细 */
export interface PurgeBatchFailure {
  kind: string;
  id: string;
  error: string;
}

/** 回收站批量彻底清除结果：ok 恒为 true，部分失败看 failed */
export interface PurgeBatchResult {
  ok: boolean;
  purged: number;
  failed: PurgeBatchFailure[];
}

export interface HubEvent {
  type: string;
  [key: string]: unknown;
}

/** F-55 探测到的外部 Agent 条目（GET /api/external-agents）；F-56 增补手动注册展示字段 */
export interface ExternalAgentInfo {
  id: string;
  command: string;
  version: string;
  source: 'env' | 'manual' | 'cache' | 'path';
  tier: 'A' | 'B' | 'C' | 'D';
  kind?: 'acp' | 'stream-json-jsonl' | 'app-server-jsonl' | 'reserved';
  loginState: boolean;
  planSupported: boolean;
  yoloSupported: boolean;
  /** F-56：手动注册条目 */
  manual?: boolean;
  /** F-56：手动注册展示名（优先于 label 展示） */
  displayName?: string;
  description?: string;
  /** F-56：模板展示名（探测命中时来自模板定义） */
  label?: string;
  /** F-56：指定模型（注册时可选） */
  model?: string;
}

/** F-56 向导第 1 步：内置模板条目（GET /api/external-agents/templates） */
export interface ExternalAgentTemplate {
  id: string;
  label: string;
  description: string;
  executable: string;
  kind: 'acp' | 'stream-json-jsonl' | 'app-server-jsonl' | 'reserved';
  tier: 'A' | 'B' | 'C' | 'D';
  /** F-56：候选模型清单（向导模型字段下拉建议；允许自由输入不设限） */
  models?: string[];
}

export type MemoryKind = 'preference' | 'fact' | 'decision' | 'pitfall' | 'workflow';
export type MemoryStatus = 'confirmed' | 'pending';

export interface MemoryItem {
  id: string;
  scope: string;
  kind: MemoryKind | string;
  content: string;
  keywords: string;
  importance: number;
  confidence: number;
  access_count: number;
  last_access_at: number | null;
  source: string | null;
  status: MemoryStatus;
  superseded_by: string | null;
  created_at: number;
  deleted_at: number | null;
}


/** 召回接口返回行：记忆条目 + 相关性评分（{...item, score}） */
export interface MemoryRecallHit extends MemoryItem {
  score: number;
}
export interface MemoryUsage {
  count: number;
  tokens: number;
}

export interface PlanNode {
  id: string;
  goal: string;
  deps: string[];
  suggestedTools: string[];
  role?: string;
  critical?: boolean;
  status: string;
  retries: number;
}

export interface PlanPayload {
  goal: string;
  revision: number;
  nodes: PlanNode[];
}

export interface RunSummary {
  index: number;
  startedAt: string;
  endedAt: string;
  userPreview: string;
  messages: number;
  toolCalls: number;
  /** F-46：该 run 首条 user 消息的下标（回放页「从此重跑」分叉入口用） */
  afterIndex: number;
}

export type RunStep =
  | { type: 'user'; at: string; text: string }
  | { type: 'assistant'; at: string; text: string }
  | {
      type: 'tool_call';
      at: string;
      name: string;
      argsJson: string;
      result?: { ok: boolean; content: string; at: string };
    };

export interface RunTimeline {
  index: number;
  startedAt: string;
  endedAt: string;
  steps: RunStep[];
}

/** F-17 对话检索命中 */
export interface MessageHit {
  messageId: number;
  sessionId: string;
  sessionTitle: string;
  role: string;
  content: string;
  snippet: string;
  at: string;
  score: number;
  via: 'fulltext' | 'semantic' | 'hybrid';
}

// ── F-31 成本与用量报告（snake_case，与 API/CLI --json 同构）──────────────

export type UsageRange = 'today' | '7d' | '30d' | 'all';

export interface UsageTotals {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  turns: number;
  sessions: number;
}

export interface UsageProjectRow extends UsageTotals {
  project_id: string | null;
  project_name: string;
}

export interface UsageModelRow extends UsageTotals {
  model: string;
}

export interface UsageSessionRow extends UsageTotals {
  session_id: string;
  project_id: string;
  title: string;
  model: string;
}

export interface UsageSummary {
  range: UsageRange;
  project: string | null;
  totals: UsageTotals;
  by_project: UsageProjectRow[];
  by_model: UsageModelRow[];
}

export interface UsageSessions {
  range: UsageRange;
  project: string | null;
  items: UsageSessionRow[];
}

// ── 会话预算设置（settings.json 的 budget 键；累计口径：input+output 按轮累加）──

export interface BudgetSetting {
  maxTokens?: number;
  maxCostUsd?: number;
}

// ── F-04a Provider 管理视图（工作台模型配置弹窗与模型下拉共用）──────────────

export interface ProviderView {
  id: string;
  vendor: string;
  baseUrl?: string;
  model?: string;
  enabled: boolean;
  default: boolean;
  keyMasked: string;
}

// ── F-22 定时任务（调度面板；字段与 core CronJob 对应，snake_case 承载）──────

export interface CronRunRecordView {
  trigger: 'schedule' | 'manual';
  started_at: string;
  finished_at: string;
  duration_ms: number;
  status: string;
  exit_code: number | null;
  session_id?: string;
  cost_usd?: number;
  turns?: number;
  error?: string;
  result_preview?: string;
}

export interface CronJobView {
  id: string;
  name: string;
  cron: string;
  prompt: string;
  cwd: string;
  enabled: boolean;
  max_cost_usd?: number;
  /** F-22b 任务级权限模式；缺省视为 default */
  permission?: 'plan' | 'default' | 'yolo';
  /** F-22b 有效期起点（ISO）；缺省长期有效 */
  valid_from?: string;
  /** F-22b 有效期终点（ISO）；缺省长期有效 */
  valid_until?: string;
  /** 架构收口 T6：项目归属（projects.id）；不传 = 全局任务（D4 裁决，桌面端无 cwd 概念） */
  project_id?: string;
  created_at: string;
  updated_at: string;
  next_run_at?: string;
  running_since?: string;
  last_run?: CronRunRecordView;
  runs: CronRunRecordView[];
}

export interface CronJobInput {
  name: string;
  cron: string;
  prompt: string;
  cwd: string;
  max_cost_usd?: number;
  enabled?: boolean;
  /** F-22b 权限模式；缺省 default */
  permission?: 'plan' | 'default' | 'yolo';
  /** F-22b 有效期起点（ISO）；缺省长期有效 */
  valid_from?: string;
  /** F-22b 有效期终点（ISO）；缺省长期有效 */
  valid_until?: string;
  /** T6：项目归属；不传 = 全局任务（D4 裁决） */
  project_id?: string;
}

/** PATCH /api/cron/:id 补丁：permission/valid_from/valid_until/project_id 支持 null = 清除（恢复缺省语义） */
export interface CronJobPatch {
  name?: string;
  cron?: string;
  prompt?: string;
  cwd?: string;
  max_cost_usd?: number;
  enabled?: boolean;
  permission?: 'plan' | 'default' | 'yolo' | null;
  valid_from?: string | null;
  valid_until?: string | null;
  /** null = 清除（恢复全局任务）；undefined = 不动 */
  project_id?: string | null;
}

/** GET /api/cron 响应（F-22b：workspaces = serve 启动目录 + 既有任务 cwd 去重，供表单下拉） */
export interface CronListResponse {
  jobs: CronJobView[];
  warnings: Array<{ message: string }>;
  workspaces: string[];
}

/** GET /api/status 响应（架构收口 T1 / D3：cron 调度器运行状态，定时任务页提示数据源） */
/** GET /api/plugins（P6 用户插件 + 视图元数据） */
export interface PluginsResponse {
  plugins: Array<{ id: string; layer: string; status: string; error?: string }>;
  views: Array<{ name: string; path: string; slot: 'workbench-child' | 'top'; module: string }>;
}

export interface StatusResponse {
  cron: {
    running: boolean;
    /** auto = 随 serve 托管；off = 显式关闭（需自行跑 delta cron daemon） */
    mode: 'auto' | 'off';
  };
}

/** Composer「/ 技能」候选：skill 元数据（不含正文内容） */
export interface SkillCandidate {
  name: string;
  description: string;
  layer: 'builtin' | 'user' | 'project';
}

// ── Skills / MCP 配置中心（设置页面板）──────────────────────────────────────

/** Skill 完整视图（GET /api/skills/detail；body 供编辑器回填） */
export interface SkillDetailView {
  name: string;
  description: string;
  triggers: string[];
  toolsAllowlist: string[];
  layer: 'builtin' | 'user' | 'project';
  dir: string;
  references: string[];
  body: string;
  /** 当前层同名覆盖的低层来源（如 project 覆盖 user → 'user'） */
  shadowing?: 'builtin' | 'user' | 'project';
}

export interface SkillDetailResponse {
  skills: SkillDetailView[];
  /** 逐层原始发现（未经同名覆盖合并），供展示覆盖关系 */
  layers: Record<string, SkillDetailView[]>;
  /** name → 该 Skill 存在于哪些层（低层同名内容被高层覆盖后仍保留在磁盘） */
  availability: Record<string, string[]>;
  errors: string[];
}

export interface SkillSaveInput {
  scope: 'user' | 'project';
  projectId?: string;
  description: string;
  triggers: string[];
  toolsAllowlist: string[];
  body: string;
}

export interface McpServerEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  /** streamable HTTP 端点（F-48）：与 command 二选一 */
  url?: string;
  /** HTTP 鉴权头；值可为 enc:v1: 密文（服务端写入时加密），界面显示掩码 */
  headers?: Record<string, string>;
}

export interface McpFileState {
  path: string;
  exists: boolean;
  parseError?: string;
  servers: Record<string, McpServerEntry>;
}

export interface McpConfigResponse {
  global: McpFileState;
  project: McpFileState | null;
  /** 合并视图（项目覆盖全局），值带 __source 标注来源 */
  merged: Record<string, McpServerEntry & { __source: 'global' | 'project' }>;
  projectEnabled: boolean;
}

// ── Skill Hub（技能市场：目录浏览 / 预览 / 一键安装 / 远程源管理）────────────

/** Hub 目录条目（GET /api/skill-hub items 元素；含完整 body 供本地预览兜底） */
export interface HubEntryView {
  name: string;
  description: string;
  category: string;
  version: string;
  author: string;
  triggers: string[];
  toolsAllowlist: string[];
  body: string;
  /** 来源：'builtin' 或远程源名 */
  source: string;
  /** 已安装层（本地 SKILL.md 无版本字段，不做版本对比 → UI 口径为「覆盖重装」） */
  installedIn: { user?: boolean; project?: boolean; builtin?: boolean };
}

/** 远程源拉取状态 */
export interface HubSourceStatus {
  name: string;
  url: string;
  status: 'ok' | 'error';
  error?: string;
  count: number;
}

export interface HubListResponse {
  items: HubEntryView[];
  sources: HubSourceStatus[];
  errors: string[];
}

/** 远程源配置（skill-hub.json sources 数组元素） */
export interface HubSourceConfig {
  name: string;
  url: string;
}

/** 安装入参：url 模式（导入 SKILL.md 原文）与目录模式（source+name）二选一 */
export interface HubInstallInput {
  scope: 'user' | 'project';
  projectId?: string;
  /** 目录模式：来源（'builtin' 或源名）+ 名称 */
  source?: string;
  name?: string;
  /** url 模式：SKILL.md raw 原文地址（可选显式 name，缺省从 URL 推导） */
  url?: string;
}

// ── F-52 市场（registry 订阅源 + Skill/MCP 一键安装）────────────────────────

/** 市场条目：skill（HubEntry 结构 + 可选 scripts）或 mcp（配置草案） */
export type MarketEntryView =
  | (HubEntryView & { kind: 'skill'; scripts?: { name: string; content: string }[] })
  | {
      kind: 'mcp';
      name: string;
      description: string;
      category: string;
      version: string;
      author: string;
      draft: { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> };
      source: string;
      installedIn: { user?: boolean; project?: boolean; builtin?: boolean; global?: boolean };
    };

/** 市场快照条目视图（GET /api/market items 元素：entry + source + installedIn 平铺） */
export type MarketItemView = MarketEntryView;

/** 市场订阅源状态（GET /api/market sources 元素） */
export interface MarketSourceStatus {
  name: string;
  url: string;
  kind: 'skills' | 'mcp';
  status: 'ok' | 'error';
  error?: string;
  count: number;
}

export interface MarketSnapshotResponse {
  items: MarketItemView[];
  sources: MarketSourceStatus[];
  /** 数据来自旧 skill-hub.json 兼容回退（registry.json 尚未创建） */
  legacySources?: boolean;
  errors: string[];
}

/** 市场订阅源配置（registry.json sources 元素） */
export interface MarketSourceConfig {
  name: string;
  url: string;
  kind: 'skills' | 'mcp';
}

/** GET /api/market/item 响应：完整条目 + 远程条目的 untrusted 预览 */
export interface MarketItemResponse {
  entry: MarketEntryView;
  preview?: { description: string; body?: string };
}

/** POST /api/market/install Skill 响应：scripts_required（未确认）或 ok（已装） */
export type MarketInstallResponse =
  | { ok: true; name: string; path: string; scriptsWritten: string[] }
  | { status: 'scripts_required'; scripts: { name: string; content: string }[] };

/** POST /api/market/install MCP 响应 */
export interface MarketInstallMcpResponse {
  ok: true;
  name: string;
  path: string;
  toolCount: number;
}

// ── F-38 项目文件浏览器 + 变更文件面板（字段 snake_case，与 core REST 契约逐字对齐）──

/** 面板作用域：有会话走会话工作根（含 worktree），无会话回落项目根 */
export interface BrowseScope {
  kind: 'session' | 'project';
  id: string;
}

export interface BrowseEntry {
  name: string;
  type: 'dir' | 'file';
  /** 仅 file */
  size?: number;
}

export interface BrowseTreeResponse {
  ok: true;
  /** 请求的相对路径（根为 ''） */
  path: string;
  root_name: string;
  entries: BrowseEntry[];
  /** 过滤后的条目总数（截断前） */
  total: number;
  truncated: boolean;
}

export type PreviewKind = 'markdown' | 'text' | 'image' | 'binary' | 'oversize';

export interface FilePreviewResponse {
  ok: true;
  path: string;
  name: string;
  size: number;
  kind: PreviewKind;
  modified_at: string;
  content?: string;
  language?: string;
  mime?: string;
  data_url?: string;
  /** binary | oversize 的中文降级文案（服务端下发，前端原样展示） */
  reason?: string;
}

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflict';

export interface ChangeFile {
  /** 工作根相对路径（POSIX）；改名取新路径 */
  path: string;
  status: ChangeStatus;
  added: number;
  removed: number;
  binary: boolean;
  orig_path: string | null;
}

export interface ChangesResponse {
  ok: boolean;
  reason?: string;
  is_repo: boolean;
  root_name?: string;
  files: ChangeFile[];
  totals: { added: number; removed: number };
  total_files: number;
  truncated: boolean;
}

export type DiffRowType = 'hunk' | 'add' | 'del' | 'ctx';

export interface DiffRow {
  type: DiffRowType;
  old_no: number | null;
  new_no: number | null;
  /** 不含行首标记 ' ' / '+' / '-'；hunk 行为完整 `@@ … @@` 头 */
  text: string;
}

export interface DiffResponse {
  ok: boolean;
  reason?: string;
  path: string;
  status: ChangeStatus;
  binary: boolean;
  truncated: boolean;
  added: number;
  removed: number;
  rows: DiffRow[];
  /** 无 HEAD 的仓库（首个提交前） */
  head_missing?: boolean;
}

// ── F-41 运行日志（GET /api/logs 尾读；SSE 走 api/sse.ts subscribeLogs）──────

export interface LogEntryView {
  ts: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  source: string;
  sessionId?: string;
  /** 架构收口 T6：项目归属（cron 调度行等无会话条目；?project_id= 过滤依据） */
  project_id?: string;
  message: string;
}

// ── F-54 会话内后台任务（输入区上方任务条；字段与 core BackgroundTaskView 同构）──

export type BackgroundTaskStatus = 'running' | 'done' | 'failed' | 'killed';

export interface BackgroundTaskView {
  id: string;
  session_id: string;
  command: string;
  /** 模型给的短描述（缺省 = 命令前 60 字符） */
  description: string;
  /** 开始时间（ms epoch，服务端口径；已运行时长由前端现算） */
  started_at: number;
  finished_at: number | null;
  status: BackgroundTaskStatus;
  exit_code: number | null;
}

// ── F-58 Router–Worker 调度（与 core router/types.ts 同构的手写镜像；web 不 import core 源码）──

/** 任务状态机（§7.4）。终态 done/failed/canceled 不可回退；needs_decision 非终态、不占并发槽位 */
export type WorkerTaskStatus = 'draft' | 'queued' | 'preflight' | 'running' | 'needs_decision' | 'done' | 'failed' | 'canceled';

/** 失败归类（§7.1 failure_kind）。watchdog_l2 = 看门狗越界击杀（不重试） */
export type FailureKind = 'preflight' | 'runtime' | 'watchdog_l2' | 'aborted' | 'canceled';

/** 产物引用（裁决 Q2：路径 + result_summary 双轨） */
export interface TaskArtifact {
  kind: 'file' | 'session' | 'note';
  ref: string;
}

/** dispatch_task 入参与手工建任务的共同 body（§7.5） */
export interface DispatchRequest {
  title: string;
  /** 派单原文 = Worker 首条用户消息 */
  goal: string;
  /** 完成条件；null = 由 Router 在 title 里写清 */
  acceptance?: string | null;
  /** 仅 UI 标签，不进 prompt（§1.4） */
  role_label?: string | null;
  /** null = 内置引擎；'cli:*' / 'acp:*' = 外部 agent。派单后不可变 */
  executor?: string | null;
  permission_mode?: 'plan' | 'default' | 'yolo';
  priority?: number;
  /** 依赖任务 id：存在未终态项时不派发 */
  depends_on?: string[];
}

/** worker_tasks DTO 投影（HTTP / Web 消费；金额永不入内） */
export interface WorkerTaskView {
  id: string;
  project_id: string;
  router_session_id: string;
  title: string;
  goal: string;
  acceptance: string | null;
  role_label: string | null;
  executor: string | null;
  permission_mode: string;
  status: WorkerTaskStatus;
  priority: number;
  depends_on: string[];
  artifacts: TaskArtifact[];
  worker_session_id: string | null;
  result_summary: string | null;
  failure_kind: FailureKind | null;
  /** decision_json 解析结果；结构由裁决场景定义 */
  decision: unknown;
  watchdog_flag: 'suspect' | null;
  attempt: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  updated_at: number;
}

export type InboxKind = 'task_done' | 'task_failed' | 'needs_decision' | 'digest';

/** 静默三级（§10）：成功一律 silent；batch 自动播报；interrupt 立即播报 + Web 红点 */
export type InboxSeverity = 'silent' | 'batch' | 'interrupt';

/** task_inbox 行（§7.1）。delivered_at NULL = 未送达；ack_at = 用户读过（与送达语义分开） */
export interface InboxItem {
  id: number;
  router_session_id: string;
  /** null = 会话级提示（如用量概览） */
  task_id: string | null;
  kind: InboxKind;
  severity: InboxSeverity;
  payload: unknown;
  created_at: number;
  delivered_at: number | null;
  ack_at: number | null;
}
