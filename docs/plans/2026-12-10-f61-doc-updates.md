# F-61 文档回写任务清单（P0 交付后）

> 日期：2026-12-10 ｜ 分支：`feat/f61-command-center` ｜ 性质：**纯文档任务**，不改任何业务代码。
> 依据：F-61 P0 已落地代码（见文末「代码现状」）。文档与代码冲突时以代码为准；查不到的标注（待确认），不臆造。
> 提交：docs 单独一个提交，格式 `docs(f61): 描述`；不 `git push`。

---

## D1 `docs/design-f61-agent-command-center.md`

- **§3.1**：标注 `GET /api/fleet` **已实现**，并写明实际落点与返回结构：
  - 路由：`packages/core/src/server/builtin-routes/fleet.ts`（声明式路由组 `fleet`，`permission: read`）
  - 聚合：`packages/core/src/router/fleet.ts`（`buildFleetSnapshot`）；SQL 在 `WorkerTaskStore.executorStats`（`packages/core/src/router/store.ts`）
  - 返回：`{ generatedAt, windowMs, agents[] }`，每个 agent 含 `id / label / tier / version / state / active / recent / tokens / meteredCostUsd`
  - `state` 三态：`online`（探测命中且已登录）/ `login_required`（探测命中未登录）/ `offline`（任务里出现过但当前探测不到）
  - 内置引擎 id 固定为 `builtin`（对应 `worker_tasks.executor` 为 NULL）
  - 口径：活跃态（queued / preflight / running / needs_decision）全量计数；终态与 token 只算近 24h 窗口；金额只计 metered，subscription 不计
- **§3.5**：补写 `delta acp serve` 的实际实现口径：
  - 复用 `createServeRuntime`，门禁 / 配额 / 调度与 Web 同源；stdout 只出协议帧，日志一律走 stderr
  - `--permission` 只接受 `plan | default`，yolo 不开放（双重确认无法经协议完成）
  - `confirm_request` 转成 `session/request_permission`（选项 `allow_once` / `allow_always` / `reject_once`）；client 取消或回包异常一律按拒绝处理
  - `ask_user` 自动应答，计划审批自动批准（对齐 headless 非交互语义）
  - 运行被拒（`run_error`）回 JSON-RPC 错误 `-32603`；`session/cancel` 让本轮返回 `stopReason: cancelled`
  - 能力声明：`loadSession: false`，不支持图片；`authMethods` 为空
  - 落点：`packages/core/src/acp-server/index.ts`（协议适配，包导出 `@delta/core/acp-server`）、`packages/cli/src/acp-serve.ts`（CLI 装配）
- **§5**：在分阶段表上标注进度：P0 fleet **已交付**；P0 ACP server **已实现、待验收**（BotMaestro 侧接入尚未做）
- **§3.3**：「待确认」项（外部 worker 非零退出是否全部落 `failed` 终态）**仍未核实**，保留原标注；另补一句：`worker_tasks` 已有 `attempt` 列，P1 要先评估能否复用它，而不是新增 `retry_count` 列

## D2 `docs/prd-f61-agent-command-center.md`（新建）

仓库约定 `prd-f*.md` 与 `design-f*.md` 成对出现，但 F-61 目前只有 design，没有 PRD。补一份 PRD：
- 定位：沿用 design §修订 r2（delta 作为运行时调度层；Orchestra / BotMaestro 作为工作流层）
- 范围：P0 / P1 / P2，按 design §5 拆分
- 明确不做：沿用 design §4
- 验收标准（AC）：从 design §5 的出口标准和 §3.2 / §3.3 的红线提炼，按 `AC-61-n` 编号
- 决策记录：引用 design §7 的裁决表

## D3 `docs/architecture-glossary.md`

- 新增词条 **Fleet**：指向 `packages/core/src/router/fleet.ts`；说明它是纯读聚合，不是新的任务实体
- 新增词条 **ACP Server**：指向 `packages/core/src/acp-server/index.ts` 和 `packages/cli/src/acp-serve.ts`
- §7 ExternalAgent 补一句：delta 既能作为 ACP **client** 接入外部 agent（`external/acp.ts`），也能作为 ACP **server** 被外部编排层调用（`acp-server/`）
- 词条格式沿用该文件现有写法（是什么 / 权威定义 `file:line`），并遵守文末「维护约定」

## D4 `README.md`

- CLI 命令表（`delta serve` 那一行附近，约第 147 行）加一行 `delta acp serve`：stdio ACP server，`--permission plan|default`，`--db <path>`
- 能力列表或 API 部分加上 `GET /api/fleet`（只读 fleet 聚合）

## D5 `AGENTS.md`

在「行为约定」补一条：新增 CLI 顶层命令时，必须同时加进 `BUILTIN_CLI_TOP_LEVEL_COMMANDS`（`packages/cli/src/builtin-commands/mount.ts`）。否则会被裸任务路由（`packages/cli/src/index.ts` 的 `runCli`）改写成 `delta run "<命令>"`，`acp` 最初就是这样被吞掉的。

---

## 代码现状（改文档时对照用）

| 状态 | 内容 |
| --- | --- |
| 已提交 `7a0845f` | docs：收口方案回写已实施状态、F-61 §7 决策裁决、AGENTS 路由落点修正 |
| 已提交 `e931edf` | feat(core)：`GET /api/fleet`。typecheck 通过；core 单测只有 `llm-timeouts` 1 个失败，单独重跑 3 次都绿，属计时抖动，与改动无关 |
| **未提交** | ACP server：`core/src/acp-server/`、`cli/src/acp-serve.ts`、`core/src/server/runtime.ts`（ServeRuntime 暴露 `hub` / `service`）、`cli/src/builtin-commands/mount.ts`（注册命令 + 白名单加 `acp`）、`core/package.json`（导出 `./acp-server`）、`core/test/acp-server.test.ts`、`e2e/cli/e2e-cli.mjs` 步骤 ⑩ |

未提交部分的验证情况：
- 已通过：协议单测 9 个；手写驱动脚本做的 stdio 往返也跑通了（initialize → session/new → prompt → `end_turn`，stdout 无非协议输出）
- **未验证**：e2e 步骤 ⑩ 刚跑就被中断，结果未知
- 提交前须跑：`pnpm typecheck`、`pnpm test`、`pnpm e2e`（Node 20：`nvm use`）

文档中涉及上述未提交代码的描述（D1 §3.5、D3 ACP Server 词条、D4 `delta acp serve`、D5），以这批代码最终合入后的形态为准。
