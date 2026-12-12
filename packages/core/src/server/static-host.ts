/**
 * Vue 构建产物静态托管（SPA fallback + F-53 预压缩 .gz，AC-53-5）。
 * 命中则写出响应并返回 true；未命中（无 webDistDir / 非 GET·HEAD / /api）返回 false。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/**
 * 安全加固：authToken 注入 index.html（P0 审计整改）。
 *
 * serve 形态默认要求 token 鉴权；为了让用户直接打开裸 URL（http://127.0.0.1:7902）
 * 也能用，装配时把 token 以 `<script>window.__DELTA_AUTH__=…</script>` 注入 index.html。
 * 安全性依赖两点（均在 http.ts 入口强制执行）：
 *  - Host 头校验（仅回环）——DNS 重绑定拿不到这份 HTML；
 *  - 浏览器同源策略——跨站页面无法读取该响应内容。
 * 返回 null 表示无 index.html 或未配置 token（不注入）。
 */
export function prepareIndexHtmlWithAuth(webDistDir: string | undefined, authToken: string | undefined): { raw: Buffer; gz: Buffer } | null {
  if (!webDistDir || !authToken) return null;
  const index = path.join(webDistDir, 'index.html');
  if (!fs.existsSync(index)) return null;
  const html = fs.readFileSync(index, 'utf8');
  const snippet = `<script>window.__DELTA_AUTH__=${JSON.stringify(authToken)}</script>`;
  // 插在 <head> 开标签之后（必须晚于 <!DOCTYPE html>，否则触发 quirks mode）；无 head 退化插 <html> 后
  let injected: string;
  const headMatch = /<head(\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length;
    injected = html.slice(0, at) + snippet + html.slice(at);
  } else {
    const htmlMatch = /<html(\s[^>]*)?>/i.exec(html);
    if (htmlMatch) {
      const at = htmlMatch.index + htmlMatch[0].length;
      injected = html.slice(0, at) + snippet + html.slice(at);
    } else {
      injected = snippet + html;
    }
  }
  const raw = Buffer.from(injected, 'utf8');
  return { raw, gz: gzipSync(raw) };
}

export function tryServeStatic(input: {
  webDistDir?: string;
  method: string;
  pathname: string;
  parts: string[];
  acceptEncoding: string;
  res: http.ServerResponse;
  /** prepareIndexHtmlWithAuth 的预制产物（存在则 index.html 一律走注入版，不再读盘/读 .gz） */
  indexHtmlWithAuth?: { raw: Buffer; gz: Buffer } | null;
}): boolean {
  const { webDistDir, method, pathname, parts, acceptEncoding, res, indexHtmlWithAuth } = input;
  if (!webDistDir || (method !== 'GET' && method !== 'HEAD') || parts[0]?.startsWith('api')) return false;

  const serveIndex = (): boolean => {
    if (indexHtmlWithAuth) {
      if (acceptEncoding.includes('gzip')) {
        res.writeHead(200, { 'content-type': MIME['.html']!, 'content-encoding': 'gzip', vary: 'Accept-Encoding' });
        res.end(indexHtmlWithAuth.gz);
      } else {
        res.writeHead(200, { 'content-type': MIME['.html']!, vary: 'Accept-Encoding' });
        res.end(indexHtmlWithAuth.raw);
      }
      return true;
    }
    const index = path.join(webDistDir, 'index.html');
    if (!fs.existsSync(index)) return false;
    const indexGz = `${index}.gz`;
    if (acceptEncoding.includes('gzip') && fs.existsSync(indexGz)) {
      res.writeHead(200, { 'content-type': MIME['.html']!, 'content-encoding': 'gzip', vary: 'Accept-Encoding' });
      fs.createReadStream(indexGz).pipe(res);
      return true;
    }
    res.writeHead(200, { 'content-type': MIME['.html']! });
    fs.createReadStream(index).pipe(res);
    return true;
  };

  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.resolve(webDistDir, rel);
  if (file.startsWith(path.resolve(webDistDir)) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    // index.html 直接命中也走注入版（authToken 场景必须拿到注入 token 的 HTML）
    if (path.basename(file) === 'index.html' && path.dirname(file) === path.resolve(webDistDir)) {
      return serveIndex();
    }
    const type = MIME[path.extname(file)] ?? 'application/octet-stream';
    const gzFile = `${file}.gz`;
    if (acceptEncoding.includes('gzip') && fs.existsSync(gzFile) && fs.statSync(gzFile).isFile()) {
      res.writeHead(200, { 'content-type': type, 'content-encoding': 'gzip', vary: 'Accept-Encoding' });
      fs.createReadStream(gzFile).pipe(res);
      return true;
    }
    res.writeHead(200, { 'content-type': type, vary: 'Accept-Encoding' });
    fs.createReadStream(file).pipe(res);
    return true;
  }
  return serveIndex();
}
