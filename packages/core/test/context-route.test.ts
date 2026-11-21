/**
 * F-60 上下文用量路由 —— 单测（docs/design-f60-context-panel.md §7 T02 验收）：
 * - 路由声明字段（auth token / permission read，对齐 sessions 只读路由口径）
 * - handler：200 snake_case 结构（categories 恒 5 项）/ 404（session not found）
 * - hub.getContextBreakdown memo：同输入命中返回同一结果对象；输入变化（新增消息）自然失效
 * - window_fallback：引擎未提供 windowTokens → 回落 DEFAULT_WINDOW_TOKENS 并标注
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { ChatMessage, ChatRequest, StreamEvent } from '@delta/shared';
import type { LLMProvider } from '@delta/shared';
import { SessionService } from '../src/session/service.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { SessionHub } from '../src/server/hub.js';
import { createWebServer } from '../src/server/http.js';
import { appendContextBuiltinRoutes } from '../src/server/builtin-routes/context.js';
import { DEFAULT_WINDOW_TOKENS } from '../src/context/breakdown.js';
import type { BuiltinHttpRouteContext } from '../src/server/builtin-routes/types.js';

class NoopProvider implements LLMProvider {
  readonly id = 'noop';
  async *chat(_req: ChatRequest): AsyncIterable<StreamEvent> {
    yield { type: 'done' };
  }
  estimateTokens(messages: ChatMessage[]): number {
    return messages.length;
  }
}

let tmp = '';
let server: ReturnType<typeof createWebServer>;
let base = '';
let service: SessionService;
let hub: SessionHub;

function startServer(opts: { windowTokens?: number; resolveWindowTokens?: () => number } = {}): Promise<void> {
  return new Promise((resolve) => {
    service = new SessionService(path.join(tmp, 'db.sqlite'));
    const project = service.ensureProject(tmp);
    service.createSession(project.id, { title: 'F-60 路由冒烟' });
    hub = new SessionHub({
      service,
      registry: new ToolRegistry(),
      resolveProvider: async () => new NoopProvider(),
      ...(opts.windowTokens !== undefined ? { windowTokens: opts.windowTokens } : {}),
      ...(opts.resolveWindowTokens ? { resolveWindowTokens: opts.resolveWindowTokens } : {}),
    });
    server = createWebServer({ service, hub, port: 0 });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      resolve();
    });
  });
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'f60-context-route-'));
});

afterEach(async () => {
  // 路由声明字段用例不启动 server / service（仅静态断言），清理需判空
  server?.close();
  service?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const api = async (p: string) => {
  const res = await fetch(`${base}${p}`);
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
};

describe('F-60 路由声明字段', () => {
  it('auth token / permission read / pattern 对齐 sessions 只读路由口径', () => {
    const routeTable: import('../src/server/routes.js').RouteDef[] = [];
    const ctx = {
      opts: {},
      service,
      hub,
      json: () => undefined,
      err: () => undefined,
    } as unknown as BuiltinHttpRouteContext;
    appendContextBuiltinRoutes(routeTable, ctx);
    expect(routeTable).toHaveLength(1);
    expect(routeTable[0]!.method).toBe('GET');
    expect(routeTable[0]!.pattern).toBe('api/sessions/:id/context');
    expect(routeTable[0]!.auth).toBe('token');
    expect(routeTable[0]!.permission).toBe('read');
  });
});

describe('F-60 GET /api/sessions/:id/context', () => {
  it('上下文窗口解析器更新后返回新的最大值', async () => {
    let windowTokens = 300_000;
    await startServer({ resolveWindowTokens: () => windowTokens });
    const sessionId = service.listSessions(service.listProjects()[0]!.id)[0]!.id;

    expect((await api(`/api/sessions/${sessionId}/context`)).json.window_tokens).toBe(300_000);
    windowTokens = 1_000_000;
    expect((await api(`/api/sessions/${sessionId}/context`)).json.window_tokens).toBe(1_000_000);
  });

  it('200：snake_case 字段 + categories 恒 5 项 + used_tokens = 各类之和', async () => {
    await startServer({ windowTokens: 100_000 });
    const sessionId = service.listSessions(service.listProjects()[0]!.id)[0]!.id;
    service.appendMessage(sessionId, { role: 'user', content: 'a'.repeat(60) });

    const r = await api(`/api/sessions/${sessionId}/context`);
    expect(r.status).toBe(200);
    expect(r.json.window_tokens).toBe(100_000);
    expect(r.json.window_fallback).toBe(false);
    expect(typeof r.json.pct).toBe('number');
    expect(typeof r.json.updated_at).toBe('string');
    const categories = r.json.categories as Array<{
      id: string;
      label: string;
      tokens: number;
      pct: number;
      items: unknown[];
    }>;
    expect(categories.map((c) => c.id)).toEqual([
      'prompt_layers',
      'tools_subagents',
      'messages',
      'connectors_mcp',
      'skills',
    ]);
    expect(categories.every((c) => typeof c.label === 'string' && c.label.length > 0)).toBe(true);
    // messages 类有内容且明细恒为空数组（PRD 非目标：不做逐条消息）
    const messages = categories.find((c) => c.id === 'messages')!;
    expect(messages.tokens).toBeGreaterThan(0);
    expect(messages.items).toEqual([]);
    // 内置工具注册表非空 → tools_subagents 类非 0
    expect((categories.find((c) => c.id === 'tools_subagents')!).tokens).toBeGreaterThan(0);
    expect(r.json.used_tokens).toBe(categories.reduce((s, c) => s + c.tokens, 0));
    expect(r.json.pct).toBeCloseTo(((r.json.used_tokens as number) / 100_000) * 100, 1);
  });

  it('404：session not found（对齐 sessions 只读路由口径）', async () => {
    await startServer();
    const r = await api('/api/sessions/no-such-session/context');
    expect(r.status).toBe(404);
    expect(r.json.error).toBe('session not found');
  });

  it('windowTokens 未注入 → 回落 DEFAULT_WINDOW_TOKENS 并置 window_fallback', async () => {
    await startServer();
    const sessionId = service.listSessions(service.listProjects()[0]!.id)[0]!.id;
    const r = await api(`/api/sessions/${sessionId}/context`);
    expect(r.status).toBe(200);
    expect(r.json.window_tokens).toBe(DEFAULT_WINDOW_TOKENS);
    expect(r.json.window_fallback).toBe(true);
  });
});

describe('F-60 hub.getContextBreakdown memo（§4.3 轻量缓存）', () => {
  it('同输入重复调用命中 memo（同一结果对象）；新增消息后 key 变化重新计算', async () => {
    await startServer({ windowTokens: 100_000 });
    const sessionId = service.listSessions(service.listProjects()[0]!.id)[0]!.id;
    service.appendMessage(sessionId, { role: 'user', content: '第一条消息' });

    const first = await hub.getContextBreakdown(sessionId);
    const second = await hub.getContextBreakdown(sessionId);
    expect(second).toBe(first); // memo 命中：同一对象，updated_at 不变
    expect(second.used_tokens).toBe(first.used_tokens);

    service.appendMessage(sessionId, { role: 'user', content: '第二条明显更长的消息内容'.repeat(20) });
    const third = await hub.getContextBreakdown(sessionId);
    expect(third).not.toBe(first); // 输入变化 → key 失效 → 重新计算
    expect(third.used_tokens).toBeGreaterThan(first.used_tokens);
    expect(third.updated_at).not.toBe(first.updated_at);
  });
});
