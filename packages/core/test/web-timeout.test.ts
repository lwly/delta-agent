/**
 * P1-3 —— web_fetch 超时防护单测（fetch 与 dns.lookup 显式超时）。
 *
 * 背景：headless/cron 链路无外部 abort 信号，若 fetch/dns.lookup 只挂 ctx.signal，
 * 工具可挂起到 undici 默认 ~300s，executeEach 需等全部 settle，本轮停滞。
 *
 * 测试通过 DELTA_WEB_FETCH_TIMEOUT_MS 注入短超时（~120ms 真实定时器），
 * 避免等待 30s 默认值；fetch/dns 均 mock 挂起，不触网。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as dnsPromises } from 'node:dns';
import type { ToolContext } from '../src/tools/types.js';
import { assertPublicUrl, webFetchTool } from '../src/tools/builtin/web.js';

const SHORT_TIMEOUT_MS = '120';

function makeCtx(): ToolContext {
  return {
    projectRoot: process.cwd(),
    signal: new AbortController().signal,
    confirm: async () => ({ kind: 'allow' }),
    askUser: async (q) => q,
    todos: [],
  };
}

describe('web_fetch 超时（P1-3）', () => {
  beforeEach(() => {
    process.env.DELTA_WEB_FETCH_TIMEOUT_MS = SHORT_TIMEOUT_MS;
    // 域名一律 mock 解析到公网 IP（DNS 挂起用例单独覆盖）
    vi.spyOn(dnsPromises, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);
  });

  afterEach(() => {
    delete process.env.DELTA_WEB_FETCH_TIMEOUT_MS;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fetch 挂起 → 按注入超时返回 fail 且错误信息含 timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> =>
          new Promise((_resolve, reject) => {
            // 挂起直到外部 abort（模拟慢速/挂死的服务端），超时由注入的 AbortSignal.timeout 触发
            const signal = init?.signal;
            if (signal) {
              signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
                once: true,
              });
            }
          }),
      ),
    );
    const r = await webFetchTool.execute({ url: 'https://example.com/hang' }, makeCtx());
    expect(r.ok).toBe(false);
    expect(r.content).toContain('timeout');
  });

  it('dns.lookup 挂起 → fail-closed 拒绝且错误信息含 timeout', async () => {
    vi.spyOn(dnsPromises, 'lookup').mockImplementation(
      () => new Promise(() => undefined) as never, // 永不 settle
    );
    // 超时被转为常规校验失败（fail-closed），且错误信息保留 timeout 字样便于辨识
    await expect(assertPublicUrl('https://hang-dns.example.com/')).rejects.toThrow(
      /dns lookup failed \(fail-closed\)[\s\S]*timeout/,
    );
  });

  // 补测：外部 ctx.signal 先于注入超时触发（用户中止）→ 按 abort 语义失败，
  // 错误信息不含 timeout（区分用户中止与请求超时两种失败原因）。
  it('ctx.signal 用户中止先于超时触发 → abort 语义失败且不含 timeout', async () => {
    process.env.DELTA_WEB_FETCH_TIMEOUT_MS = '5000'; // 超时远晚于中止，确保走 abort 分支
    const ac = new AbortController();
    ac.abort(new Error('aborted by user'));
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
          const signal = init?.signal as AbortSignal;
          if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
          return new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
              once: true,
            }),
          );
        },
      ),
    );
    const r = await webFetchTool.execute({ url: 'https://example.com/user-cancel' }, {
      ...makeCtx(),
      signal: ac.signal,
    });
    expect(r.ok).toBe(false);
    expect(r.content).toContain('aborted');
    expect(r.content).not.toContain('timeout');
  });
});
