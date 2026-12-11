import { isIP, BlockList } from 'node:net';
import { promises as dnsPromises } from 'node:dns';
import { ok, fail, type AgentTool } from '../types.js';
import { wrapUntrusted } from '../../context/untrusted.js';

// ── web_fetch：SSRF 防护 ───────────────────────────────────────────────────

/**
 * 重定向最大跳数：redirect:'manual' 逐跳复验，超过即拒绝（防重定向循环/绕过）。
 */
const MAX_REDIRECTS = 5;

/**
 * P1-3：单跳请求超时（fetch 与 DNS 解析共用口径）。headless/cron 链路无外部 abort 信号，
 * 若无显式超时，工具可挂起到 undici 默认 ~300s，executeEach 需等全部 settle，本轮停滞。
 * 可用环境变量 DELTA_WEB_FETCH_TIMEOUT_MS 注入覆盖（单测提速用，毫秒）。
 */
const REQUEST_TIMEOUT_MS = 30_000;

function requestTimeoutMs(): number {
  const raw = process.env.DELTA_WEB_FETCH_TIMEOUT_MS;
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : REQUEST_TIMEOUT_MS;
}

/**
 * 给一个已挂起的 Promise 加显式超时（dns.lookup 无原生超时/信号参数）。
 * 超时以带 timeout 字样的错误 reject（调用方按 fail-closed 处理）；
 * 竞态后原 Promise 的 rejection 由 race 的 handler 消化，不会产生 unhandledRejection。
 *
 * 已知限制（W-P3-3）：超时后无法取消底层 dns.lookup（Node 无取消 API），
 * 底层查询会继续占用 libuv 线程池槽位直至自然结束；连续超时极端下可能级联
 * 使后续 DNS 解析也超时（fail-closed）。发生率低，暂不引入可中止解析器。
 */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * IPv6 禁用网段表（net.BlockList，Node 20 内置）。
 * IPv4 走 forbiddenV4 的逐段判定，IPv4-mapped IPv6 先归一化为 IPv4 再判定。
 */
const v6Forbidden = new BlockList();
v6Forbidden.addSubnet('::', 128, 'ipv6'); // 未指定地址
v6Forbidden.addSubnet('::1', 128, 'ipv6'); // loopback
v6Forbidden.addSubnet('fe80::', 10, 'ipv6'); // link-local
v6Forbidden.addSubnet('fc00::', 7, 'ipv6'); // ULA（唯一本地地址）
v6Forbidden.addSubnet('::ffff:0:0', 96, 'ipv6'); // IPv4-mapped 兜底（主路径先归一化）
v6Forbidden.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64（RFC 6052，译码后可指向内网 IPv4）

/** IPv4 禁用段逐段判定（含 IMDS 169.254.169.254）。 */
function forbiddenV4(ip: string): boolean {
  const p = ip.split('.').map((s) => Number.parseInt(s, 10));
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 未指定 + this-network
  if (a === 10) return true; // 10/8 私网
  if (a === 127) return true; // 127/8 loopback
  if (a === 169 && b === 254) return true; // 169.254/16 link-local（含 IMDS）
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 私网
  if (a === 192 && b === 168) return true; // 192.168/16 私网
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT（运营商城域网）
  return false;
}

/** `::ffff:127.0.0.1`（点分）与 `::ffff:7f00:1`（十六进制）→ 等价 IPv4 字面量。 */
function normalizeIpv4Mapped(address: string): string {
  const m = /^::ffff:(.+)$/i.exec(address);
  if (!m) return address;
  const tail = m[1]!;
  if (isIP(tail) === 4) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
  if (hex) {
    const hi = Number.parseInt(hex[1]!, 16);
    const lo = Number.parseInt(hex[2]!, 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return address;
}

/**
 * 判定一个地址是否禁用（loopback / link-local / 私网 / ULA / 元数据 /
 * 未指定地址 / IPv4-mapped 变体）。非 IP 字面量一律视为禁用（fail-closed）。
 */
export function isPrivateOrForbiddenIp(address: string): boolean {
  const ip = normalizeIpv4Mapped(address);
  const v = isIP(ip);
  if (v === 4) return forbiddenV4(ip);
  if (v === 6) return v6Forbidden.check(ip, 'ipv6');
  return true;
}

/**
 * 出站 URL 校验：协议必须是 http/https，且主机名必须解析为全部公网地址。
 * IP 字面量直接判定；域名经 dns.promises.lookup 取全部地址逐一校验
 * （任一地址落入禁用段即拒绝；解析失败 fail-closed）。
 *
 * 已知限制：本函数只做「校验时」解析，fetch 发起真实请求时会做第二次 DNS
 * 解析，理论上存在 DNS rebinding 窗口（按已解析 IP 固定连接的完整防护不在本次范围）。
 */
export async function assertPublicUrl(rawUrl: string | URL): Promise<URL> {
  let parsed: URL;
  try {
    parsed = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(rawUrl);
  } catch {
    throw new Error(`invalid url: ${String(rawUrl)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported protocol: ${parsed.protocol}`);
  }
  // URL.hostname 对 IPv6 字面量保留方括号，先剥掉
  const host = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '');
  if (isIP(host) !== 0) {
    if (isPrivateOrForbiddenIp(host)) {
      throw new Error(`forbidden address (SSRF blocked): ${host}`);
    }
    return parsed;
  }
  let addrs: Array<{ address: string; family: number }>;
  try {
    // P1-3：dns.lookup 无原生超时参数，显式 race 超时；超时同样按解析失败 fail-closed
    //（错误信息保留 timeout 字样便于辨识）
    addrs = await withTimeout(
      dnsPromises.lookup(host, { all: true, verbatim: true }),
      requestTimeoutMs(),
      `dns lookup ${host}`,
    );
  } catch (e) {
    throw new Error(`dns lookup failed (fail-closed): ${host} (${(e as Error).message})`);
  }
  if (addrs.length === 0) {
    throw new Error(`dns lookup returned no addresses (fail-closed): ${host}`);
  }
  for (const { address } of addrs) {
    if (isPrivateOrForbiddenIp(address)) {
      throw new Error(`host resolves to forbidden address (SSRF blocked): ${host} → ${address}`);
    }
  }
  return parsed;
}

// ── web_fetch ──────────────────────────────────────────────────────────────

/** 响应体大小上限（字节）：超限即停止读取并截断，防止超大响应全量入内存（P2 内存防护） */
const MAX_BODY_BYTES = 1_000_000;

/**
 * 带上限读取响应体为 UTF-8 文本：逐 chunk 累计字节，超过 maxBytes 即 cancel 流并
 * 返回已读部分（附加截断标记）。无流 Response（body 为 null，如测试 mock）退回 res.text()。
 */
async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (bytes >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        return `${text}\n...[body too large, truncated at ${maxBytes} bytes]`;
      }
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

/** Very small HTML -> text conversion (M1 scope; markdown conversion in M2+). */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/(p|div|h[1-6]|li|tr|br|pre)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const webFetchTool: AgentTool = {
  name: 'web_fetch',
  description: '通过 HTTP(S) 抓取网页并返回其文本内容。',
  schema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
    },
    required: ['url'],
  },
  danger: 'safe',
  async execute(args, ctx) {
    const url = String(args.url ?? '');
    let current: URL;
    try {
      current = await assertPublicUrl(url);
    } catch (e) {
      return fail(String((e as Error).message));
    }
    try {
      let hops = 0;
      for (;;) {
        // B1：redirect:'manual' + 逐跳复验 —— 每次 3xx 解析 Location 后对目标
        // 重跑同一套 assertPublicUrl 校验，最终对通过校验的地址再发起真实请求
        // P1-3：每跳独立超时（headless/cron 无外部 abort 时防止挂起到 undici 默认 ~300s）；
        // AbortSignal.any 特性探测与 llm/sse.ts 同款，退化时仅挂外部信号
        //（W-P2-1：engines 已声明 node>=20.3，AbortSignal.any 全量可用，退化分支仅为防御）
        const timeoutSignal = AbortSignal.timeout(requestTimeoutMs());
        const signal =
          typeof AbortSignal.any === 'function'
            ? AbortSignal.any([ctx.signal, timeoutSignal])
            : ctx.signal;
        const res = await fetch(current, {
          signal,
          redirect: 'manual',
          headers: { 'user-agent': 'delta-agent/0.1' },
        });
        if (res.status >= 300 && res.status <= 399) {
          // 先释放 3xx 响应体再复验 Location
          await res.body?.cancel().catch(() => undefined);
          const location = res.headers.get('location');
          if (!location) return fail(`http ${res.status}: redirect without location`);
          hops++;
          if (hops > MAX_REDIRECTS) return fail(`too many redirects (> ${MAX_REDIRECTS})`);
          try {
            current = await assertPublicUrl(new URL(location, current));
          } catch (e) {
            return fail(`redirect blocked: ${(e as Error).message}`);
          }
          continue;
        }
        const contentType = res.headers.get('content-type') ?? '';
        // P2：响应体带上限读取，防止超大页面全量入内存（无流 Response/测试 mock 兜底 res.text()）
        const text = await readBodyCapped(res, MAX_BODY_BYTES);
        if (!res.ok) {
          // P2-2：非 2xx 错误页正文同样是外部内容，必须与成功路径同口径 untrusted 包裹，
          // 否则 500 页面内嵌的注入文本会绕过 F-44 直接回灌模型（提示词注入入口）。
          // 错误页只需诊断信息，截断 500 字符（成功路径正文上限 15k 字符，见下方 capped）。
          return fail(`http ${res.status}: ${wrapUntrusted(text.slice(0, 500), current.href)}`);
        }
        const body = contentType.includes('html') ? htmlToText(text) : text;
        // E-3：抓取正文截断收紧（30k → 15k 字符），降低回灌上下文的 token 体积
        const capped = body.length > 15_000 ? body.slice(0, 15_000) + '\n...[truncated]' : body;
        // F-44：抓取正文为外部内容，统一 untrusted 包裹（提示词注入防护基线）
        return ok(`[${res.status} ${contentType}]\n${wrapUntrusted(capped, current.href)}`);
      }
    } catch (e) {
      return fail(String((e as Error).message));
    }
  },
};

// ── todo_write ─────────────────────────────────────────────────────────────

export const todoWriteTool: AgentTool = {
  name: 'todo_write',
  description:
    '维护当前任务的待办清单。每次传入完整列表；状态：pending/in_progress/done。',
  schema: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  danger: 'safe',
  async execute(args, ctx) {
    const todos = args.todos;
    if (!Array.isArray(todos)) return fail('todos must be an array');
    ctx.todos.length = 0;
    for (const t of todos as Array<{ content: string; status: string }>) {
      const status = t.status === 'done' || t.status === 'in_progress' ? t.status : 'pending';
      ctx.todos.push({ content: String(t.content), status });
    }
    const lines = ctx.todos.map((t) => `- [${t.status === 'done' ? 'x' : ' '}] (${t.status}) ${t.content}`);
    return ok(lines.join('\n'));
  },
};

// ── ask_user ───────────────────────────────────────────────────────────────

export const askUserTool: AgentTool = {
  name: 'ask_user',
  description: '向用户提出澄清性问题并阻塞等待回答。请节制使用。',
  schema: {
    type: 'object',
    properties: {
      question: { type: 'string' },
      options: { type: 'array', items: { type: 'string' } },
    },
    required: ['question'],
  },
  danger: 'safe',
  async execute(args, ctx) {
    const question = String(args.question ?? '');
    if (!question) return fail('question is empty');
    const options = Array.isArray(args.options) ? (args.options as string[]).map(String) : undefined;
    try {
      const answer = await ctx.askUser(question, options);
      return ok(answer);
    } catch (e) {
      return fail(`ask_user failed: ${(e as Error).message}`);
    }
  },
};
