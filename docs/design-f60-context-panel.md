# F-60 上下文用量面板 —— 系统架构设计与任务分解

> 版本：v1.0 ｜ 作者：架构师 高见远（Gao）｜ 状态：待工程师实现
> 上游输入：docs/prd-f60-context-panel.md（许清楚，v1.0）
> 下游：工程师按 §7 任务列表实现，QA 回归

---

## 1. 实现方案与框架选型

### 1.1 核心难点分析

1. **口径对齐**：必须与 compaction 同源——分母取 hub deps 的 `windowTokens`（默认 200_000），分子取「下一轮将发送给模型的全部内容」，即 prompt 全部分层 + 工具 schema（含 MCP）+ skills + 当前 messages。不能引入第二套估算器。
2. **5 类拆分不能依赖现有 ToolsLayer 整段统计**：`prompt/layers.ts` 的 ToolsLayer（L4）把内置工具与 `mcp__*` 工具合并成一段文本，无法按前缀拆分。因此工具类必须**逐工具独立估算**（`estimateTextTokens(JSON.stringify(工具 schema))`），再按 `mcp__` 前缀归入「连接器及MCP」或「工具及子智能体」。不改工具注册表结构。
3. **复用 buildDebugReport 的边界**：`prompt/debug.ts` 的 `buildDebugReport` 输入是 `AssembleSplitResult`（split-assembler 产物），其 `sections[]` 已含逐段 id/title/kind/tokens。复用方式：breakdown 走**同一 assemble 路径**拿到 sections，按 layer id 聚合出「系统提示词」（identity/environment/project/expert/memory/session）与「技能」（skills 段）；工具段（tools）的 tokens 不直接采用（混合口径），以逐工具估算为准，两侧差值控制在 2% 误差容忍内。
4. **两端一致性**：Web 走 REST，CLI 进程内直调，但两者必须调用**同一个 core 纯函数** `computeContextBreakdown`，只是输入收集方不同（hub 收集 / CLI app.tsx 收集），从机制上保证数字一致。

### 1.1.1 已实现补充

Web 最大上下文长度可在 300K、600K、1M 三档间调整，默认 300K；配置写入 `~/.delta/settings.json`，下一轮运行生效，并同时用于 prompt、压缩阈值与用量分母。此设置不会突破模型原生上下文限制，所选档位应与当前模型匹配。CLI 未接入该设置，继续使用原有默认值。

### 1.2 模块放置与数据流

```
                         ┌─ core: context/breakdown.ts（纯函数 computeContextBreakdown + 类型）
输入收集（两路，同一函数）│
hub.getContextBreakdown(sessionId)      CLI app.tsx → cli/context-panel.ts
  = service.getHistory()                  = service.getHistory()
  + run 同源 registry（工具清单）          + run 同源 registry
  + assemble ctx（复用 hub 既有装配参数）  + 同参数 assemble ctx
  + deps.windowTokens ?? 200_000          + windowTokens ?? DEFAULT_WINDOW_TOKENS
        │                                        │
        ▼                                        ▼
  轻量 memo 缓存（可选）              直接调用 computeContextBreakdown
        │
GET /api/sessions/:id/context
（core/server/builtin-routes/context.ts，register.ts 登记，
 经 @delta/plugins builtin-routes facade 自动透传）
        │
Web: stores/contextUsage.ts → 底栏按钮 + 弹窗（SSE run 结束自动刷新）
CLI: /context → 一次性渲染 Ink 面板
```

**统计服务放置**：core 新模块 `packages/core/src/context/breakdown.ts`（类型 + 纯函数），**不做 class 化的单例服务**——统计本身无状态（缓存放 hub 侧薄薄一层 memo），纯函数最利于单测。hub 新增 `getContextBreakdown(sessionId)` 方法作为 Web 链路的输入收集器与缓存持有者。

### 1.3 架构模式

- 延续现有「core 纯函数 + hub 组装 + 声明式路由表 + 两端薄 UI」分层：**computeContextBreakdown（core 纯函数）→ Hub.getContextBreakdown（组装/缓存）→ builtin-routes 路由（REST）→ Web store/组件（HTTP+SSE）与 CLI 命令（进程内）**。
- 不引入响应式状态推送（不新增 SSE 事件）：Web 刷新复用既有 run 事件（`done` / `run_error` / `compact_done`），打开时拉取一次 + run 结束触发重拉，符合 PRD P0-6，避免新增事件协议。

---

## 2. 文件列表

### core（统计服务 + 路由 + hub 接线）

| 文件（相对仓库根） | 改动 | 职责 |
|---|---|---|
| `packages/core/src/context/breakdown.ts` | 新建 | 5 类统计类型定义（ContextBreakdown 等）+ 纯函数 `computeContextBreakdown(input)` + `DEFAULT_WINDOW_TOKENS = 200_000` 常量收口 |
| `packages/core/src/context/index.ts` | 修改 | 导出 breakdown 模块类型与函数 |
| `packages/core/src/context/breakdown.test.ts` | 新建 | 类别映射 / 前缀规则 / 边界（空 messages、无 MCP、无 skill）/ 百分比 / 明细展开 单测 |
| `packages/core/src/server/hub.ts` | 修改 | 新增 `getContextBreakdown(sessionId)`：收集 messages/run 同源 registry/assemble 输入/windowTokens，组装 `ContextBreakdownInput` 调纯函数；带 per-session 轻量 memo |
| `packages/core/src/server/builtin-routes/context.ts` | 新建 | `appendContextBuiltinRoutes`：声明 `GET api/sessions/:id/context`（auth token / permission read），调 `hub.getContextBreakdown` |
| `packages/core/src/server/builtin-routes/register.ts` | 修改 | 登记新路由组（facade `@delta/plugins/builtin-routes` 自动透传，无需改 plugins 包） |
| `packages/core/src/server/builtin-routes/context.test.ts` | 新建 | 路由 smoke：200 结构 / 404 / 鉴权口径 |

### web（按钮 + 弹窗 + store）

| 文件 | 改动 | 职责 |
|---|---|---|
| `packages/web/src/api/context.ts` | 新建 | `fetchContextBreakdown(sessionId)`：GET 封装 + 响应类型 |
| `packages/web/src/stores/contextUsage.ts` | 新建 | pinia store：breakdown 状态 / fetch / run 结束自动刷新（订阅 chat store `done`、`run_error`、`compact_done`） |
| `packages/web/src/stores/contextUsage.test.ts` | 新建 | store 拉取/刷新/错误态单测（TMP 三件套） |
| `packages/web/src/components/ContextUsageButton.vue` | 新建 | 底栏圆形常显按钮：百分比文本、≥80% 橙 / ≥95% 红、tooltip、窄屏只显色环（Q4） |
| `packages/web/src/components/ContextUsageModal.vue` | 新建 | ModalShell 薄壳（参照 UsageModal.vue 模式） |
| `packages/web/src/components/settings/ContextUsagePanel.vue` | 新建 | 弹窗内容面板：大号百分比、已使用 X / Y、5 色分段进度条、分类明细可展开、底部最大上下文长度档位 |
| `packages/core/src/server/settings-store.ts` / `settings-budget.ts` | 修改 | 持久化并校验 300K / 600K / 1M 三档最大上下文长度 |
| `packages/web/src/views/WorkbenchView.vue` | 修改 | composer 底栏挂载 ContextUsageButton + Modal |

### cli（/context 命令 + 面板）

| 文件 | 改动 | 职责 |
|---|---|---|
| `packages/cli/src/context-panel.ts` | 新建 | 进程内收集输入（messages/registry/skills/windowTokens）→ `computeContextBreakdown` → 渲染纯文本面板（分段 ANSI 色块 + 5 类明细） |
| `packages/cli/src/context-panel.test.ts` | 新建 | 面板文本渲染 / 边界（0%、无 MCP）单测 |
| `packages/cli/src/ui/app.tsx` | 修改 | handleCommand 增加 `case 'context'`；`/help` 列表补一行 |

### 明确不改动

- `packages/host`：`windowTokens` 已由 host 注入 hub deps（hub.ts:924/1161），无新接线；若 BuiltinHttpRouteContext 缺字段才需动 host，当前不需要。
- `packages/shared`、工具注册表结构、compaction 逻辑：均不动。

---

## 3. 数据结构与接口

### 3.1 core 统计类型（`context/breakdown.ts`，API 字段 snake_case 对齐 builtin-routes 口径）

```ts
export const DEFAULT_WINDOW_TOKENS = 200_000;

/** 5 类固定枚举与展示顺序（进度条与列表顺序一致） */
export const CONTEXT_CATEGORY_IDS = [
  'prompt_layers',     // 系统提示词
  'tools_subagents',   // 工具及子智能体（非 mcp__ 前缀，含内置 task）
  'messages',          // 对话消息
  'connectors_mcp',    // 连接器及MCP（mcp__ 前缀）
  'skills',            // 技能（索引 + 已加载内容）
] as const;
export type ContextCategoryId = (typeof CONTEXT_CATEGORY_IDS)[number];

export interface ContextCategoryItem {
  /** 逐层=layer id / 逐工具=tool name / 逐 server=server 名 / 逐 skill=skill id */
  id: string;
  label: string;
  tokens: number;
  pct: number; // 占窗口百分比，0..100，保留 1 位小数
}

export interface ContextCategory {
  id: ContextCategoryId;
  label: string; // 中文展示名，由 core 固定输出，两端不再各自维护文案
  tokens: number;
  pct: number;
  /** P1-1 逐项明细：messages 类为空数组（PRD 非目标：不做逐条消息） */
  items: ContextCategoryItem[];
}

export interface ContextBreakdown {
  window_tokens: number;
  used_tokens: number;   // 5 类之和
  pct: number;           // used_tokens / window_tokens * 100，1 位小数
  updated_at: string;    // ISO 8601 UTC
  categories: ContextCategory[]; // 恒为 5 项（空类 = 0，不隐藏，P1-3）
  /** windowTokens 兜底标注：true 表示引擎未提供、回落 DEFAULT_WINDOW_TOKENS */
  window_fallback: boolean;
}

export interface ContextBreakdownInput {
  windowTokens: number;
  /** 下一轮发送的 messages 快照（含最近 user 输入与附件，见 Q2 裁决） */
  messages: Array<{ role: string; content: string; tokens?: number; images?: unknown[] }>;
  /** run 同源 registry 视图（L4 白名单口径），元素含 name + 可 JSON.stringify 的 schema */
  tools: Array<{ name: string; schemaJson: string }>;
  /** split-assembler 逐段统计（同 buildDebugReport 输入口径） */
  promptSections: Array<{ id: string; tokens: number }>;
  /** 已加载 skill 内容（SkillsLayer 同源）；索引 token 并入 skills 类 */
  skillItems: Array<{ id: string; label: string; tokens: number }>;
}
```

### 3.2 REST 路由签名（`builtin-routes/context.ts`）

```ts
// GET api/sessions/:id/context
// auth: 'token'  permission: 'read'（对齐 sessions 只读路由，Q3）
// 200 -> ContextBreakdown（3.1）；404 -> session not found；运行中照常返回快照
routeTable.push({
  method: 'GET',
  pattern: 'api/sessions/:id/context',
  auth: 'token',
  permission: 'read',
  description: 'F-60 当前上下文占用（5 类拆解 + 窗口大小）',
  handler: async ({ res, params }) => {
    if (!service.getSession(params.id!)) return err(res, 404, 'session not found');
    return json(res, 200, await hub.getContextBreakdown(params.id!));
  },
});
```

### 3.3 hub 与 CLI 接口

```ts
// packages/core/src/server/hub.ts
class Hub {
  /** F-60：当前会话上下文占用。输入收集 + per-session memo（key 见 §1.2） */
  getContextBreakdown(sessionId: string): Promise<ContextBreakdown>;
}

// packages/cli/src/context-panel.ts
/** CLI 进程内直调入口：收集输入（与 app.tsx run 组装同源）→ 纯函数 → 渲染文本 */
export function collectCliBreakdownInput(sessionId: string): ContextBreakdownInput;
export function formatContextPanel(b: ContextBreakdown, opts?: { verbose?: boolean }): string;

// packages/cli/src/ui/app.tsx
case 'context':
  addItem({ kind: 'system', text: formatContextPanel(await buildCliBreakdown(props.session.id)) });
  return true;
```

### 3.4 类图（关键协作）

```mermaid
classDiagram
    class Hub {
      -deps: HubDeps(windowTokens...)
      +getContextBreakdown(sessionId) Promise~ContextBreakdown~
      -collectBreakdownInput(sessionId) ContextBreakdownInput
    }
    class computeContextBreakdown {
      <<pure function>>
      +compute(input ContextBreakdownInput) ContextBreakdown
    }
    class ContextBreakdownRoute {
      +appendContextBuiltinRoutes(routeTable, ctx)
    }
    class WebContextUsageStore {
      +breakdown: ContextBreakdown | null
      +fetch(sessionId) void
      +onRunFinished() void
    }
    class ContextUsageButton
    class ContextUsagePanel
    class CliContextPanel {
      +collectCliBreakdownInput(sessionId) ContextBreakdownInput
      +formatContextPanel(b) string
    }
    Hub --> computeContextBreakdown : 组装输入调用
    CliContextPanel --> computeContextBreakdown : 进程内直调（不走 HTTP）
    ContextBreakdownRoute --> Hub : hub.getContextBreakdown
    WebContextUsageStore --> ContextBreakdownRoute : GET /sessions/:id/context
    ContextUsageButton --> WebContextUsageStore
    ContextUsagePanel --> WebContextUsageStore
```

---

## 4. 程序调用流程

### 4.1 Web 链路

```mermaid
sequenceDiagram
    participant W as WorkbenchView
    participant S as contextUsage store
    participant R as GET /api/sessions/:id/context<br/>(builtin-routes/context.ts)
    participant H as Hub.getContextBreakdown
    participant C as computeContextBreakdown(core 纯函数)

    W->>S: 挂载底栏时 fetch(sessionId)
    S->>R: GET /api/sessions/:id/context
    R->>H: getContextBreakdown(id)
    H->>H: getHistory + run 同源 registry + assemble 输入 + windowTokens
    H->>C: compute(input)
    C-->>H: ContextBreakdown
    H-->>R: 结果（memo 命中则直接返回）
    R-->>S: 200 JSON
    S-->>W: 更新 → 底栏按钮常显 pct；点按钮打开 Modal → ContextUsagePanel 渲染
    Note over S: SSE run 结束（done / run_error / compact_done）
    S->>R: 弹窗打开时自动重拉刷新
```

### 4.2 CLI 链路

```mermaid
sequenceDiagram
    participant U as 用户输入 /context
    participant A as app.tsx handleCommand
    participant P as cli/context-panel.ts
    participant C as computeContextBreakdown(core 纯函数)

    U->>A: '/context'
    A->>P: collectCliBreakdownInput(session.id)
    P->>P: service.getHistory + run 同源 registry + assemble 输入 + windowTokens
    P->>C: compute(input)
    C-->>P: ContextBreakdown
    P-->>A: formatContextPanel(b)
    A->>U: addItem(system) 一次性渲染面板，输入循环不被阻塞
```

### 4.3 缓存（Q1 落地形态）

hub 内 per-session memo：`key = (sessionId, 工具集 fingerprint(name 排序拼接 hash), messages.length, 末条消息 hash)`。输入任一变化自然失效，无需主动失效机制；GET 幂等重复（弹窗连开、多标签）直接命中。CLI 每次直算（无缓存需求）。

---

## 5. PRD 待确认问题裁决（Q1–Q5）

| # | 裁决 | 理由 |
|---|---|---|
| Q1 工具 schema 统计与缓存 | **不整段复用** buildDebugReport 的 tools section（内置/MCP 混合口径无法拆前缀），改为**逐工具 `estimateTextTokens(JSON.stringify(schema))`**；prompt/skills 类**复用** buildDebugReport 同源的 assemble sections 统计。缓存取 PRD 建议的弱化版：hub 侧轻量 memo（fingerprint+消息数），50+ 工具纯字符串统计毫秒级，**不引入主动失效链** | 逐工具统计是 5 类映射的硬要求；memo 由 key 天然失效，复杂度最低 |
| Q2 messages 是否含最近 user 输入与附件 | **含**。messages 取 `service.getHistory()` 快照（历史里已含每轮 user 输入与图片附件，`estimateMessagesTokens` 的图片口径已内置）；消息带 `tokens` 字段优先用之（与 `BudgetManager.contextTokens` 同源），缺字段回退估算。运行中请求返回当前快照，不预测未发送输入 | 口径 = 下一轮发送全部内容；运行中无法预知用户下一条输入，返回快照最诚实 |
| Q3 路由鉴权 | **对齐 sessions 只读路由**：`auth: 'token'`、`permission: 'read'`、会话不存在 404（与 sessions-detail.ts 的 GET 组完全一致） | 无新增安全面；跟随既有声明式路由字段即可 |
| Q4 窄屏降级 | **窄屏（<640px 视口）圆按钮只显示色环不显示百分比文字**（环色仍随阈值变化）；弹窗宽度 `min(680, 92vw)` 自适应 | 保留「可感知」目标的最小形态，避免挤压 composer；实现成本≈一条媒体查询 |
| Q5 CLI /context 注册 | **是**：加入 app.tsx handleCommand 与 `/help` 列表。自动补全本期不做——TUI 输入无既有补全机制，为单一命令新建补全通道不值 | 对齐现有斜杠命令注册模式（/budget、/todos 等） |

---

## 6. 依赖包列表

**无新依赖**。全部复用既有能力：core 估算器/装配器、node:http 路由表、Vue pinia（web）、Ink/commander（cli）。

---

## 7. 任务列表（按依赖排序，≤5）

### T01 core 统计服务（基础设施 + 核心纯函数）
- **涉及文件**：`packages/core/src/context/breakdown.ts`（新建）、`packages/core/src/context/index.ts`（修改）、`packages/core/src/context/breakdown.test.ts`（新建）
- **内容**：类型（§3.1）+ `DEFAULT_WINDOW_TOKENS` 常量 + `computeContextBreakdown` 纯函数：5 类映射（layer id 白名单聚合 / `mcp__` 前缀拆分 / skills 段 / messages 估算）、逐项明细、百分比 1 位小数、空类不隐藏
- **依赖**：无
- **验收**：`pnpm test`（core）覆盖——各层聚合、前缀边界（`mcp__x__y` 多下划线 server 名）、空 messages/无 MCP/无 skill 全 0、pct 计算、`window_fallback`；纯函数零外部依赖，直接可测

### T02 REST 路由 + hub 接线
- **涉及文件**：`packages/core/src/server/hub.ts`（修改）、`packages/core/src/server/builtin-routes/context.ts`（新建）、`packages/core/src/server/builtin-routes/register.ts`（修改）、`packages/core/src/server/builtin-routes/context.test.ts`（新建）
- **内容**：hub 新增 `getContextBreakdown`（输入收集 + memo）+ 路由声明登记 + smoke
- **依赖**：T01
- **验收**：smoke 断言 200 结构（snake_case 字段、categories 恒 5 项）、404、鉴权字段；memo 命中不重复计算（测试用 spy）；**`pnpm smoke` 硬门禁必须过**

### T03 Web 端（store + 按钮 + 弹窗 + 集成）
- **涉及文件**：`packages/web/src/api/context.ts`、`packages/web/src/stores/contextUsage.ts`、`packages/web/src/stores/contextUsage.test.ts`、`packages/web/src/components/ContextUsageButton.vue`、`packages/web/src/components/ContextUsageModal.vue`、`packages/web/src/components/settings/ContextUsagePanel.vue`、`packages/web/src/views/WorkbenchView.vue`
- **内容**：§3.4 全链路 + 分段彩色进度条 + 展开明细 + 阈值变色 + 窄屏降级（Q4）
- **依赖**：T02
- **验收**：store 单测（TMP 三件套：fetch 成功/失败/run 结束自动刷新仅弹窗打开时触发）；按钮/弹窗渲染快照或组件测试；点击展开 ≤2 次点击到逐 server 明细（G3）

### T04 CLI /context 命令
- **涉及文件**：`packages/cli/src/context-panel.ts`（新建）、`packages/cli/src/context-panel.test.ts`（新建）、`packages/cli/src/ui/app.tsx`（修改：handleCommand + /help）
- **内容**：进程内直调（不走 HTTP）、ANSI 分段条渲染、一次性输出不阻塞输入
- **依赖**：T01（不依赖 T02/T03，可与 T03 并行）
- **验收**：formatContextPanel 单测（0%、满百分比、无 MCP 布局）；`/context` 渲染后回到正常输入；与 Web 同一输入构造路径保证数字一致

### T05 集成回归 + 口径收尾
- **涉及文件**：`packages/core/src/context/breakdown.test.ts`（补边界）、`packages/web/src/stores/contextUsage.test.ts`（补端到端数字一致性断言：同一 fixture 经 REST 与直调输出一致）、`docs/` 若有 CHANGELOG/功能清单则登记 F-60
- **内容**：两端一致性校验、`windowTokens` 非 200K 场景（host 覆盖配置）回归、全量门禁
- **依赖**：T02、T03、T04
- **验收**：`pnpm typecheck`、`pnpm test`、`pnpm smoke` 全绿；G2 误差标准（5 类之和 = 总数，无重复计账）由单测断言

---

## 8. 共享知识（跨文件约定）

1. **API 字段 snake_case**：响应体字段 `window_tokens / used_tokens / pct / updated_at / categories`，对齐现有 builtin-routes（如 fork 的 `session_id`）。
2. **类别 id 枚举**：`prompt_layers | tools_subagents | messages | connectors_mcp | skills`，**顺序固定**（进度条、列表、CLI 面板共用此顺序）；中文 label 由 core 固定输出，Web/CLI 不各写文案。
3. **估算口径唯一**：一律走 `context/tokens.ts`（estimateTextTokens / estimateMessagesTokens）与 `BudgetManager.contextTokens`（消息带 tokens 字段时），禁止新造估算器。
4. **窗口大小收口**：新增 `DEFAULT_WINDOW_TOKENS = 200_000` 导出自 `context/breakdown.ts`；hub/CLI 引用常量，不再散写 `?? 200_000` 魔法数（存量多处 `?? 200_000` 本期不强求替换，breakdown 链路内必须用常量）。
5. **registry 口径**：工具清单一律取 run 组装同源的 registry 视图（L4 白名单口径），不读 baseRegistry 全量，保证面板与实际发送内容一致。
6. **路由登记**：新路由组文件放 `core/server/builtin-routes/`，在 `register.ts` 登记一行即被 `@delta/plugins/builtin-routes` facade 透传，不手写进 http.ts。
7. **工程门禁**：所有新增逻辑必须有单测；涉及路由的改动 `pnpm smoke` 是硬门禁；Web 单测遵循 TMP 三件套；提交前 `pnpm typecheck / pnpm test / pnpm smoke` 全过。

---

## 9. 待明确事项

1. **CLI 工具清单挂载点**：`collectCliBreakdownInput` 需要取 run 组装同源的 registry 视图。CLI 链路（app.tsx）中 registry 的构造时机与 hub 不同（进程内 RunContext），工程师按 app.tsx 现状落定取 `runRegistry`（白名单视图，倾向）还是构造期的 baseRegistry；无论取哪个，必须与该会话实际 run 的 L4 段同源。
2. **assemble 输入在空闲期（无 run）的构造**：hub 的 `getContextBreakdown` 需在无运行状态下构造 AssembleContext（projectName/staticMemory/skills 等与 run 期一致）。若 hub 已有可复用的「装配参数解析」私有方法则直接复用；若需少量抽方法（不改行为）允许在 T02 内顺带重构，但不得改变 run 路径行为。
3. **P2 项**（F-31 互跳、精简建议文案）不在本期任务列表内，UI 面板预留底部插槽即可。

---

*变更记录：v1.0 初稿（高见远）｜ 依据 PRD v1.0 + 仓库实勘（builtin-routes / context / hub / web / cli）*
