<script setup lang="ts">
// F-60 弹窗内容面板：大号百分比 + 已使用 X / Y → 5 段彩色进度条 → 5 行可展开明细
// → 底部「{N}K 上下文 · 默认」。配色与 PRD UI 设计稿一致（蓝/橙/绿/紫/青，余量浅灰）。
import { computed, ref } from 'vue';
import { useContextUsageStore } from '../../stores/contextUsage';

const store = useContextUsageStore();

/** 类别配色（进度条与明细圆点共用；顺序 = CONTEXT_CATEGORY_IDS 固定顺序） */
const COLORS: Record<string, string> = {
  prompt_layers: '#4f8ef7', // 蓝 = 系统提示词
  tools_subagents: '#f59e0b', // 橙 = 工具及子智能体
  messages: '#22c55e', // 绿 = 对话消息
  connectors_mcp: '#a855f7', // 紫 = 连接器及MCP
  skills: '#14b8a6', // 青 = 技能
};

const cats = computed(() => store.breakdown?.categories ?? []);
const pct = computed(() => store.breakdown?.pct ?? 0);
const used = computed(() => store.breakdown?.used_tokens ?? 0);
const windowTokens = computed(() => store.breakdown?.window_tokens ?? 0);
/** 余量 = 100 − 各类 pct 之和（浅灰段） */
const restPct = computed(() => Math.max(0, 100 - cats.value.reduce((s, c) => s + c.pct, 0)));
const level = computed(() => (pct.value >= 95 ? 'danger' : pct.value >= 80 ? 'warn' : ''));

/** 当前展开的大类（单开互斥；G3：一次点击到逐项明细） */
const expanded = ref<string | null>(null);
function toggle(id: string) {
  expanded.value = expanded.value === id ? null : id;
}

function toK(n: number): string {
  return `${(n / 1000).toFixed(1)}K`;
}
</script>

<template>
  <div v-if="store.loading && !store.breakdown" class="state">加载中…</div>
  <div v-else-if="store.error" class="state err">✘ {{ store.error }}</div>
  <div v-else-if="!store.breakdown" class="state">暂无数据（先打开一个会话）</div>
  <div v-else class="panel">
    <div class="hero">
      <span class="big" :class="level">{{ pct.toFixed(1) }}%</span>
      <span class="used">已使用 {{ toK(used) }} / {{ toK(windowTokens) }}</span>
    </div>

    <div class="bar">
      <div
        v-for="c in cats"
        :key="c.id"
        class="seg"
        :style="{ width: `${c.pct}%`, background: COLORS[c.id] ?? 'var(--accent)' }"
      />
      <div class="seg rest" :style="{ width: `${restPct}%` }" />
    </div>

    <div class="rows">
      <div v-for="(c, i) in cats" :key="c.id" class="cat">
        <button
          class="row-main"
          :class="{ expandable: c.items.length > 0, open: expanded === c.id }"
          :title="c.items.length ? '点击展开逐项明细' : ''"
          @click="c.items.length > 0 && toggle(c.id)"
        >
          <span class="dot" :style="{ background: COLORS[c.id] ?? 'var(--accent)' }" />
          <span class="label">{{ c.label }}</span>
          <span class="val">{{ c.pct }}% · {{ toK(c.tokens) }}</span>
          <span v-if="c.items.length > 0" class="chev">{{ expanded === c.id ? '▾' : '▸' }}</span>
        </button>
        <div v-if="expanded === c.id" class="items">
          <div v-for="it in c.items" :key="it.id" class="item">
            <span class="item-label">{{ it.label }}</span>
            <span class="val">{{ it.pct }}% · {{ toK(it.tokens) }}</span>
          </div>
        </div>
      </div>
    </div>

    <div class="foot">{{ Math.round(windowTokens / 1000) }}K 上下文 · 默认<span v-if="store.breakdown.window_fallback">（兜底值）</span></div>
  </div>
</template>

<style scoped>
.state { padding: 24px 0; text-align: center; color: var(--text-faint); font-size: 13px; }
.state.err { color: #ef4444; }
.hero { display: flex; flex-direction: column; align-items: center; gap: 2px; margin: 6px 0 14px; }
.big { font-size: 34px; font-weight: 700; color: var(--text); line-height: 1; }
.big.warn { color: #f59e0b; }
.big.danger { color: #ef4444; }
.used { font-size: 12px; color: var(--text-faint); }
.bar { display: flex; height: 10px; border-radius: 5px; overflow: hidden; background: var(--bg-hover); }
.seg { height: 100%; }
.seg.rest { background: var(--bg-elevated-2); }
.rows { margin-top: 14px; display: flex; flex-direction: column; gap: 2px; }
.row-main {
  display: flex; align-items: center; gap: 10px; width: 100%;
  padding: 6px 8px; border: none; border-radius: var(--radius-sm);
  background: transparent; color: var(--text); font-size: 13px; text-align: left;
  cursor: default;
}
.row-main.expandable { cursor: pointer; }
.row-main.expandable:hover { background: var(--bg-hover); }
.dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; }
.label { flex: 1; min-width: 0; }
.val { color: var(--text-faint); font-size: 12px; font-variant-numeric: tabular-nums; }
.chev { color: var(--text-faint); font-size: 11px; width: 12px; text-align: center; }
.items { padding: 2px 0 4px 26px; display: flex; flex-direction: column; gap: 2px; }
.item { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-dim); padding: 2px 8px; }
.item-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.foot { margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--border); font-size: 12px; color: var(--text-faint); text-align: center; }
</style>
