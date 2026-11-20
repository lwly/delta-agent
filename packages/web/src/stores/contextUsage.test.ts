/**
 * F-60 上下文用量 store 行为测试（无 DOM、无后端：mock api 层，node 环境可跑）。
 *
 * 覆盖：
 * - bind 后随 chat.sessionId 切换拉取（immediate）；空 id → reset 清状态
 * - run 结束回落沿（running true→false）已有数据才重拉；无数据（未拉过）不发请求
 * - 会话切换竞态：过期响应不得覆盖当前状态
 * - 拉取失败 → error 置位且不破坏既有 breakdown
 * - openModal 顺带重拉一次；closeModal 仅关弹窗
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const mocks = vi.hoisted(() => ({
  fetchContextBreakdown: vi.fn(),
}));

vi.mock('../api/context', () => ({ fetchContextBreakdown: mocks.fetchContextBreakdown }));
// chat store 依赖的 api 层 mock（本 store 只消费其 sessionId / running 状态，防触网）
vi.mock('../api/client', () => ({ api: {} }));
vi.mock('../api/sse', () => ({ subscribeSession: vi.fn(() => () => undefined) }));

import { nextTick } from 'vue';
import { useChatStore } from './chat';
import { useContextUsageStore } from './contextUsage';

const breakdown = (pct: number) => ({
  window_tokens: 200_000,
  used_tokens: Math.round(2_000_000 * pct / 10 / 10),
  pct,
  updated_at: '2026-11-20T00:00:00.000Z',
  categories: [],
  window_fallback: false,
});

beforeEach(() => {
  setActivePinia(createPinia());
  mocks.fetchContextBreakdown.mockReset();
  mocks.fetchContextBreakdown.mockResolvedValue(breakdown(13.5));
});

afterEach(() => {
  useContextUsageStore()._unsub?.();
});

describe('contextUsage store (F-60)', () => {
  it('bind：会话切换拉取；空 id 复位；重复 bind 幂等', async () => {
    const chat = useChatStore();
    const s = useContextUsageStore();
    s.bind();
    s.bind(); // 幂等：只绑一次
    chat.sessionId = 's1';
    await vi.waitFor(() => expect(s.breakdown?.pct).toBe(13.5));
    expect(mocks.fetchContextBreakdown).toHaveBeenCalledTimes(1);
    expect(mocks.fetchContextBreakdown).toHaveBeenCalledWith('s1');

    chat.sessionId = '';
    await vi.waitFor(() => expect(s.breakdown).toBeNull());
    expect(s.modalOpen).toBe(false);
  });

  it('run 结束回落沿：已有 breakdown 才重拉；未拉过不发请求', async () => {
    const chat = useChatStore();
    const s = useContextUsageStore();
    s.bind();
    chat.running = true;
    chat.running = false; // 无数据 → 不发请求
    expect(mocks.fetchContextBreakdown).not.toHaveBeenCalled();

    chat.sessionId = 's1';
    await vi.waitFor(() => expect(s.breakdown).not.toBeNull());
    const calls = mocks.fetchContextBreakdown.mock.calls.length;
    // watcher 默认异步 flush：两次赋值间需等微任务，否则被合并为一次
    chat.running = true;
    await nextTick();
    chat.running = false;
    await vi.waitFor(() => expect(mocks.fetchContextBreakdown.mock.calls.length).toBe(calls + 1));
  });

  it('会话切换竞态：过期响应不覆盖当前会话状态', async () => {
    const chat = useChatStore();
    const s = useContextUsageStore();
    s.bind();
    let resolveS1: (v: unknown) => void = () => undefined;
    mocks.fetchContextBreakdown.mockImplementationOnce(
      (id: string) =>
        new Promise((resolve) => {
          if (id === 's1') resolveS1 = () => resolve(breakdown(88.8));
          else resolve(breakdown(2.0));
        }),
    );
    chat.sessionId = 's1';
    chat.sessionId = 's2'; // s1 响应未返回时已切走
    await vi.waitFor(() => expect(s.breakdown?.pct).toBe(2.0));
    resolveS1(undefined); // s1 的过期响应此时才到达
    await Promise.resolve();
    expect(s.breakdown?.pct).toBe(2.0); // 未被覆盖
  });

  it('拉取失败：error 置位、既有 breakdown 保留', async () => {
    const chat = useChatStore();
    const s = useContextUsageStore();
    s.bind();
    chat.sessionId = 's1';
    await vi.waitFor(() => expect(s.breakdown).not.toBeNull());
    mocks.fetchContextBreakdown.mockRejectedValueOnce(new Error('HTTP 500'));
    const calls = mocks.fetchContextBreakdown.mock.calls.length;
    chat.running = true;
    await nextTick();
    chat.running = false;
    await vi.waitFor(() => expect(mocks.fetchContextBreakdown.mock.calls.length).toBe(calls + 1));
    expect(s.error).toBe('HTTP 500');
    expect(s.breakdown).not.toBeNull(); // 旧数据保留
  });

  it('openModal 打开弹窗并重拉；closeModal 仅关弹窗', async () => {
    const chat = useChatStore();
    const s = useContextUsageStore();
    s.bind();
    chat.sessionId = 's1';
    await vi.waitFor(() => expect(s.breakdown).not.toBeNull());
    const calls = mocks.fetchContextBreakdown.mock.calls.length;
    s.openModal();
    expect(s.modalOpen).toBe(true);
    await vi.waitFor(() => expect(mocks.fetchContextBreakdown.mock.calls.length).toBe(calls + 1));
    s.closeModal();
    expect(s.modalOpen).toBe(false);
  });
});
