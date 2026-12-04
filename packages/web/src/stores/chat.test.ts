/**
 * chat store 待决策卡队列行为测试（无 DOM、无后端：mock api/client，node 环境可跑）
 *
 * 覆盖（问题1/5修复：单槽 → 队列）：
 * - 同轮多个 confirm_request 全部入队渲染，后到不覆盖先到
 * - decideConfirm 按 id 精确回填并出队（允许先回填第二张卡）
 * - plan_approval_request / ask_user 同样入队、按 requestId 独立回填
 * - SSE 重放去重（同 id 不重复入队）
 * - 运行结束（state running=false）清空全部待决策卡
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  approvePlan: vi.fn(),
  answer: vi.fn(),
}));

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, api: { ...actual.api, ...mocks } };
});
vi.mock('../api/sse', () => ({ subscribeSession: () => () => undefined }));

import { useChatStore } from './chat';

const REQ_A = { id: 'call_a', tool: 'run_command', args: {}, reason: 'r-a' };
const REQ_B = { id: 'call_b', tool: 'write_file', args: {}, reason: 'r-b' };

beforeEach(() => {
  setActivePinia(createPinia());
  for (const m of Object.values(mocks)) m.mockReset();
});

describe('chat store 待决策卡队列', () => {
  it('多个 confirm_request 全部入队，后到不覆盖先到', () => {
    const chat = useChatStore();
    chat.onEvent({ type: 'confirm_request', request: REQ_A });
    chat.onEvent({ type: 'confirm_request', request: REQ_B });
    expect(chat.pendingConfirms.map((p) => p.id)).toEqual(['call_a', 'call_b']);
  });

  it('SSE 重放按 id 去重', () => {
    const chat = useChatStore();
    chat.onEvent({ type: 'confirm_request', request: REQ_A });
    chat.onEvent({ type: 'confirm_request', request: REQ_A });
    expect(chat.pendingConfirms).toHaveLength(1);
  });

  it('decideConfirm 按 id 精确回填并出队（可先回填第二张卡）', async () => {
    const chat = useChatStore();
    chat.sessionId = 's-1';
    chat.onEvent({ type: 'confirm_request', request: REQ_A });
    chat.onEvent({ type: 'confirm_request', request: REQ_B });

    await chat.decideConfirm('call_b', { kind: 'allow' });
    expect(mocks.confirm).toHaveBeenCalledWith('s-1', 'call_b', { kind: 'allow' });
    expect(chat.pendingConfirms.map((p) => p.id)).toEqual(['call_a']);

    await chat.decideConfirm('call_b', { kind: 'reject' }); // 已出队：不再回填
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
  });

  it('plan_approval_request / ask_user 入队并按 requestId 独立回填', async () => {
    const chat = useChatStore();
    chat.sessionId = 's-1';
    const plan = { revision: 1, goal: 'g', nodes: [] };
    chat.onEvent({ type: 'plan_approval_request', request: { id: 'plan_1', plan } });
    chat.onEvent({ type: 'plan_approval_request', request: { id: 'plan_2', plan } });
    chat.onEvent({ type: 'ask_user', requestId: 'ask_1', question: 'q1' });
    chat.onEvent({ type: 'ask_user', requestId: 'ask_2', question: 'q2', options: ['x'] });
    expect(chat.pendingPlans.map((p) => p.requestId)).toEqual(['plan_1', 'plan_2']);
    expect(chat.pendingAsks.map((p) => p.requestId)).toEqual(['ask_1', 'ask_2']);

    await chat.decidePlan('plan_2', { kind: 'reject' });
    await chat.answerAsk('ask_1', 'my answer');
    expect(mocks.approvePlan).toHaveBeenCalledWith('s-1', 'plan_2', { kind: 'reject' });
    expect(mocks.answer).toHaveBeenCalledWith('s-1', 'ask_1', 'my answer');
    expect(chat.pendingPlans.map((p) => p.requestId)).toEqual(['plan_1']);
    expect(chat.pendingAsks.map((p) => p.requestId)).toEqual(['ask_2']);
  });

  it('运行结束（state running=false）清空全部待决策卡', () => {
    const chat = useChatStore();
    chat.onEvent({ type: 'confirm_request', request: REQ_A });
    chat.onEvent({ type: 'ask_user', requestId: 'ask_1', question: 'q' });
    chat.onEvent({ type: 'state', running: false });
    expect(chat.pendingConfirms).toHaveLength(0);
    expect(chat.pendingAsks).toHaveLength(0);
  });

  it('运行开始（state running=true）不清空待决策卡', () => {
    const chat = useChatStore();
    chat.onEvent({ type: 'confirm_request', request: REQ_A });
    chat.onEvent({ type: 'state', running: true });
    expect(chat.pendingConfirms).toHaveLength(1);
  });
});

describe('chat store 预算告警提示', () => {
  it('逐级触发（50% → 80% → 100%）只保留最新一条', () => {
    const chat = useChatStore();
    chat.onEvent({ type: 'budget_alert', level: 0.5, usedTokenPct: 0.5, usedCostPct: 0.04 });
    chat.onEvent({ type: 'budget_alert', level: 0.8, usedTokenPct: 0.85, usedCostPct: 0.07 });
    chat.onEvent({ type: 'budget_alert', level: 1.0, usedTokenPct: 1.09, usedCostPct: 0.09 });
    const alerts = chat.notices.filter((n) => n.text.startsWith('⚠ 预算告警'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.text).toBe('⚠ 预算告警（100%）：本次任务 token 109%（触发告警） / 费用 9%');
  });

  it('同 tag 替换不影响其他 notice（数量不丢失、相对顺序保持）', () => {
    const chat = useChatStore();
    chat.onEvent({ type: 'compact_done', beforeTokens: 100, afterTokens: 50 });
    chat.onEvent({ type: 'budget_alert', level: 0.5, usedTokenPct: 0.5, usedCostPct: 0.04 });
    chat.onEvent({ type: 'subtask_done', nodeId: 'n1' });
    chat.onEvent({ type: 'budget_alert', level: 0.8, usedTokenPct: 0.85, usedCostPct: 0.07 });
    expect(chat.notices.map((n) => n.text)).toEqual([
      expect.stringContaining('上下文已压缩'),
      '✔ n1 完成',
      '⚠ 预算告警（80%）：本次任务 token 85%（触发告警） / 费用 7%',
    ]);
  });

  it('标明由费用预算触发的告警', () => {
    const chat = useChatStore();
    chat.onEvent({ type: 'budget_alert', level: 0.5, usedTokenPct: 0.12, usedCostPct: 0.57 });
    expect(chat.notices.at(-1)?.text).toBe('⚠ 预算告警（50%）：本次任务 token 12% / 费用 57%（触发告警）');
  });
});

describe('chat store ACP 认证提示（external_auth_required → 登录卡片，不渲染 ✘ 报错）', () => {
  it('external_auth_required 前缀 + 消息含 URL → notice 带 url 字段（渲染为可点击链接）', () => {
    const chat = useChatStore();
    chat.onEvent({
      type: 'error',
      message: 'external_auth_required: 请打开登录链接完成认证，认证通过后本会话自动继续：https://example.com/login?token=abc',
    });
    const notices = chat.notices.filter((n) => n.text.startsWith('外部 agent 需要登录'));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.url).toBe('https://example.com/login?token=abc');
  });

  it('external_auth_required 无 URL → 原文提示；普通 error 仍渲染 ✘ 前缀', () => {
    const chat = useChatStore();
    chat.onEvent({ type: 'error', message: 'external_auth_required: 外部 agent 需要登录（支持：iOA），正在发起认证…' });
    expect(chat.notices[0]!.text).toContain('external_auth_required');
    expect(chat.notices[0]!.url).toBeUndefined();

    chat.onEvent({ type: 'error', message: '普通协议错' });
    expect(chat.notices[1]!.text).toBe('✘ 普通协议错');
  });
});
