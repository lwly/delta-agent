/**
 * serve 运行时组装工厂（多宿主复用）。
 *
 * 从 CLI `delta serve` action（原 cli/src/index.ts）下移的组装编排；宿主入口 `@delta/host`：
 * SessionService + ToolRegistry/MCP + SkillRuntime + HookManager + SessionHub +
 * ProviderManager + createWebServer 的统一装配点。
 *
 * 宿主形态差异全部走参数注入，core 不内置任何环境假设：
 *  - CLI serve：registerProject: true（注册 process.cwd()）、cronExecutor 传 spawn 执行器、
 *    webDistDir 走包内嵌/仓库候选链；
 *  - Electron 桌面（方案 B）：registerProject: false（项目由 UI 创建）、cronExecutor
 *    由宿主显式决定（v1 缺省不传 → Web 面板「立即运行」返回 400）、authToken 必配。
 */
import * as http from 'node:http';
import * as path from 'node:path';
import { HookManager } from '../hooks/manager.js';
import { McpManager, loadMcpConfig } from '../mcp/client.js';
import { ModelRouter } from '../llm/router.js';
import { ProviderManager } from '../llm/manager.js';
import { SessionService, resolveProviderFromEnv } from '../session/service.js';
import { ToolRegistry } from '../tools/registry.js';
import { createSkillRuntime, SessionHub } from './hub.js';
import { readBudgetSetting, readContextWindowSetting } from './settings-store.js';
import { createWebServer } from './http.js';
import { TerminalManager } from './terminal.js';
import { BackgroundTaskManager } from '../session/background-tasks.js';
import { QuotaStore } from '../quota/store.js';
import { authorizeRun } from '../gateway/index.js';
import type { PermissionMode } from '@delta/shared';
import { noopNotifier, type Notifier } from '../notify/types.js';
import { RunLog } from '../logging/logger.js';
import { userConfigDir, FILES } from '../paths.js';
import type { CronExecutor } from '../cron/runner.js';
import { createPluginHost } from '../plugins/activate.js';
import { createServiceHost } from '../plugins/services.js';
import { loadPlugins } from '../plugins/loader.js';
import type { RouteDef } from './routes.js';

import { registerBuiltinServices } from '../plugins/builtin-services/index.js';

export interface ServeRuntimeOptions {
  /** 监听端口（缺省 7900；CLI serve 托管形态默认 7902 / --dev 形态 7900，桌面宿主传 0 随机避让） */
  port?: number;
  /** SQLite 路径（缺省 ~/.delta/agent.db，由 SessionService 内部决定） */
  dbPath?: string;
  /** Vue 构建产物目录（缺省仅提供 /api；候选链由宿主解析后传入） */
  webDistDir?: string;
  /**
   * 本地 server 鉴权 token（desktop 宿主必配；CLI serve 不传保持现状）。
   * 配置后所有请求需携带 `x-delta-auth` 头或 `?auth=` 参数。
   */
  authToken?: string;
  /** 注册为默认项目的根目录（CLI serve 传 process.cwd()；desktop 缺省不注册，项目由 UI 创建） */
  projectRoot?: string;
  /** 是否注册 projectRoot 为项目并触发 onboarding（CLI serve = true） */
  registerProject?: boolean;
  /**
   * F-22 cron 执行器（Web 面板「立即运行」）。**无缺省实现**：必须由宿主显式传入；
   * 不传则「立即运行」返回 400（与 ServeOptions.cronExecutor 缺省语义一致）。
   */
  cronExecutor?: CronExecutor;
  /**
   * F-22 收口：serve 是否随启停托管一个进程内 cron 调度器。
   * - `'auto'`（缺省）：仅当宿主同时注入了 `cronExecutor` 时，随 serve 启停调度器；
   *   desktop 等未注入 executor 的宿主自动不启用；
   * - `'off'`：显式关闭（desktop v1 固定传 off，防将来注入 executor 后行为悄然变化）。
   * 另支持环境变量 `DELTA_CRON_DISABLE_AUTOTICK=1`（用户显式跑 `delta cron daemon`
   * 时关掉内置调度），效果等同 'off'。
   */
  cronScheduler?: 'auto' | 'off';
  /** 桌面通知（F-33）；缺省 no-op */
  notify?: Notifier;
  /** 信息日志（缺省 console.log） */
  log?: (line: string) => void;
  /** 警告/错误日志（缺省 console.error） */
  logError?: (line: string) => void;
  /** F-22 cron.json 存储目录（缺省用户主目录；透传 createWebServer） */
  cronHomeDir?: string;
  /**
   * F-41 运行日志（缺省自建：落盘 `~/.delta/logs/serve-YYYYMMDD.log`）。
   * 测试 / 桌面宿主可注入隔离目录的实例；不落盘场景传 `new RunLog()`。
   */
  runLog?: RunLog;
  /** 插件路由，转交给 createWebServer（见 ServeOptions.routes） */
  routes?: RouteDef[];
  /**
   * 用户插件目录。缺省不扫描（测试与未显式开启的宿主不碰真实 ~/.delta/plugins）。
   * CLI serve 传入用户级与项目级目录以及信任文件。
   */
  plugins?: { userDir?: string; projectDir?: string; trustFile: string };
}

export interface ServeRuntime {
  /** 实际监听端口 */
  port: number;
  server: http.Server;
  /** 停止服务：关 server → 断 MCP → 关 SQLite（幂等） */
  dispose(): Promise<void>;
}

/**
 * 组装并启动 serve 运行时。解析完成（server 已 listen）后 resolve。
 */
export async function createServeRuntime(opts: ServeRuntimeOptions = {}): Promise<ServeRuntime> {
  // F-41 运行日志：缺省落盘 ~/.delta/logs/serve-YYYYMMDD.log（构造时清理过期文件）
  const runLog = opts.runLog ?? new RunLog({ dir: path.join(userConfigDir(), FILES.logsDir) });
  // log/logError 升级为 tee：console 照旧 + 落盘（MCP/onboarding 等既有调用点零改动即获得留盘）
  const log = (line: string): void => {
    runLog.append('info', 'serve', line);
    (opts.log ?? ((l: string) => console.log(l)))(line);
  };
  const logError = (line: string): void => {
    runLog.append('error', 'serve', line);
    (opts.logError ?? ((l: string) => console.error(l)))(line);
  };
  const projectRoot = opts.projectRoot;

  const pluginRoutes: RouteDef[] = [];
  const services = createServiceHost();
  const pluginHost = createPluginHost({
    routes: pluginRoutes,
    registerService: (service) => services.add(service),
  });

  let pluginsSnapshot: import('../plugins/loader.js').LoadedPlugin[] = [];
  if (opts.plugins) {
    pluginsSnapshot = await loadPlugins(opts.plugins, { host: pluginHost });
    for (const plugin of pluginsSnapshot) {
      if (plugin.status === 'loaded') log(`✔ plugin ${plugin.id} 已加载（${plugin.layer}）`);
      else if (plugin.status === 'error') logError(`✘ plugin ${plugin.id} 已跳过：${plugin.error ?? '加载失败'}`);
      else if (plugin.status === 'untrusted') log(`ℹ plugin ${plugin.id} 未信任，未加载`);
    }
  }

  const service = new SessionService(opts.dbPath);
  const registry = new ToolRegistry();
  const mcp = new McpManager();
  const mcpConfig = loadMcpConfig(projectRoot);
  for (const [name, cfg] of Object.entries(mcpConfig)) {
    try {
      await mcp.connect(name, cfg);
      await mcp.registerInto(name, registry);
      log(`✔ MCP ${name}：已接入`);
    } catch (e) {
      logError(`✘ MCP ${name} 连接失败（已跳过）：${(e as Error).message}`);
    }
  }

  // 默认项目注册（仅 CLI 形态；desktop 由 UI 通过 POST /api/projects 创建）
  let onboardingTarget: { projectRoot: string } | undefined;
  if (opts.registerProject && projectRoot) {
    const project = service.ensureProject(projectRoot);
    if (project.created) onboardingTarget = { projectRoot };
  }

  const skillRoot = projectRoot ?? process.cwd();
  const skills = await createSkillRuntime(skillRoot);
  // F-27 Hook 系统：加载用户级 + 项目级 hooks.json（工具钩子 + 生命周期）
  const hooks = HookManager.load(skillRoot, undefined, (o) => {
    if (!o.ok) logError(`⚠ hook ${o.hook.event}(${o.hook.command}) 异常：${o.reason ?? o.stderr.trim().slice(0, 200)}`);
  });

  // F-54 会话内后台任务（hub 与 http 共用同一实例；dispose 全杀防孤儿进程）
  const backgroundTasks = new BackgroundTaskManager();
  // 架构收口 T7：统一预算账本 + 决策等待看护 timer 注册表（进程内单例，内存态）
  const quotaStore = new QuotaStore();

  const hub = new SessionHub({
    service,
    registry,
    resolveProvider: () => resolveProviderFromEnv(undefined), // env → 存储配置，设置页修改后即时生效
    // 会话预算：每轮运行即时读取 settings.json（设置页修改后下一轮生效）
    resolveBudgetConfig: () => readBudgetSetting(),
    resolveWindowTokens: () => readContextWindowSetting(),
    // F-32 模型路由：路由规则每次运行即时读取（settings 修改后生效）；目标 provider 走同一解析链
    modelRouter: new ModelRouter(),
    resolveProviderById: (id: string) => resolveProviderFromEnv(id),
    skills,
    hooks,
    // F-33 桌面通知：任务结束 / 确认卡出现时系统级通知（旁路 fire-and-forget）
    notify: opts.notify ?? noopNotifier,
    // F-41 运行日志：hub 埋点（任务开始/工具调用/完成/异常）
    runLog,
    // F-54 会话内后台任务：工具层（run_in_background/task_output）与 HTTP 端点共用同一实例
    backgroundTasks: backgroundTasks,
  });

  const cronEnvDisabled = process.env.DELTA_CRON_DISABLE_AUTOTICK === '1';
  const cronMode: 'auto' | 'off' = opts.cronScheduler === 'off' || cronEnvDisabled ? 'off' : 'auto';
  const { cronStatus } = registerBuiltinServices(services, {
    log,
    logError,
    runLog,
    cronMode,
    ...(opts.cronExecutor !== undefined ? { cronExecutor: opts.cronExecutor } : {}),
    ...(opts.cronHomeDir !== undefined ? { cronHomeDir: opts.cronHomeDir } : {}),
    projectRoots: service.listProjects().map((p) => ({ id: p.id, root: p.root_path })),
    quota: quotaStore,
    notify: opts.notify ?? noopNotifier,
    ...(onboardingTarget !== undefined ? { onboarding: onboardingTarget } : {}),
  });
  services.start();

  const providers = new ProviderManager(); // 设置中心共用同一存储（~/.delta/models.json）
  // F-47 Web 内置终端：node-pty 为 optionalDependencies——缺失/不可用时 status 端点明确降级
  const terminal = new TerminalManager({
    resolveWorkRoot: (sessionId) => hub.resolveSessionWorkRoot(sessionId),
  });
  const port = opts.port ?? 7900;
  const mergedRoutes = [...pluginRoutes, ...(opts.routes ?? [])];
  const server = createWebServer({
    service,
    hub,
    port,
    ...(opts.webDistDir !== undefined ? { webDistDir: opts.webDistDir } : {}),
    providers,
    ...(opts.cronExecutor !== undefined ? { cronExecutor: opts.cronExecutor } : {}),
    ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
    ...(opts.cronHomeDir !== undefined ? { cronHomeDir: opts.cronHomeDir } : {}),
    ...(mergedRoutes.length > 0 ? { routes: mergedRoutes } : {}),
    runLog, // F-41：/api/logs 端点 + cron 立即运行调度行落盘
    terminal, // F-47：/api/terminal/* + /ws/terminal
    backgroundTasks, // F-54：/api/sessions/:id/background-tasks
    quota: quotaStore, // T7：cron 立即运行的配额账本（与 hub/调度器共用同一实例）
    // F-22 收口（D3 裁决）：GET /api/status 的 cron 调度器状态数据源
    cronStatus,
    ...(opts.plugins ? { pluginsSnapshot } : {}),
  });

  let disposed = false;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  // port 传 0（桌面宿主用临时端口避让）时回读实际端口
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;

  return {
    port: actualPort,
    server,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      // 先停 cron，再停 dispatcher tick（ServiceHost.stop 按登记相反顺序）
      services.stop();
      // 先停 accepting（server.close 立即返回、等待存量连接收尾）：全杀子进程的
      // 数百 ms 窗口内不再接受新的运行，避免新外部 run 不在全杀快照而成孤儿
      server.close();
      terminal.killAll(); // F-47：serve 退出全杀 pty（防孤儿 shell 进程）
      backgroundTasks.killAll(); // F-54：serve 退出全杀后台任务（防孤儿命令进程）
      // F-55 AC-55-5：serve 退出全杀运行中的外部 agent 子进程（防孤儿 CLI 进程；
      // 与 backgroundTasks.killAll 同一 dispose 收尾语义，内部单项容错不阻塞其余步骤）
      await mcp.disconnectAll().finally(() => service.close());
    },
  };
}
