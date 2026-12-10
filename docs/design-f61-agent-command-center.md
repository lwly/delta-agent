# F-61 设计提案：Agent 指挥台（External Agent Fleet Control Plane）

> 状态：**r3 已裁决（2026-12-10，§7 全按推荐口径），进入实施** ｜ 日期：2026-12-04 ｜ 编号：F-61（F-60 之后第一个空闲号）
> 上游依赖：F-55（外部 CLI Agent 接入，已交付）、F-58（Router–Worker 调度，已交付）、F-22（cron）、F-31（成本报表）
> 一句话定位：**delta 不做第 N 个 harness，做 harness 之上的指挥台**——统一调度、看护、核算所有 agent（内置三引擎 + claude-code / codex / 任意 ACP agent）。

## 修订 r2（2026-12-04）：定位收敛——个人作品组合里已有两个编排层

评审时确认：作者另有 **Orchestra**（`~/work/project/orchestra`，看板级人机协作，Issue 粒度派活 + Review gate + Run 回放）与 **BotMaestro**（`~/work/project/bot`，聊天工作区级多 CLI 收纳，Bot 人设 + 小队队长派活 + 手机远程指挥）两个编排层项目。三者关系：

- Orchestra / BotMaestro = **工作流层指挥台**（看板 / 聊天，agent 当黑盒 spawn）；
- delta = **唯一 harness**，F-61 收敛为**运行时调度层**：只做两个编排层架构上做不了的事（权限桥接、沙箱语义、失败转移、订阅成本口径、会话级看护）。

由此对原稿的修改：

1. **§3.1 Fleet 总览大屏 UI 砍掉**。只保留 `GET /api/fleet` 聚合端点——它的消费方改为 Orchestra / BotMaestro（看板与聊天界面里嵌 delta 的 fleet 状态），delta 自身不再做第三套指挥 UI。
2. **新增 §3.5 对外暴露：delta 以 ACP server 模式注册为「乐手」**。Orchestra（Provider 适配器模式：CodeBuddy / Cursor / dsh）与 BotMaestro（本机 Harness driver）各加一个 delta 接入点，派活的执行后端落到 delta——由 delta 提供沙箱、权限三档、失败转移与成本口径。这是两个项目协同的最大卖点：**Orchestra/BotMaestro 管「派活给谁」，delta 管「活怎么被执行与看护」**。
3. §3.2 路由策略、§3.3 失败转移、§3.4 cron × executor / 成本口径**全部保留**（三个项目都没有，且只在 harness 内做得好）。

---

## 1. 为什么做（竞品空位）

2026 年底 AI coding agent 的功能面已完全趋同（subagents / hooks / skills / MCP / 并行 worktree 四家全有），单点功能拉不开差距。但「一个控制面统一管理所有 agent」没有人做好：

- Codex 可装进 Cursor、Claude Code 可被 OpenCode 调用——都是**点对点内嵌**，没有统一看护与核算；
- 多 agent 混用的用户（delta 的目标用户）无人回答三个问题：**现在谁在跑？失败了怎么办？这个月花了多少？**

F-61 的答案是把这三问做成产品能力。

## 2. 现状盘点（地基已有哪些）

| 能力 | 现状 | 位置 |
| --- | --- | --- |
| 外部 agent 作为第 4 引擎 | ✅ ACP / stream-json / app-server 三档适配器 + 权限桥接 + resume 令牌 + `billing='subscription'` | `packages/core/src/external/`（glossary §7） |
| 委派任务指定外部执行体 | ✅ `worker_tasks.executor`：NULL=内置，`'cli:*'/'acp:*'`=外部，派单后不可变 | `router/types.ts:34`；取用 `router/dispatcher.ts:175` |
| 外部执行 preflight 门禁 | ✅ 探测注册 + 登录态判据 + tier 门禁，与 `/api/external-agents` 同源 | `router/preflight.ts` |
| 看门狗 L1/L2 崩溃回收 | ✅ 租约/心跳超时回收 Worker | `router/`（design-f58） |
| 成本口径 | ✅ metered / subscription 分列（F-31） | usage 表 `billing` 列 |
| 定时任务 | ✅ cron 5 字段 + prompt，随 serve 托管 | `core/src/cron/`（glossary §5） |

**结论：指挥台缺的不是执行层，是「决策层 + 总览层」**。以下四个缺口全部是增量模块，不动引擎、不动适配器协议。

## 3. 四个缺口 → 设计

### 3.1 Fleet 总览（指挥台首页）

**缺口**：外部 agent 状态散在三处——设置页（探测/登录态）、任务台（委派）、会话列表；无「此刻全员状态」视图。

**设计**：新增聚合只读端点 `GET /api/fleet`（走 `plugin-builtin-routes` 声明式路由，不进 `http.ts` 手写分支），一次返回：

- 每个 agent：id / tier / 版本 / 登录态 / enabled（数据源与 `router/preflight.ts` 同源，不另起判据）；
- 运行中：当前活跃 worker_tasks 按 executor 分组计数（内置 + 各外部 agent）；
- 近 24h：按 executor 聚合的 ok / failed / canceled 终态计数与 token 用量（usage 聚合，禁止双写金额，对齐 §4 口径）。

**Web**：新增指挥台视图（走 view 槽，`registerView`）：agent 卡片墙（在线/离线/未登录三态）+ 运行中任务列表 + 失败快报。纯读，零写入口。

### 3.2 路由策略（派单决策层）

**缺口**：`dispatch_task` 的 executor 由 Router 的 LLM 人工指定（`router/prompt.ts:26`），未指定时走内部 model 推导链（`dispatcher.ts:194`）——没有「按策略自动选外部 agent」的机制。

**设计**：新增 `packages/core/src/router/policy.ts`，在 dispatcher 认领后、创建 Worker 会话前插入一次 **executor 决策**（决策链，首个命中即止）：

1. 显式指定（派单工具参数已带 `cli:*`/`acp:*`）→ 原样；
2. 项目级策略 `<project>/.delta/fleet.json` 的规则表（按任务标签/关键词匹配 → executor；规则不可匹配时回退缺省）；
3. 用户级缺省链（`~/.delta/fleet.json`）：如「优先内置 → 失败转移见 3.3」或「优先 cli:codex（便宜）」；
4. 都没有 → 现行内部推导链，行为完全不变。

**红线**：policy 只产出 executor 字符串，不改 `worker_tasks` 状态机，不改「派单后 executor 不可变」约束（§7.5 硬约束 2）；无策略文件时零行为差异（存量兼容 AC）。

### 3.3 失败转移（看护升级）

**缺口**：看门狗只管崩溃回收（租约超时）；外部 worker 的**业务性失败**（登录失效 / 版本漂移 / 非零退出 fatal）直接落 `failed` 终态，无转移。

**设计**：Worker 失败终态时，dispatcher 增加一次 **转移判定**（`policy.ts` 同模块）：

- 仅当任务来源允许（用户显式指定的 executor **不转移**——尊重意图；策略/缺省链选出的才转移）；
- 转移目标 = 决策链的下一候选（跳过刚失败的）；上限 **1 次**，避免循环烧订阅；
- 转移在原 worker_tasks 行上重建（`retry_count` 列 + 迁移），事件流经 pumpDigest 播报「cli:codex 失败（登录失效），已转移 cli:claude-code 重试」；
- preflight 不过（未登录/plan 档不支持）不算业务失败，不触发转移，维持现行拒绝语义。

**待确认**：现行外部 worker 非零退出是否已全部落 `failed` 终态（需对照 design-f58 §19 裁决与 watchdog 判据，实施前核实，不臆造）。

### 3.4 cron 班次 × executor + 成本报表 agent 维度

**缺口 A**：cron 任务无法指定执行体——定时巡检/跑测试这类「班次」恰恰是指挥台的招牌场景。
**设计**：`CronJob`（`~/.delta/cron.json`）加可选 `executor` 字段（`cli:*`/`acp:*`）；runner 执行时按该 executor 创建运行（外部执行同样走 preflight，不过则记失败日志，不静默降级到内置引擎）。旧文件无此字段 = 行为不变。

**缺口 B**：F-31 报表只有 metered/subscription 二分，无「哪个 agent 花的」维度。
**设计**：报表新增按 executor（`sessions.external_agent` + `sessions.model` 前缀）的分组汇总页：调用数 / token / （metered 部分）金额。订阅口径维持「订阅内 N 次调用（未计量）」，不造虚拟单价（F-55 §7 红线维持）。

## 4. 明确不做（继承 F-55 §16 红线）

- **agent 间互相通信 / 互相编排**：指挥台只做「人 → 策略 → 单个 agent」的调度，不做 agent-to-agent channels；
- **竞速（同任务双 agent 并行取先完成）**：成本翻倍且语义复杂，v1 不做，列为后续可选项；
- 不自动安装 / 更新外部 CLI；不做跨 CLI 历史双读；
- 不把外部 agent 接入 Plan DAG / multi-agent 模式（维持 F-55 互斥裁决）。

## 5. 分阶段落地

| 阶段 | 范围 | 出口标准 | 估算 |
| --- | --- | --- | --- |
| **P0** | §3.1 `GET /api/fleet` 聚合端点（纯读；UI 不做） + §3.5 delta ACP server 暴露（`delta acp serve`） | fleet 端点全量单测；Orchestra 或 BotMaestro 至少一侧以 delta 为 Provider 端到端派活成功 | ~3 人日 |
| **P1** | §3.2 路由策略 + §3.3 失败转移（迁移 + retry_count） | 无策略文件零行为差异；转移链单测覆盖（显式指定不转移 / 上限 1 次 / preflight 失败不转移） | ~3 人日 |
| **P2** | §3.4 cron executor + 报表 agent 维度 | cron 外部执行 preflight 失败有日志；报表分组与 usage 聚合对账一致 | ~2 人日 |

提交按仓库门禁：每阶段 `pnpm typecheck && pnpm test`，涉 Web 加 `pnpm smoke:web`，收尾 `pnpm smoke`。

## 6. 风险

| 风险 | 缓解 |
| --- | --- |
| 外部 CLI 登录态漂移导致转移后二次失败 | 转移前重跑 preflight（登录态判据与 preflight.ts 同源）；转移上限 1 次 |
| policy 层与「executor 派单后不可变」冲突 | policy 只在派单（创建 Worker 前）决策一次，落库后不再改 |
| 订阅成本被误解为「免费」 | 报表口径沿用「未计量」文案，不显示 ¥0.00 |
| fleet.json 规则格式过度设计 | v1 只支持「关键词/标签 → executor」单层规则，不做表达式引擎 |

## 7. 评审裁决（2026-12-10：全按推荐）

| # | 决策点 | 裁决 |
| --- | --- | --- |
| 1 | F-61 编号 | **采用 F-61** |
| 2 | 失败转移是否允许「外部 → 内置引擎」跨类转移 | **允许**（内置引擎恒可用）；上限 1 次、显式指定不转移、preflight 失败不转移等红线不变 |
| 3 | fleet.json 层级 | **用户级 `~/.delta/fleet.json` + 项目级 `<project>/.delta/fleet.json` 两级，项目覆盖用户**（对齐 SkillLayer 语义） |
| 4 | 竞速是否进 P3 | **不做**（维持 §4 红线） |
| 5 | §3.5 优先接入侧 | **先接 BotMaestro**（TS 同栈、ACP 语义同构）；Orchestra 后续 |
| 6 | ACP server 是否复用 client 侧权限语义 | **复用**：ACP `session/request_permission` 反向桥接 delta 的 ConfirmDecision，权限三档不可绕过 |
