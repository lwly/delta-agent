<script setup lang="ts">
import { ref } from 'vue';
import { useChatStore } from '../stores/chat';
import { useWorkspaceStore } from '../stores/workspace';

const chat = useChatStore();
const workspace = useWorkspaceStore();
const input = ref('');

async function send(): Promise<void> {
  const text = input.value.trim();
  if (!text || chat.running) return;
  if (!chat.sessionId) {
    if (!workspace.activeProjectId) return;
    const session = await workspace.createSession({
      title: `新对话 ${new Date().toLocaleString('zh-CN')}`,
      mode: 'chat',
    });
    await chat.open(session.id);
  }
  input.value = '';
  await chat.send(text);
}
</script>

<template>
  <main class="chat">
    <div class="messages">
      <article v-for="(message, index) in chat.messages" :key="index" :class="message.role">
        {{ message.content }}
      </article>
    </div>
    <form class="composer" @submit.prevent="send">
      <textarea v-model="input" :disabled="chat.running" placeholder="输入消息" />
      <button type="submit" :disabled="chat.running || !input.trim()">发送</button>
    </form>
  </main>
</template>

<style scoped>
.chat { display: grid; grid-template-rows: 1fr auto; height: 100%; min-height: 0; }
.messages { overflow-y: auto; padding: 16px; }
.messages article { margin: 8px 0; white-space: pre-wrap; }
.messages .assistant { color: var(--text); }
.composer { display: grid; grid-template-columns: 1fr auto; gap: 8px; padding: 12px; border-top: 1px solid var(--border); }
.composer textarea { min-height: 72px; resize: vertical; }
</style>
