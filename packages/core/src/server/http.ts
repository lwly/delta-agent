/**
 * delta 本地 Web 服务（technical-design §8/§10）
 * - 纯本地部署：仅监听回环地址；默认端口按形态错开——打包/托管 127.0.0.1:7902，本地开发后端（--dev）7900
 * - REST API：声明式路由表（builtin-routes + 插件 routes）
 * - SSE：GET /api/sessions/:id/events 推送 HubEvent
 * - 静态托管：Vue 构建产物目录（webDistDir），SPA fallback 到 index.html
 */
import * as http from 'node:http';
import * as os from 'node:os';
import type { SessionHub } from './hub.js';
import type { SessionService } from '../session/service.js';
import { WebSocketServer } from 'ws';
import type { TerminalManager } from './terminal.js';
import type { CronExecutor } from '../cron/runner.js';
import type { Dispatcher } from '../router/dispatcher.js';
import { appendRoutes, assertRouteDecls, matchRoute, type RouteDef } from './routes.js';
import { appendBuiltinHttpRoutes } from './builtin-routes/register.js';
import type { RunLog } from '../logging/logger.js';
import type { BrowseDeps } from './browse-routes.js';
import { ExpertStore } from '../experts/store.js';
import {
  type DetectedAgent,
  upsertManualEntry,
  removeManualEntry,
  setExternalAgentModel,
  resolveAgentModels,
} from '../external/detect.js';
import { tryServeStatic, prepareIndexHtmlWithAuth } from './static-host.js';

/** 带 HTTP 状态码的业务错误：readBody 等入口校验失败时抛出，分发层按 status 写响应 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

// ── P0 安全加固：Host / Origin 回环校验（防 CSRF + DNS 重绑定 + WS 劫持）──────
//
// 攻击模型（审计 P0-1）：恶意网页无需读响应即可向 127.0.0.1:7902 发 simple-request
// 写操作（CSRF）；配合 DNS 重绑定还能读响应。防御核心：
//  - Host 必须是回环地址——重绑定场景浏览器发的是 attacker.com，直接 403；
//  - Origin（若存在）必须回环——跨站表单/fetch 的 Origin 是攻击者域，直接 403；
//  - 写操作强制 content-type: application/json——simple request 无法构造，必触发
//    预检而本服务不应答 CORS，浏览器层面直接拦截（见 readBody）。
// 非浏览器客户端（curl/node fetch/acp 等）不发 Origin，Host 恒为回环，不受影响。
const LOOPBACK_HOSTNAMES = new Set(['localhost', '::1']);

function hostnameOfHostHeader(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end === -1 ? h : h.slice(1, end);
  }
  const idx = h.indexOf(':');
  return idx === -1 ? h : h.slice(0, idx);
}

function isLoopbackHostname(hostname: string): boolean {
  if (LOOPBACK_HOSTNAMES.has(hostname)) return true;
  // 127.0.0.0/8 全段都是回环（RFC 1122），DNS 无法把该字面量伪装成攻击者域
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  return false;
}

/** Host 头校验：缺失或非回环一律拒绝（HTTP/1.1 客户端恒发 Host，浏览器无法伪造） */
export function isAllowedHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  return isLoopbackHostname(hostnameOfHostHeader(host));
}

/** Origin 头校验：不存在（非浏览器客户端）放行；存在则必须回环域（'null' 拒绝——沙箱 iframe 可造） */
export function isAllowedOriginHeader(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    const u = new URL(origin);
    let h = u.hostname.toLowerCase();
    if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
    return isLoopbackHostname(h);
  } catch {
    return false;
  }
}

export interface ServeOptions {
  service: SessionService;
  hub: SessionHub;
  port?: number;
  /** Vue 构建产物目录（存在则托管，SPA fallback index.html） */
  webDistDir?: string;
  /** 设置中心：Provider 管理（F-04a） */
  providers?: import('../llm/manager.js').ProviderManager;
  /**
   * F-22 定时任务：Web 面板「立即运行」用的执行器（CLI serve 传 spawn 执行器）。
   * 缺省 = 不提供手动运行能力（GET/PATCH/DELETE 正常，POST run 返回 400）。
   */
  cronExecutor?: CronExecutor;
  /** F-22：cron.json 存储目录（缺省用户主目录；测试注入临时目录隔离） */
  cronHomeDir?: string;
  /** Composer 自动补全：用户级 skills 扫描目录（缺省 os.homedir()；测试注入临时目录隔离） */
  skillsHomeDir?: string;
  /** Skills/MCP 配置读写根目录（缺省回落 skillsHomeDir 再缺省 os.homedir()；测试注入临时目录隔离） */
  configHomeDir?: string;
  /**
   * F-38：面板「在文件管理器中显示」执行器（缺省 = OS 命令 + unref()）。
   * 测试注入以避免真的弹出系统窗口。
   */
  browseReveal?: (absPath: string, isDir: boolean) => void;
  /**
   * F-41 运行日志（serve 运行时注入）。缺省不提供：
   * GET /api/logs 与 GET /api/logs/stream 返回 404（能力未装配口径，对齐 cronExecutor）。
   */
  runLog?: RunLog;
  /**
   * F-47 Web 内置终端管理器（serve 运行时注入；node-pty optionalDependencies）。
   * 缺省不提供：GET /api/terminal/status 返回 available:false（能力未装配口径），
   * POST /api/sessions/:id/terminal 返回 501，/ws/terminal 升级直接关闭。
   */
  terminal?: TerminalManager;
  /**
   * F-54 会话内后台任务管理器（serve 运行时注入，与 hub deps 共用同一实例）。
   * 缺省不提供：GET/DELETE /api/sessions/:id/background-tasks* 返回 501（能力未装配口径）。
   */
  backgroundTasks?: import('../session/background-tasks.js').BackgroundTaskManager;
  /** 架构收口 T7：统一预算账本（cron「立即运行」与 serve 内置调度的配额判定共用） */
  quota?: import('../quota/store.js').QuotaStore;
  /**
   * F-58 调度器（serve 运行时注入的单例 Dispatcher）。
   * 缺省不提供：6 个调度端点（/api/projects/:id/router|worker-tasks|inbox、
   * /api/worker-tasks/:id/decision|cancel）一律返回 501（能力未装配口径，对齐 background-tasks）。
   */
  dispatcher?: Dispatcher;
  /**
   * F-22 收口（D3 裁决）：GET /api/status 的 cron 调度器状态数据源（serve 运行时注入）。
   * 缺省不提供：/api/status 恒返回 running:false / mode:'off'（能力未装配口径）。
   * 端点命名为 /api/status 而非 /api/cron/status——后者会被 GET /api/cron/:id
   * 当成 id='status' 先匹配而恒 404（架构收口方案 T1 端点命名坑）。
   */
  cronStatus?: () => { running: boolean; mode: 'auto' | 'off' };
  /**
   * 插件路由。与内置表合并后一起做 auth 断言；同 method + pattern 重复则构造期抛错。
   * 处理函数在调用方闭合 service / hub，不从这里取宿主内部对象。
   */
  routes?: RouteDef[];
  /**
   * F-55 外部 Agent 探测入口（缺省 ensureExternalAdapters；测试注入隔离探测副作用——
   * 真探测会跑 `--version` 子进程并写 ~/.delta/external.json，单测不能触碰真实 HOME/PATH）。
   */
  externalDetect?: () => Promise<DetectedAgent[]>;
  externalRegister?: typeof upsertManualEntry;
  externalRemove?: typeof removeManualEntry;
  externalSetModel?: typeof setExternalAgentModel;
  externalModelsProbe?: typeof resolveAgentModels;
  /**
   * 本地 server 鉴权 token（桌面宿主用；CLI serve 缺省不鉴权保持现状）。
   * 配置后所有请求（/api 与静态资源）必须携带 `x-delta-auth` 请求头、
   * `?auth=` 查询参数或 `delta_auth` cookie（P3：HttpOnly; SameSite=Strict，
   * 首次校验通过/index.html 响应下发），值恒等才放行，否则 401。
   * 恒定时间比较防时序侧信道。
   */
  authToken?: string;
  /** P6：loadPlugins 快照（GET /api/plugins；缺省返回空列表） */
  pluginsSnapshot?: import('../plugins/loader.js').LoadedPlugin[];
  /**
   * 请求体大小上限（字节，缺省 32MiB——需容纳 F-25 多图 base64 附件，单图 ≤4MB）。
   * 超限拒绝 413（P0 审计整改：无上限时大请求可撑爆内存造成 DoS）。
   */
  maxBodyBytes?: number;
}

/** 鉴权 cookie 名（P3 审计整改：HttpOnly; SameSite=Strict，替代 URL query 携带 token） */
const AUTH_COOKIE = 'delta_auth';

/** 从请求 Cookie 头解析鉴权 token（无则空串） */
function parseAuthCookie(req: http.IncomingMessage): string {
  const raw = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === AUTH_COOKIE) return part.slice(eq + 1).trim();
  }
  return '';
}

/** authToken 恒定时间比较（防时序侧信道；长度差异直接拒绝） */
function tokenMatches(expected: string, got: string): boolean {
  if (expected.length !== got.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

export function createWebServer(opts: ServeOptions): http.Server {
  const service = opts.service;
  const hub = opts.hub;
  const json = (res: http.ServerResponse, code: number, body: unknown): void => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const err = (res: http.ServerResponse, code: number, message: string): void =>
    json(res, code, { error: message });
  const maxBodyBytes = opts.maxBodyBytes ?? 32 * 1024 * 1024;
  /**
   * 读 JSON 请求体（P0 审计整改）：
   *  - 大小上限 maxBodyBytes，超限 413；
   *  - 非空 body 强制 content-type: application/json（写操作借此变为非 simple request，
   *    跨站表单无法伪造——CSRF 防线的一环），否则 415；
   *  - JSON 解析失败返回 400（原实现静默回落 {}，会把畸形请求当「空参数」继续执行）。
   */
  const readBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const fail = (e: HttpError): void => {
        if (done) return;
        done = true;
        reject(e);
      };
      req.on('data', (c: Buffer) => {
        if (done) return;
        size += c.length;
        if (size > maxBodyBytes) {
          fail(new HttpError(413, `request body too large (limit ${maxBodyBytes} bytes)`));
          req.resume(); // 排空剩余数据让 socket 可复用，不继续累积内存
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (done) return;
        done = true;
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw) {
          resolve({});
          return;
        }
        const ct = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!ct.startsWith('application/json')) {
          reject(new HttpError(415, 'content-type must be application/json'));
          return;
        }
        try {
          const v: unknown = JSON.parse(raw);
          resolve(typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});
        } catch {
          reject(new HttpError(400, 'invalid JSON body'));
        }
      });
      req.on('error', () => fail(new HttpError(400, 'request body read error')));
    });

  /**
   * F-38 面板路由依赖：json/err/readBody 是 `createWebServer` 的内部闭包，刻意**不**传给
   * `handleBrowseRoute`（它返回 `{status, body}`，由下方分发用既有 json() 写出）。
   */
  const browseDeps: BrowseDeps = opts.browseReveal ? { reveal: opts.browseReveal } : {};

  // F-39：按项目根缓存的专家库（homeDir 跟随 configHomeDir，测试可注入隔离）
  const expertStores = new Map<string, ExpertStore>();
  const expertStoreFor = (projectRoot: string | undefined): ExpertStore => {
    const key = projectRoot ?? '__global__';
    let store = expertStores.get(key);
    if (!store) {
      store = new ExpertStore({ ...(projectRoot ? { projectRoot } : {}), homeDir: opts.configHomeDir ?? opts.skillsHomeDir ?? os.homedir() });
      expertStores.set(key, store);
    }
    return store;
  };

  const routeTable: RouteDef[] = [];
  appendBuiltinHttpRoutes(routeTable, {
    opts,
    service,
    hub,
    json,
    err,
    expertStoreFor,
    browseDeps,
    resetExpertStores: () => expertStores.clear(),
  });

  if (opts.routes?.length) appendRoutes(routeTable, opts.routes);
  // 启动断言（判据 2）：漏声明 auth 的路由在 createWebServer 构造期直接抛错
  assertRouteDecls(routeTable, 'http.ts route table');

  // authToken 注入版 index.html（装配期一次性预制；无 token / 无产物时为 null）
  const indexHtmlWithAuth = prepareIndexHtmlWithAuth(opts.webDistDir, opts.authToken);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost`);
    const parts = url.pathname.split('/').filter(Boolean);
    const method = req.method ?? 'GET';

    // P0 安全加固：Host/Origin 回环校验（静态资源也拦——index.html 注入了 token，
    // DNS 重绑定场景绝不能被读到；校验失败一律 403，不区分路径）
    if (!isAllowedHostHeader(req.headers.host)) {
      err(res, 403, 'forbidden: host header must be loopback');
      return;
    }
    if (!isAllowedOriginHeader(req.headers.origin as string | undefined)) {
      err(res, 403, 'forbidden: origin not allowed');
      return;
    }

    // 鉴权（桌面宿主注入 authToken 时启用；CLI serve 不传保持无鉴权现状）。
    // 只拦 /api/*：静态资源无敏感数据且不带凭据（BrowserWindow 资产请求无法附带 query/header），
    // 敏感面（会话/项目/配置数据）全部在 /api 下。
    if (opts.authToken !== undefined && parts[0] === 'api') {
      const cookieToken = parseAuthCookie(req);
      const got = req.headers['x-delta-auth'] ?? url.searchParams.get('auth') ?? cookieToken;
      if (typeof got !== 'string' || !tokenMatches(opts.authToken, got)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      // P3 审计整改：校验通过且客户端尚无有效 cookie 时下发（HttpOnly + SameSite=Strict），
      // 后续 SSE/下载/WS 等无法自定义请求头的通道一律走 cookie，token 不再出现在 URL 中
      if (!tokenMatches(opts.authToken, cookieToken)) {
        res.setHeader('Set-Cookie', `${AUTH_COOKIE}=${opts.authToken}; HttpOnly; SameSite=Strict; Path=/`);
      }
    }

    // index.html 是唯一的 HTML 入口：在此下发 cookie 保证 bootstrap 次序无关
    // （SSE 可能在首个 fetch 响应落地前连接）
    if (opts.authToken !== undefined && method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.setHeader('Set-Cookie', `${AUTH_COOKIE}=${opts.authToken}; HttpOnly; SameSite=Strict; Path=/`);
    }

    try {
      const matchedRoute = matchRoute(routeTable, method, parts);
      if (matchedRoute) {
        await matchedRoute.def.handler({
          req,
          res,
          url,
          params: matchedRoute.params,
          readBody: () => readBody(req),
        });
        return;
      }

      if (tryServeStatic({
        webDistDir: opts.webDistDir,
        method,
        pathname: url.pathname,
        parts,
        acceptEncoding: String(req.headers['accept-encoding'] ?? ''),
        res,
        indexHtmlWithAuth,
      })) {
        return;
      }

      if (parts[0] === 'api') return err(res, 404, 'not found');
      return err(res, 404, 'not found (web dist not built; run packages/web build)');
    } catch (e) {
      if (e instanceof HttpError) return err(res, e.status, e.message);
      return err(res, 500, (e as Error).message);
    }
  });

  // ── F-47 Web 内置终端：WebSocket 升级（/ws/terminal?tid=&auth=）────────────
  // 鉴权走 query 参数（浏览器 WS 无法附带自定义 header），复用恒定时间比较。
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws/terminal') {
      socket.destroy();
      return;
    }
    // P0 安全加固：WS 不受 CORS 约束，跨站 WebSocket 劫持只能靠 Host/Origin 校验拦截
    if (!isAllowedHostHeader(req.headers.host) || !isAllowedOriginHeader(req.headers.origin as string | undefined)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (opts.authToken !== undefined) {
      const got = url.searchParams.get('auth') ?? parseAuthCookie(req);
      if (typeof got !== 'string' || !tokenMatches(opts.authToken, got)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    const tid = url.searchParams.get('tid') ?? '';
    wss.handleUpgrade(req, socket, head, (ws) => {
      const mgr = opts.terminal;
      if (!mgr) {
        ws.close(1011, 'terminal capability not configured');
        return;
      }
      mgr.attach(tid, ws);
      ws.on('message', (raw) => mgr.handleClientMessage(tid, String(raw)));
      ws.on('close', () => mgr.detach(tid, ws));
    });
  });

  return server;
}
