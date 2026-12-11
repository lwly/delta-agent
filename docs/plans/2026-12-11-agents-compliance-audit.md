# AGENTS.md 合规审计（2026-12-11）

- 审计对象：分支 `feat/f61-command-center`，HEAD `0cdadec`（领先 master `04f2adb` 4 个提交）
- 审计口径：逐条对照 `AGENTS.md` 的「模块边界」与「限制（硬性约束）」，以静态检查（package.json 依赖、import、git 历史、文件结构）为主
- 本次只出文档，不改代码；门禁命令（typecheck / test / smoke）**未执行**，原因见 §4

## 1. 结论总览

| # | 约束 | 结论 | 说明 |
|---|------|------|------|
| 1 | shared 零内部依赖 | 合规 | `@delta/shared` 无 `@delta/*` 依赖，src 内无反向 import |
| 2 | core 只依赖 shared | 合规 | core 无 cli/host/web/desktop/plugin import |
| 3 | plugins/* 只依赖 core | **不合规（1 处）** | `@delta/plugin-builtin-commands` 依赖 `@delta/cli`，见 §2.1 |
| 4 | web 不 import core 运行时 | 合规 | `@delta/web` 无 `@delta/*` 依赖 |
| 5 | desktop 依赖 core/host/shared | 偏离（待确认） | package.json 另声明 `@delta/cli`，见 §2.2 |
| 6 | plugins / host 为转出 core 的薄壳 | 合规 | 5 个插件 src 合计约 21 行，均为 re-export |
| 7 | REST 路由走声明式路由表，http.ts 只做分发 | 合规 | http.ts 254 行，仅剩 `/ws/terminal` 升级分支；业务路由 28 组落在 `core/src/server/builtin-routes/` |
| 8 | 新增 CLI 顶层命令须入 `BUILTIN_CLI_TOP_LEVEL_COMMANDS` | 合规 | mount.ts 注册的 23 个顶层命令与常量完全一致（含新加的 `acp`） |
| 9 | 运行前门禁收口到 RunGateway | **部分合规** | chat / worker / router / cron / headless / ACP 已接入；TUI 交互与 `delta evals` 未接入，见 §2.3 |
| 10 | 仓库无密钥、本机配置 | 合规 | 仅测试中出现明显伪造的假 key / 假 PEM；`.delta/`、`.env*` 已 gitignore 且未被跟踪 |
| 11 | 文档与代码分开提交 | **不合规（历史 3 处）** | 见 §2.4 |
| 12 | 提交信息 `类型(模块): 描述` | 基本合规 | 近 60 个提交只有 1 个 `merge:` 例外 |
| 13 | 不直接提交 master | 合规 | 当前在 feature 分支 |
| 14 | 新增逻辑补单测 | 合规（本分支） | `0cdadec` 带 `acp-server.test.ts` + e2e；`e931edf` 带 `fleet.test.ts` |
| 15 | prd / design 成对文档 | **不完整** | 3 份 design 缺 PRD，见 §2.5 |
| 16 | Node >= 20 | 文档与配置有漂移 | 见 §2.6 |

## 2. 问题明细

### 2.1 插件反向依赖 cli（违反依赖方向）

- `packages/plugins/builtin-commands/package.json` 依赖 `@delta/cli`
- `packages/plugins/builtin-commands/src/index.ts`：
  `export { mountBuiltinCommands, BUILTIN_CLI_TOP_LEVEL_COMMANDS } from '@delta/cli/builtin-commands/mount';`
- AGENTS.md 规定 `plugins/*` 只依赖 core；cli 在依赖图中位于 plugins 之上，这是反向依赖。其余 4 个插件都转出 core，只有这一个转出 cli。
- `docs/architecture-glossary.md:101` 记录了它的位置，但没有登记为例外。
- 建议（二选一，待裁决）：
  - A. 把命令树实现迁到 core（例如 `core/src/plugins/builtin-commands`），插件改为转出 core，和其他插件一致；
  - B. 承认命令插件是 cli 层插件，在 AGENTS.md 依赖图与术语表里写明这个例外。

### 2.2 desktop 声明依赖 cli

- `packages/desktop/package.json` 声明了 `@delta/cli`，AGENTS.md 只列了 core / host / shared。
- 实际用法：`desktop/src/cron-desktop.ts` 以 `ELECTRON_RUN_AS_NODE` 子进程运行 `@delta/cli/dist/index.js run …`，属于运行时产物依赖，不是 TS import。
- 建议：在 AGENTS.md 依赖图中补「desktop → cli（仅子进程产物，cron 用）」，或改为打包期复制产物、不进 dependencies。

### 2.3 RunGateway 收口未覆盖 TUI 与 evals

- 已接入：`hub.send`（chat / worker / router，`core/src/server/hub.ts:724`）、headless（`cli/src/headless-run.ts:190`）、cron spawn、ACP（复用 hub）。
- 未接入：
  - TUI 交互：`cli/src/ui/app.tsx:461` 直接 `resolveEngine(engineMode)` 执行引擎，不经 `authorizeRun`；
  - `delta evals`：`cli/src/evals.ts:238` 直接调用 core 的 `runHeadless`，自行构造 `BudgetManager` / `PermissionState`，绕过了 `headless-run.ts` 里的门禁。
- 收口方案 `architecture-consolidation-plan.md` §T4 的验收口径是「4 类 origin」，没有覆盖这两个入口，所以按方案已完成，但按 AGENTS.md「不在各入口自行复制校验」的口径仍有缺口。
- 建议：在收口方案中把 TUI / evals 列为 T4 残留项（或写明豁免理由），后续单独排期接入。

### 2.4 文档与代码混在同一提交

| 提交 | 文档文件 | 代码文件 | 标题 |
|------|---------|---------|------|
| `ae12b85` | 2 | 12 | feat(core,web): 记忆批量操作与上下文长度设置 |
| `9f15e99` | 1 | 18 | chore(smoke,e2e,cli): 冒烟默认走 web … |
| `f66c26f` | 7 | 1（`ExpertDetailBody.vue`） | docs: 文档漂移回写 |

都是历史提交，不建议改写历史，只需在后续提交中遵守。本分支 4 个提交已经按文档 / 代码分开。

### 2.5 prd / design 未成对

- 缺 PRD：`design-f22-cron.md`、`design-f40-desktop.md`、`design-f58-router-worker.md`
- f22 有 `prd-f22b`，f58 有 `prd-f58b`，可能是由总 PRD 或子功能 PRD 覆盖。建议在对应 design 头注里写明 PRD 来源，或补齐 PRD。

### 2.6 Node 版本口径漂移

- AGENTS.md 写 `Node >= 20`，`.nvmrc` 为 `20`，根 `package.json` 的 `engines` 是 `>=20.3`（`d4430e5` 提高过）。
- 建议：把 AGENTS.md 同步为 `>= 20.3`。
- 本机当前 PATH 中的 node 是 v18.20.2，与 AGENTS.md 提示一致，跑门禁前需要先 `nvm use`。

## 3. 符合要求的要点（摘要）

- 路由收口彻底：http.ts 只剩分发与 WS 升级，F-61 新端点 `/api/fleet` 按规范加在 `builtin-routes/fleet.ts` 并在 `register.ts` 登记。
- 新增顶层命令 `acp` 已同步进 `BUILTIN_CLI_TOP_LEVEL_COMMANDS`。
- ACP server 业务实现落在 core（`core/src/acp-server`），cli 只做装配（`cli/src/acp-serve.ts`），符合「业务代码写在 core」。
- 密钥管理合规，没有发现真实 key、本机配置或数据库文件入库。

## 4. 未执行项

- `pnpm typecheck` / `pnpm test` / `pnpm smoke` 未执行：本次只要求出文档、不改代码，而且本机默认 node 为 v18，会被 `verify-node.mjs` 拦截。如需补充运行结果，先 `nvm use 20` 再执行。
- 沙箱默认隔离级别、权限三档不可绕过等运行时约束只做了入口层面的静态核对，没有逐路径验证。
