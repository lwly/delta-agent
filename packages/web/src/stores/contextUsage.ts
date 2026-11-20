/**
 * F-60 上下文用量 store：breakdown 状态 / 拉取 / run 结束自动刷新（design §4.1）。
 *
 * 刷新策略（PRD P0-6，无新增 SSE 事件）：watch chat store 的会话切换（拉取一次）
 * 与 running true→false 回落（done / run_error / compact_done 三类 run 结束事件
 * 在 chat store 内均落到 running=false，此处统一覆盖），弹窗打开时再拉一次。
 */
import { defineStore } from 'pinia';
import { watch } from 'vue';
import { fetchContextBreakdown, type ContextBreakdownView } from '../api/context';
import { useChatStore } from './chat';

export const useContextUsageStore = defineStore('contextUsage', {
  state: () => ({
    breakdown: null as ContextBreakdownView | null,
    loading: false,
    error: '',
    modalOpen: false,
    /** bind() 的 watch 停止句柄（幂等绑定；WorkbenchView setup 调用一次） */
    _unsub: null as null | (() => void),
  }),
  actions: {
    /** 接线：随会话切换拉取 + run 结束自动刷新（幂等，重复调用只绑一次） */
    bind() {
      if (this._unsub) return;
      const chat = useChatStore();
      const stopSession = watch(
        () => chat.sessionId,
        (id) => {
          if (id) void this.fetch(id);
          else this.reset();
        },
        { immediate: true },
      );
      const stopRun = watch(
        () => chat.running,
        (now, prev) => {
          // 仅 run 真实结束的回落沿触发（prev=true → now=false）；会话切换的 running=false 不在此列
          if (prev && !now && chat.sessionId && this.breakdown) void this.fetch(chat.sessionId);
        },
      );
      this._unsub = () => {
        stopSession();
        stopRun();
      };
    },
    /** 拉取当前会话占用；过期响应（会话已切换）不覆盖当前状态 */
    async fetch(sessionId: string) {
      this.loading = true;
      this.error = '';
      try {
        const b = await fetchContextBreakdown(sessionId);
        if (useChatStore().sessionId === sessionId) this.breakdown = b;
      } catch (e) {
        if (useChatStore().sessionId === sessionId) {
          this.error = e instanceof Error ? e.message : String(e);
        }
      } finally {
        this.loading = false;
      }
    },
    /** 会话清空/切换前的状态复位 */
    reset() {
      this.breakdown = null;
      this.error = '';
      this.modalOpen = false;
    },
    /** 打开弹窗：顺带重拉一次（保证打开瞬间的数字新鲜） */
    openModal() {
      this.modalOpen = true;
      const id = useChatStore().sessionId;
      if (id) void this.fetch(id);
    },
    closeModal() {
      this.modalOpen = false;
    },
  },
});
