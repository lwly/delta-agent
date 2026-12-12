/**
 * 本地 server 鉴权 token 的前端承载。
 *
 * token 来源（优先级从高到低）：
 *  1. `?auth=<token>` 查询参数——桌面宿主 BrowserWindow 加载首页 / CLI serve 打印的带 token URL；
 *     读取后立即从地址栏清除（防误复制/进历史）
 *  2. `window.__DELTA_AUTH__`——serve 装配期注入 index.html（P0 安全加固，Jupyter 模式）；
 *     托管形态裸 URL 打开即可用
 *  3. `sessionStorage`——vite dev 跨端口形态（7901 的 index.html 不经 serve 注入），
 *     首次经带 token URL 捕获后刷新/导航不丢
 *
 *  token 供给：
 *  - fetch 请求 → `x-delta-auth` 请求头（client.ts request()）
 *  - EventSource / 下载链接 → `?auth=` 查询参数（EventSource 无法自定义请求头）
 *
 * 注意优先级顺序的正确性：serve 重启会换新 token，旧 sessionStorage 值必须让位于
 * 新鲜的 query/注入值，否则用户打开新 URL 仍拿旧 token 恒 401。
 */

declare global {
  interface Window {
    __DELTA_AUTH__?: string;
  }
}

const STORAGE_KEY = 'delta.auth';

let token = '';

/** sessionStorage 容错读写（非浏览器环境 / 隐私模式禁用时不影响 token 主链路） */
function storageRead(): string {
  try {
    return sessionStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function storageWrite(v: string): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, v);
  } catch {
    // 持久化失败仅影响 vite dev 形态的刷新体验，不阻断当次会话
  }
}

/** 应用启动时调用一次：按优先级解析 token 并持久化到 sessionStorage */
export function initAuthToken(): void {
  try {
    const q = new URLSearchParams(location.search).get('auth');
    if (q) {
      token = q;
      const u = new URL(location.href);
      u.searchParams.delete('auth');
      history.replaceState(null, '', u.toString());
    } else if (typeof window !== 'undefined' && window.__DELTA_AUTH__) {
      token = window.__DELTA_AUTH__;
    } else {
      token = storageRead();
    }
    if (token) storageWrite(token);
  } catch {
    token = '';
  }
}

/** fetch 用：鉴权请求头（未配置 token 时空对象） */
export function authHeaders(): Record<string, string> {
  return token ? { 'x-delta-auth': token } : {};
}

/** EventSource / 下载链接用：鉴权查询串（未配置 token 时空串） */
export function authQuery(): string {
  return token ? `?auth=${encodeURIComponent(token)}` : '';
}
