<script setup lang="ts">
// F-60 底栏圆形常显按钮：conic-gradient 色环 + 百分比文字；≥80% 橙 / ≥95% 红；
// 窄屏（<640px）只显色环不显文字（Q4 裁决）。数据源 = contextUsage store。
import { computed } from 'vue';
import { useContextUsageStore } from '../stores/contextUsage';

const store = useContextUsageStore();

const pct = computed(() => store.breakdown?.pct ?? 0);
const level = computed(() => (pct.value >= 95 ? 'danger' : pct.value >= 80 ? 'warn' : 'ok'));
const ringColor = computed(() =>
  level.value === 'danger' ? '#ef4444' : level.value === 'warn' ? '#f59e0b' : 'var(--accent)',
);
</script>

<template>
  <button
    v-if="store.breakdown"
    class="ctx-btn"
    :class="level"
    :style="{ '--ring': ringColor, '--pct': String(pct) }"
    :title="`上下文占用 ${pct.toFixed(1)}%（点按查看明细）`"
    @click="store.openModal()"
  >
    <span class="pct">{{ pct >= 10 ? Math.round(pct) : pct.toFixed(1) }}%</span>
  </button>
</template>

<style scoped>
.ctx-btn {
  position: relative;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  border: none;
  padding: 0;
  cursor: pointer;
  flex: 0 0 auto;
  /* conic-gradient 色环：--pct 为 0..100 数值，余量浅灰 */
  background: conic-gradient(var(--ring) calc(var(--pct) * 1%), var(--bg-hover) 0);
}
.ctx-btn::before {
  content: '';
  position: absolute;
  inset: 3px;
  border-radius: 50%;
  background: var(--bg-elevated-2);
}
.ctx-btn.danger { box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.35); }
.ctx-btn.warn { box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.3); }
.pct {
  position: relative;
  font-size: 9px;
  line-height: 1;
  color: var(--text);
  pointer-events: none;
}
/* Q4：窄屏只显色环不显百分比文字 */
@media (max-width: 639px) {
  .pct { display: none; }
}
</style>
