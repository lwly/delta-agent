# F-61 PRD：Agent 指挥台（External Agent Fleet Control Plane）

> 状态：实施中（P0 fleet 已交付；ACP server 已实现、待验收） ｜ 日期：2026-12-10 ｜ 编号：F-61 ｜ 设计：`docs/design-f61-agent-command-center.md`

## 1. 背景与定位

2026 年底 AI coding agent 的单点能力已经趋同，但多 agent 混用用户仍缺少统一控制面回答三件事：**现在谁在跑？失败了怎么办？这个月花了多少？**

F-61 的定位沿用设计稿修订 r2：个人作品组合里已有 **Orchestra**（看板级人机协作）与 **BotMaestro**（聊天工作区级多 CLI 收纳）两个工作流层；delta 不做第 N 个 harness，也不做第三套指挥 UI，而是做 harness 之上的**运行时调度层**——统一提供权限桥接、沙箱语义、失败转移、订阅成本口径与会话级看护。

分工边界：

- Orchestra / BotMaestro = 工作流层指挥台，决定「派活给谁」；
- delta = 运行时调度层，决定「活怎么被执行与看护」。

## 2. 产品目标

| # | 目标 | 说明 |
| --- | --- | --- |
| G1 | 统一总览 | 用只读 fleet 聚合回答「谁在线、谁在跑、近 24h 战绩与成本」 |
| G2 | 可被编排 | delta 以 ACP server 形态暴露执行后端，供 BotMaestro / Orchestra 派活 |
| G3 | 策略派单 | 按项目 / 用户级策略自动选择内置或外部 executor，无策略时行为不变 |
| G4 | 失败看护 | 业务性失败按策略候选链有限转移，尊重用户显式指定，避免循环烧订阅 |
| G5 | 班次与核算 | cron 可指定 executor，成本报表增加 agent 维度且维持 metered / subscription 口径分离 |

## 3. 用户故事

1. 作为 Orchestra / BotMaestro 的接入方，我希望一次调用 `GET /api/fleet` 拿到全部内置与外部 agent 的在线态、活跃任务、近 24h 终态与用量，以便嵌入自己的看板或聊天界面。
2. 作为 BotMaestro 的调度器，我希望通过 `delta acp serve` 把 delta 当作一个 ACP agent 调用，以便派活时复用 delta 的权限、配额、沙箱与调度能力。
3. 作为谨慎用户，我希望 ACP 通道只开放 `plan | default` 权限档，所有写操作仍能经 `session/request_permission` 确认，不能因为走协议就绕过权限三档。
4. 作为多 agent 用户，我希望用项目级 / 用户级 `fleet.json` 表达「某类任务优先给谁」，且没有策略文件时 delta 行为完全不变。
5. 作为任务发起人，我希望显式指定的 executor 失败后不发生转移；只有策略或缺省链选出的执行体失败时，才按候选链最多转移一次。
6. 作为 cron 用户，我希望定时任务可指定外部 executor；preflight 失败要有明确日志，不静默降级到内置引擎。
7. 作为关注成本的用户，我希望报表能按 agent 分组看调用数、token 与 metered 金额；subscription 仍显示未计量，不被误报为 ¥0.00。

## 4. 范围

按设计稿 §5 分阶段拆分：

| 阶段 | 范围 | 当前进度（2026-12-10） |
| --- | --- | --- |
| **P0** | `GET /api/fleet` 聚合端点（纯读；UI 不做） + delta ACP server 暴露（`delta acp serve`） | fleet 已交付；ACP server 已实现、待验收（BotMaestro 侧接入尚未做） |
| **P1** | 路由策略（项目 / 用户级 `fleet.json`） + 失败转移（优先评估复用 `worker_tasks.attempt`） | 未开始 |
| **P2** | cron `executor` 字段 + 成本报表 agent 维度 | 未开始 |

## 5. 明确不做

沿用设计稿 §4 与修订 r2 红线：

- 不做 agent 间互相通信 / 互相编排；只做「人 → 策略 → 单个 agent」的调度；
- 不做竞速（同任务双 agent 并行取先完成）；
- 不做 delta 自己的 fleet 总览大屏 UI / 第三套指挥 UI；
- 不自动安装 / 更新外部 CLI；不做跨 CLI 历史双读；
- 不把外部 agent 接入 Plan DAG / multi-agent 模式；
- 不开放 ACP 通道的 `yolo` 权限档。

## 6. 验收标准（AC）

- **AC-61-1** `GET /api/fleet` 为只读聚合端点，路由落在声明式 `fleet` 路由组，`permission: read`；返回 `{ generatedAt, windowMs, agents[] }`，每个 agent 含 `id / label / tier / version / state / active / recent / tokens / meteredCostUsd`。
- **AC-61-2** fleet 的 `state` 三态语义为 `online`（探测命中且已登录）/ `login_required`（探测命中未登录）/ `offline`（任务里出现过但当前探测不到）；内置引擎 id 固定为 `builtin`。
- **AC-61-3** fleet 活跃态（`queued / preflight / running / needs_decision`）全量计数；终态与 token 只算近 24h 窗口；金额只计 metered，subscription 不计。
- **AC-61-4** `delta acp serve` 以 stdio 承载 ACP；stdout 只出协议帧，日志走 stderr；运行前门禁、配额与调度复用 `createServeRuntime`，不另起一套校验。
- **AC-61-5** ACP `--permission` 只接受 `plan | default`；传入 `yolo` 明确拒绝启动。
- **AC-61-6** `confirm_request` 能反向桥接为 `session/request_permission`（`allow_once / allow_always / reject_once`）；client 取消或回包异常一律按拒绝处理。
- **AC-61-7** ACP 通道下 `ask_user` 自动应答、计划审批自动批准；`run_error` 回 JSON-RPC `-32603`；`session/cancel` 使本轮返回 `stopReason: cancelled`；能力声明为 `loadSession: false`、不支持图片、`authMethods` 为空。
- **AC-61-8** Orchestra 或 BotMaestro 至少一侧以 delta 为 Provider / 执行后端完成一次端到端派活。
- **AC-61-9** P1 路由策略按「显式指定 → 项目级规则 → 用户级缺省链 → 现行内部推导链」决策；无策略文件时零行为差异；policy 只产出 executor，不改 `worker_tasks` 状态机，不违反「派单后 executor 不可变」。
- **AC-61-10** P1 失败转移只允许策略 / 缺省链选出的任务转移；用户显式指定的 executor 不转移；最多转移 1 次；preflight 失败不触发转移；转移前重跑 preflight，事件流播报转移原因与目标。
- **AC-61-11** P2 cron 外部执行 preflight 失败有明确日志且不静默降级；报表 agent 维度分组与 usage 聚合对账一致，subscription 维持「未计量」口径。

## 7. 决策记录

裁决表以设计稿 §7 为权威记录，本文不复制第二份。关键结论：

1. 编号采用 F-61；
2. 失败转移允许「外部 → 内置引擎」跨类转移，但上限 1 次、显式指定不转移、preflight 失败不转移；
3. `fleet.json` 分用户级与项目级两层，项目覆盖用户；
4. 竞速不做；
5. ACP server 优先接 BotMaestro，Orchestra 后续；
6. ACP server 复用 client 侧权限语义，通过 `session/request_permission` 反向桥接 delta 的 ConfirmDecision，权限三档不可绕过。
