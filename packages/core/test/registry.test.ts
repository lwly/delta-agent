import { describe, expect, it, beforeEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { ConfirmDecision, ConfirmRequest, ToolCall } from '@delta/shared';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolContext } from '../src/tools/types.js';

let tmpRoot = '';

function makeCtx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    projectRoot: tmpRoot,
    signal: new AbortController().signal,
    confirm: async () => ({ kind: 'allow' }),
    askUser: async (q) => q,
    todos: [],
    ...over,
  };
}

const call = (name: string, args: Record<string, unknown>): ToolCall => ({
  id: `c_${name}_${Math.random().toString(36).slice(2, 6)}`,
  name,
  argsJson: JSON.stringify(args),
  args,
});

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yz-registry-'));
});

describe('ToolRegistry', () => {
  it('registers the 19 builtin tools', () => {
    const reg = new ToolRegistry();
    expect(reg.names().sort()).toEqual(
      [
        'ask_user', 'edit_file', 'glob_search', 'grep_search', 'list_dir',
        'read_file', 'run_command', 'run_tests', 'task_output', 'todo_write', 'web_fetch', 'write_file',
        'load_skill', 'unload_skill',
        'save_memory', 'recall_memory',
        'task',
        'dispatch_task', 'task_status',
      ].sort(),
    );
  });

  it('returns unknown_tool for missing tools', async () => {
    const reg = new ToolRegistry();
    const results = await reg.executeAll([call('nope', {})], makeCtx());
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.error).toBe('unknown_tool');
  });

  it('validates args against schema', async () => {
    const reg = new ToolRegistry();
    const results = await reg.executeAll([call('read_file', { offset: 1 })], makeCtx());
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.error).toBe('invalid_args');
  });

  it('preserves result order for parallel calls', async () => {
    const reg = new ToolRegistry();
    await fs.writeFile(path.join(tmpRoot, 'x.ts'), 'const a = 1;');
    const results = await reg.executeAll(
      [call('list_dir', {}), call('read_file', { path: 'x.ts' }), call('glob_search', { pattern: '*.ts' })],
      makeCtx(),
    );
    expect(results.map((r) => r.ok)).toEqual([true, true, true]);
    expect(results[1]!.content).toContain('const a = 1;');
  });

  it('runs read tools concurrently (wall time < serial sum)', async () => {
    const reg = new ToolRegistry();
    const slow = {
      name: 'slow_read',
      description: 'test tool that sleeps',
      schema: { type: 'object', properties: { ms: { type: 'number' } } } as Record<string, unknown>,
      danger: 'safe' as const,
      execute: async (args: Record<string, unknown>) => {
        await new Promise((r) => setTimeout(r, Number(args.ms ?? 50)));
        return { callId: '', name: 'slow_read', ok: true, content: 'done' };
      },
    };
    reg.register(slow);
    const t0 = Date.now();
    // 4 × 50ms sleeps: concurrent ≈ 50-150ms, serial would be ≥ 200ms
    await reg.executeAll(
      Array.from({ length: 4 }, () => call('slow_read', { ms: 50 })),
      makeCtx(),
    );
    expect(Date.now() - t0).toBeLessThan(190);
  });

  it('serializes same-file writes but different files run parallel', async () => {
    const reg = new ToolRegistry();
    const real = reg.get('write_file')!;
    const orig = real.execute.bind(real);
    let inFlight = 0;
    let maxInFlight = 0;
    real.execute = async (args, ctx) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 30));
        return await orig(args, ctx);
      } finally {
        inFlight--;
      }
    };

    // two writes to the SAME file must serialize
    await reg.executeAll(
      [call('write_file', { path: 'same.txt', content: '1' }), call('write_file', { path: 'same.txt', content: '2' })],
      makeCtx(),
    );
    expect(maxInFlight).toBe(1);

    // writes to different files may overlap
    maxInFlight = 0;
    await reg.executeAll(
      [call('write_file', { path: 'a.txt', content: '1' }), call('write_file', { path: 'b.txt', content: '2' })],
      makeCtx(),
    );
    expect(maxInFlight).toBe(2);
  });

  it('asks for confirmation on danger tools and honors rejection', async () => {
    const reg = new ToolRegistry();
    const seen: ConfirmRequest[] = [];
    const results = await reg.executeAll(
      [call('write_file', { path: 'a.txt', content: 'hi' })],
      makeCtx({
        confirm: async (req) => {
          seen.push(req);
          return { kind: 'reject', reason: '不要写这个文件' };
        },
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.tool).toBe('write_file');
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.error).toBe('rejected_by_user');
    await expect(fs.access(path.join(tmpRoot, 'a.txt'))).rejects.toThrow();
  });

  it('applies edited args from the confirm decision', async () => {
    const reg = new ToolRegistry();
    const results = await reg.executeAll(
      [call('write_file', { path: 'a.txt', content: 'original' })],
      makeCtx({
        confirm: async () => ({ kind: 'edit', args: { path: 'b.txt', content: 'edited' } }),
      }),
    );
    expect(results[0]!.ok).toBe(true);
    const content = await fs.readFile(path.join(tmpRoot, 'b.txt'), 'utf8');
    expect(content).toBe('edited');
  });

  it('safe tools run without confirmation', async () => {
    const reg = new ToolRegistry();
    let confirmCalls = 0;
    const results = await reg.executeAll(
      [call('list_dir', {})],
      makeCtx({ confirm: async () => { confirmCalls++; return { kind: 'allow' }; } }),
    );
    expect(confirmCalls).toBe(0);
    expect(results[0]!.ok).toBe(true);
  });

  it('sandbox-blocks path escapes inside safe tools', async () => {
    const reg = new ToolRegistry();
    const results = await reg.executeAll([call('read_file', { path: '../secret' })], makeCtx());
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.content).toContain('sandbox');
  });

  it('edit_file requires unique old_string match', async () => {
    const reg = new ToolRegistry();
    await fs.writeFile(path.join(tmpRoot, 'dup.txt'), 'aaa bbb aaa');
    const results = await reg.executeAll(
      [call('edit_file', { path: 'dup.txt', old_string: 'aaa', new_string: 'c' })],
      makeCtx(),
    );
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.content).toContain('2 times');
  });

  it('todo_write maintains the shared todo list', async () => {
    const reg = new ToolRegistry();
    const todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'done' }> = [];
    const results = await reg.executeAll(
      [call('todo_write', { todos: [{ content: 'step1', status: 'done' }, { content: 'step2', status: 'in_progress' }] })],
      makeCtx({ todos }),
    );
    expect(results[0]!.ok).toBe(true);
    expect(todos).toHaveLength(2);
    expect(todos[0]!.status).toBe('done');
  });
});

// ── executeEach：流式上报（问题3修复）────────────────────────────────────────

import { ok } from '../src/tools/types.js';

function probe(
  name: string,
  ms: number,
  onDone?: () => void,
): Parameters<ToolRegistry['register']>[0] {
  return {
    name,
    description: `probe tool (${ms}ms)`,
    schema: { type: 'object' } as Record<string, unknown>,
    danger: 'safe',
    execute: async () => {
      await new Promise((r) => setTimeout(r, ms));
      onDone?.();
      return ok(`${name} done`);
    },
  };
}

describe('ToolRegistry.executeEach (流式上报)', () => {
  it('谁先完成先产出，且 callId/name 已回填', async () => {
    const reg = new ToolRegistry();
    let slowSettled = false;
    reg.register(probe('slow_probe', 250, () => (slowSettled = true)));
    reg.register(probe('fast_probe', 20));

    const seen: Array<{ content: string; slowSettledAtYield: boolean }> = [];
    for await (const { call: c, result } of reg.executeEach(
      [call('slow_probe', {}), call('fast_probe', {})],
      makeCtx(),
    )) {
      seen.push({ content: result.content, slowSettledAtYield: slowSettled });
      expect(result.callId).toBe(c.id);
      expect(result.name).toBe(c.name);
    }
    // fast 先完成先上报；上报时 slow 尚未完成（一个挂住不再阻塞其余结果）
    expect(seen.map((s) => s.content)).toEqual(['fast_probe done', 'slow_probe done']);
    expect(seen[0]!.slowSettledAtYield).toBe(false);
    expect(seen[1]!.slowSettledAtYield).toBe(true);
  });

  it('工具抛异常 → 转为错误结果按完成顺序产出', async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: 'crash_probe',
      description: 'always throws',
      schema: { type: 'object' } as Record<string, unknown>,
      danger: 'safe',
      execute: async () => {
        throw new Error('boom');
      },
    });
    const out: Array<{ name: string; ok: boolean }> = [];
    for await (const { call: c, result } of reg.executeEach([call('crash_probe', {})], makeCtx())) {
      expect(result.callId).toBe(c.id);
      out.push({ name: result.name, ok: result.ok });
      expect(result.content).toContain('crash_probe crashed: boom');
    }
    expect(out).toEqual([{ name: 'crash_probe', ok: false }]);
  });

  it('空调用列表直接结束', async () => {
    const reg = new ToolRegistry();
    const out: unknown[] = [];
    for await (const item of reg.executeEach([], makeCtx())) out.push(item);
    expect(out).toHaveLength(0);
  });
});

// ── B2：run_command 排队分支拒绝冒泡 ─────────────────────────────────────────

describe('ToolRegistry.runWithCmdSlot (B2 排队拒绝)', () => {
  it('占满 CMD_CONCURRENCY 槽位后，排队的任务抛错 → executeAll 返回错误结果而非悬挂', async () => {
    const reg = new ToolRegistry();
    const tool = reg.get('run_command')!;
    const orig = tool.execute;
    let n = 0;
    const gates: Array<() => void> = [];
    tool.execute = async () => {
      // 前两个调用占满 CMD_CONCURRENCY=2 个槽位（由闸门控制），第三个从队列进入后抛错
      if (n++ < 2) {
        await new Promise<void>((r) => gates.push(r));
        return ok('ok');
      }
      throw new Error('queued crash');
    };

    try {
      const p = reg.executeAll(
        [
          call('run_command', { command: 'sleep 30' }),
          call('run_command', { command: 'sleep 30' }),
          call('run_command', { command: 'echo third' }),
        ],
        makeCtx(),
      );
      // 前两个占满槽位
      await vi.waitFor(() => expect(gates).toHaveLength(2));
      // 放行两个闸门 → 第三个从队列进入执行并抛错；修复前此处 promise 永不 settle
      gates[0]!();
      gates[1]!();
      const results = await p;
      expect(results[2]!.ok).toBe(false);
      expect(results[2]!.content).toContain('run_command crashed: queued crash');
      expect(results[2]!.error).toBe('queued crash');
      expect(results[0]!.ok).toBe(true);
    } finally {
      tool.execute = orig;
    }
  });

  it('runWithCmdSlot 排队分支：run() 拒绝时外层 promise reject（无 unhandledRejection）', async () => {
    const reg = new ToolRegistry() as unknown as {
      cmdRunning: number;
      cmdQueue: Array<() => void>;
      runWithCmdSlot: (fn: () => Promise<string>) => Promise<string>;
    };
    // 占满 2 个槽位（闸门控制何时释放）
    const gates: Array<() => void> = [];
    const held = [1, 2].map(() =>
      reg.runWithCmdSlot(() => new Promise<string>((r) => gates.push(() => r('held')))),
    );
    held.forEach((h) => h.catch(() => undefined));
    expect(reg.cmdRunning).toBe(2);
    expect(reg.cmdQueue).toHaveLength(0);

    const queued = reg.runWithCmdSlot(() => Promise.reject(new Error('boom')));
    expect(reg.cmdQueue).toHaveLength(1);
    // 拒绝必须冒泡（修复前外层 promise 永不 settle）；先挂上断言再放行槽位
    const settle = expect(queued).rejects.toThrow('boom');
    gates[0]!();
    await settle;
    gates[1]!();
    // 槽位回收干净
    await vi.waitFor(() => expect(reg.cmdRunning).toBe(0));
  });
});
