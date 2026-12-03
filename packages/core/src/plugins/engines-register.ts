/**
 * P2 内置四路引擎登记（单一模块，避免 vitest / 宿主双 Map）。
 */
import { runDirectChat } from '../engine/direct-chat.js';
import { registerEngine } from './host.js';

registerEngine('chat', runDirectChat);
