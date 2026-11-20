<script setup lang="ts">
// F-60 上下文用量弹窗：薄壳 = ModalShell + ContextUsagePanel（参照 UsageModal.vue 模式）
import ModalShell from './ModalShell.vue';
import ContextUsagePanel from './settings/ContextUsagePanel.vue';

const emit = defineEmits<{ close: [] }>();
</script>

<template>
  <ModalShell title="上下文用量" icon="🧮" :width="680" @close="emit('close')">
    <ContextUsagePanel />
  </ModalShell>
</template>
