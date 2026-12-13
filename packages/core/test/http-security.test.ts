/**
 * P0 安全加固测试（审计整改）：
 *  - Host 头非回环 → 403（DNS 重绑定防线，含静态资源——index.html 注入 token 不可外泄）
 *  - Origin 非回环 → 403；回环 Origin / 无 Origin 放行
 *  - 非空 body 强制 content-type: application/json → 否则 415
 *  - JSON 解析失败 → 400（原静默 {} 会让畸形请求当空参数执行）
 *  - body 超限 → 413
 *  - authToken 模式：无 token 401、x-delta-auth / ?auth= 放行、index.html 注入 window.__DELTA_AUTH__
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { SessionService } from '../src/session/service.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { SessionHub, createWebServer } from '../src/server/index.js';

let tmp = '';
let service: SessionService;
let server: ReturnType<typeof createWebServer>;
let base = '';

const start = async (opts: Record<string, unknown> = {}) => {
  service = new SessionService(path.join(tmp, 'db.sqlite'));
  const hub = new SessionHub({
    service,
    registry: new ToolRegistry(),
    resolveProvider: async () => {
      throw new Error('no provider in security tests');
    },
  });
  server = createWebServer({ service, hub, port: 0, ...opts });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
};

/** 原始 http.request（undici fetch 会覆盖 host 头且自动解压 gzip，伪造/编码断言必须走底层） */
const raw = (p: string, headers: Record<string, string>): Promise<{ status: number; body: Buffer }> =>
  new Promise((resolve, reject) => {
    const u = new URL(`${base}${p}`);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'yz-httpsec-'));
});

afterEach(async () => {
  server.close();
  service.close();
});

describe('Host / Origin 回环校验', () => {
  it('Host 为攻击者域（DNS 重绑定场景）→ 403', async () => {
    await start();
    const r = await raw('/api/projects', { host: 'evil.example.com' });
    expect(r.status).toBe(403);
  });

  it('Host 为攻击者域时静态资源同样 403（index.html 注入 token 不可经重绑定外泄）', async () => {
    const webDist = path.join(tmp, 'web');
    await fs.mkdir(webDist);
    await fs.writeFile(path.join(webDist, 'index.html'), '<html><head></head><body>x</body></html>');
    await start({ webDistDir: webDist, authToken: 'tok-secret' });
    const r = await raw('/', { host: 'evil.example.com:7902' });
    expect(r.status).toBe(403);
    expect(r.body.toString('utf8')).not.toContain('tok-secret');
  });

  it('Host 回环（127.0.0.1 / localhost，含端口）→ 放行', async () => {
    await start();
    const r = await fetch(`${base}/api/projects`, { headers: { host: 'localhost:7902' } });
    expect(r.status).toBe(200);
  });

  it('Origin 为攻击者域 → 403', async () => {
    await start();
    const r = await fetch(`${base}/api/projects`, { headers: { origin: 'https://evil.example.com' } });
    expect(r.status).toBe(403);
  });

  it("Origin 为 'null'（沙箱 iframe 可伪造）→ 403", async () => {
    await start();
    const r = await fetch(`${base}/api/projects`, { headers: { origin: 'null' } });
    expect(r.status).toBe(403);
  });

  it('Origin 回环（同源页面 / vite dev 跨端口）→ 放行', async () => {
    await start();
    const r = await fetch(`${base}/api/projects`, { headers: { origin: 'http://localhost:7901' } });
    expect(r.status).toBe(200);
  });

  it('无 Origin（curl / node fetch 等非浏览器客户端）→ 放行', async () => {
    await start();
    const r = await fetch(`${base}/api/projects`);
    expect(r.status).toBe(200);
  });
});

describe('readBody 加固', () => {
  const post = (headers: Record<string, string>, body: string) =>
    fetch(`${base}/api/projects`, { method: 'POST', headers, body });

  it('text/plain 表单 POST（simple request，CSRF 形态）→ 415', async () => {
    await start();
    const r = await post({ 'content-type': 'text/plain' }, '{"root":"/tmp/x"}');
    expect(r.status).toBe(415);
  });

  it('无 content-type 的非空 body → 415', async () => {
    await start();
    const r = await post({}, '{"root":"/tmp/x"}');
    expect(r.status).toBe(415);
  });

  it('application/json 但 JSON 畸形 → 400（不再静默回落 {}）', async () => {
    await start();
    const r = await post({ 'content-type': 'application/json' }, '{broken json');
    expect(r.status).toBe(400);
  });

  it('空 body 无 content-type → 不拦截（{} 语义不变）', async () => {
    await start();
    // POST /api/projects 空 body 走业务校验（缺 root → 400 业务错误而非 415）
    const r = await fetch(`${base}/api/projects`, { method: 'POST' });
    expect(r.status).not.toBe(415);
  });

  it('body 超限 → 413', async () => {
    await start({ maxBodyBytes: 64 });
    const big = JSON.stringify({ root: '/tmp/' + 'x'.repeat(200) });
    const r = await post({ 'content-type': 'application/json' }, big);
    expect(r.status).toBe(413);
  });

  it('正常 JSON POST 不受影响', async () => {
    await start();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yz-sec-proj-'));
    const r = await post({ 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ root: dir }));
    expect(r.status).toBe(200);
  });
});

describe('authToken 鉴权（serve 默认开启）', () => {
  it('无 token → /api 401；x-delta-auth 正确 → 放行', async () => {
    await start({ authToken: 'tok-abc' });
    const noAuth = await fetch(`${base}/api/projects`);
    expect(noAuth.status).toBe(401);
    const withAuth = await fetch(`${base}/api/projects`, { headers: { 'x-delta-auth': 'tok-abc' } });
    expect(withAuth.status).toBe(200);
  });

  it('?auth= 查询参数（EventSource / 浏览器直接打开）→ 放行', async () => {
    await start({ authToken: 'tok-abc' });
    const r = await fetch(`${base}/api/projects?auth=tok-abc`);
    expect(r.status).toBe(200);
  });

  it('错误 token → 401', async () => {
    await start({ authToken: 'tok-abc' });
    const r = await fetch(`${base}/api/projects`, { headers: { 'x-delta-auth': 'tok-wrong' } });
    expect(r.status).toBe(401);
  });

  it('P3：首个鉴权 API 响应下发 HttpOnly cookie，后续仅凭 cookie 放行', async () => {
    await start({ authToken: 'tok-abc' });
    // 首次经 header 鉴权 → 响应携带 Set-Cookie（HttpOnly + SameSite=Strict）
    const first = await fetch(`${base}/api/projects`, { headers: { 'x-delta-auth': 'tok-abc' } });
    expect(first.status).toBe(200);
    const setCookie = first.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('delta_auth=tok-abc');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    // 后续请求不带 header/query、仅带 cookie → 放行
    const second = await fetch(`${base}/api/projects`, { headers: { cookie: 'delta_auth=tok-abc' } });
    expect(second.status).toBe(200);
    // 错误 cookie → 401
    const wrong = await fetch(`${base}/api/projects`, { headers: { cookie: 'delta_auth=tok-wrong' } });
    expect(wrong.status).toBe(401);
  });

  it('P3：index.html 响应同时下发 cookie（SSE bootstrap 次序无关）', async () => {
    const webDist = path.join(tmp, 'web');
    await fs.mkdir(webDist);
    await fs.writeFile(path.join(webDist, 'index.html'), '<!DOCTYPE html><html><head></head><body>x</body></html>');
    await start({ webDistDir: webDist, authToken: 'tok-idx' });
    const r = await fetch(`${base}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get('set-cookie') ?? '').toContain('delta_auth=tok-idx');
  });

  it('index.html 注入 window.__DELTA_AUTH__（裸 URL 打开即可用）', async () => {
    const webDist = path.join(tmp, 'web');
    await fs.mkdir(webDist);
    await fs.writeFile(path.join(webDist, 'index.html'), '<!DOCTYPE html><html><head><title>t</title></head><body>x</body></html>');
    await start({ webDistDir: webDist, authToken: 'tok-inject' });
    const r = await fetch(`${base}/`);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain('window.__DELTA_AUTH__="tok-inject"');
    // 注入位置必须在 <head> 内（不破坏 doctype / quirks mode）
    expect(html.indexOf('window.__DELTA_AUTH__')).toBeGreaterThan(html.indexOf('<head>'));
    expect(html.indexOf('window.__DELTA_AUTH__')).toBeLessThan(html.indexOf('</head>'));
  });

  it('gzip 接受时注入版同样生效（content-encoding: gzip）', async () => {
    const webDist = path.join(tmp, 'web');
    await fs.mkdir(webDist);
    await fs.writeFile(path.join(webDist, 'index.html'), '<!DOCTYPE html><html><head></head><body>x</body></html>');
    await start({ webDistDir: webDist, authToken: 'tok-gz' });
    const r = await raw('/', { 'accept-encoding': 'gzip' });
    expect(r.status).toBe(200);
    const html = gunzipSync(r.body).toString('utf8');
    expect(html).toContain('window.__DELTA_AUTH__="tok-gz"');
  });

  it('无 authToken 时 index.html 原样托管（不注入）', async () => {
    const webDist = path.join(tmp, 'web');
    await fs.mkdir(webDist);
    await fs.writeFile(path.join(webDist, 'index.html'), '<!DOCTYPE html><html><head></head><body>x</body></html>');
    await start({ webDistDir: webDist });
    const r = await fetch(`${base}/`);
    expect(await r.text()).not.toContain('__DELTA_AUTH__');
  });
});
