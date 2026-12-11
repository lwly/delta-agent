# PRD F-40：桌面化（Electron）

> 状态：回溯补写 v1（实现已完成）｜ 日期：2026-12-11 ｜ 关联：`docs/design-f40-desktop.md`
> 说明：本文补齐 design 的需求来源，内容按已交付实现回写；不追溯改变原评审结论。

## 1. 背景与问题

delta-agent 的 Web 控制台已经具备完整的会话、任务、定时任务与设置能力，但浏览器形态对普通用户存在三个门槛：需要启动 CLI/serve、窗口与进程生命周期不直观、系统级能力（通知、目录选择、托盘）缺失。桌面化的目标是把这些能力包装成一个可安装、可常驻、可安全访问本地项目的应用，而不是重写一套前端或运行时。

## 2. 产品目标

| # | 目标 | 衡量标准 |
|---|------|----------|
| G1 | Web 控制台可作为桌面应用启动与关闭 | macOS / Windows 安装包可启动，窗口加载本地回环服务 |
| G2 | 不复制运行时 | desktop 只装配宿主能力，会话、引擎、工具、路由、cron 逻辑仍由 core/host 提供 |
| G3 | 桌面安全基线默认开启 | `contextIsolation` / `sandbox` 开启，`nodeIntegration` 关闭，API 仅监听回环并要求 token |
| G4 | 桌面宿主能力可用 | 原生通知、目录选择、托盘常驻、cron 子进程执行器按平台能力接入；失败可降级且不破坏主流程 |

## 3. 用户故事

| 编号 | 角色 | 故事 | 验收标准 |
|------|------|------|----------|
| US-40-1 | 桌面用户 | 我双击应用图标即可打开 delta 控制台 | 应用启动后创建 BrowserWindow 并加载本地服务；无浏览器手动输入地址步骤 |
| US-40-2 | 桌面用户 | 我关闭窗口后应用可按托盘语义常驻或退出 | 托盘可用时关窗驻留；托盘不可用时退化为直接退出 |
| US-40-3 | 桌面用户 | 长任务结束或需要确认时，我能收到系统通知 | macOS/Windows 原生通知触发；发送失败不影响任务 |
| US-40-4 | 桌面用户 | 注册项目时可以通过系统目录选择器选目录 | preload/IPC 只暴露白名单目录选择能力；浏览器形态自动回退手输 |
| US-40-5 | 桌面用户 | 定时任务在桌面应用运行时可以自动触发 | main 注入 cron executor 后调度器随 serve 托管；找不到 CLI 产物时调度关闭并提示 |
| US-40-6 | 安全敏感用户 | 桌面窗口不能直接使用 Node 能力或绕过本地 API 鉴权 | `nodeIntegration=false`、preload 白名单化、`/api/*` token 鉴权；静态资源豁免不改变 API 口径 |

## 4. 范围

### P0 —— 已交付范围

- Electron main 进程托管 serve 运行时，BrowserWindow 加载 `127.0.0.1` 随机端口。
- `authToken` 鉴权、CSP/静态资源托管、单实例锁、before-quit dispose。
- 深色标题栏、应用图标、托盘与关窗驻留语义。
- Electron 原生通知器与注册项目目录选择桥。
- macOS dmg / Windows NSIS 打包配置，better-sqlite3 Electron ABI 重编译链路。
- cron v2：desktop 以 `ELECTRON_RUN_AS_NODE` 子进程执行 `@delta/cli/dist/index.js run`；该 CLI 依赖仅为运行时产物依赖，desktop TS 源码不得 import cli 内部模块。

### P1 / 后续

- 自动更新（electron-updater 或既有 `delta update` 链路桌面化）。
- 签名、公证、正式发布渠道。
- safeStorage 迁移评估。
- CI matrix 与原生模块 ABI 缓存。

### 不做

- 不在桌面端重写 Web UI、会话引擎或权限体系。
- 不启用 `nodeIntegration`，不向渲染进程暴露任意 IPC。
- 不做 MAS（Mac App Store）沙箱分发。
- 不做跨机/分布式 cron 调度。

## 5. 验收口径

1. 打包产物在 macOS 与 Windows 启动后，控制台可创建项目、会话并运行任务。
2. 主进程异常或退出时 serve runtime 能 dispose，不残留端口监听与调度 timer。
3. 渲染进程无法直接访问 Node API；目录选择只经白名单 IPC。
4. `/api/*` 无 token 请求被拒绝，静态页面可正常加载。
5. cron executor 可用时桌面应用运行期间定时任务自动触发；CLI 产物缺失时仅降级提示，不影响其他功能。
