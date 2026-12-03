import type { AgentEvent, ChatMessage, ConfirmDecision, ConfirmRequest, MessageImage, PermissionMode, PlanDecision } from '@delta/shared';
import { runDirectChat, type RunContext } from '../engine/direct-chat.js';
import type { SessionService } from '../session/service.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { LLMProvider } from '@delta/shared';
import type { HookManager } from '../hooks/manager.js';
import type { Notifier } from '../notify/types.js';
import type { RunLogSink } from '../logging/logger.js';
import type { SkillRuntime } from '../tools/types.js';

export type HubEvent = AgentEvent | { type: 'confirm_request'; request: ConfirmRequest } | { type: 'run_error'; message: string } | { type: 'state'; running: boolean; paused?: boolean };
export interface SessionGitState { branch: string; worktree: { enabled: boolean; path: string | null }; git: boolean }
export interface BranchSwitchResult { ok: boolean; reason?: string; branch?: string }

export interface SessionHubDeps {
  service: SessionService;
  registry: ToolRegistry;
  resolveProvider: () => Promise<LLMProvider>;
  defaultModel?: string;
  maxTurns?: number;
  skills?: SkillRuntime;
  hooks?: HookManager;
  notify?: Notifier;
  runLog?: RunLogSink;
  [key: string]: unknown;
}

export class SessionHub {
  private running = new Map<string, AbortController>();
  private subscribers = new Map<string, Set<(ev: HubEvent) => void>>();
  private permissions = new Map<string, PermissionMode>();

  constructor(private readonly deps: SessionHubDeps) {}

  subscribe(sessionId: string, fn: (ev: HubEvent) => void): () => void {
    const set = this.subscribers.get(sessionId) ?? new Set();
    set.add(fn);
    this.subscribers.set(sessionId, set);
    return () => set.delete(fn);
  }

  private publish(sessionId: string, ev: HubEvent): void {
    for (const fn of this.subscribers.get(sessionId) ?? []) fn(ev);
  }

  isRunning(sessionId: string): boolean { return this.running.has(sessionId); }
  peekRunning(sessionId: string): boolean { return this.isRunning(sessionId); }
  runningSessionIds(): string[] { return [...this.running.keys()]; }
  runningProjectIds(): string[] {
    return [...new Set(Array.from(this.running.keys()).map((id) => this.deps.service.getSession(id)?.project_id).filter(Boolean))] as string[];
  }
  toolInventory(): Array<{ name: string; description: string; danger: string }> { return []; }
  getPermissionMode(sessionId: string): PermissionMode { return this.permissions.get(sessionId) ?? 'default'; }
  setPermissionMode(sessionId: string, mode: PermissionMode): void { this.permissions.set(sessionId, mode); }
  isPaused(_sessionId: string): boolean { return false; }
  pause(sessionId: string): boolean { return this.abort(sessionId); }
  abort(sessionId: string): boolean {
    const ac = this.running.get(sessionId);
    if (!ac) return false;
    ac.abort();
    return true;
  }
  resolveSessionWorkRoot(sessionId: string): string | undefined {
    const session = this.deps.service.getSession(sessionId);
    if (!session) return undefined;
    const project = this.deps.service.getProject(session.project_id);
    return project?.root_path;
  }
  confirm(_requestId: string, _decision: ConfirmDecision): boolean { return false; }
  answer(_requestId: string, _answer: string): boolean { return false; }
  planDecision(_requestId: string, _decision: PlanDecision): boolean { return false; }
  extendTaskBudget(_sessionId: string, _multiply: number): { ok: boolean } { return { ok: false }; }

  async send(sessionId: string, input: string, images?: MessageImage[]): Promise<void> {
    if (this.running.has(sessionId)) return;
    const session = this.deps.service.getSession(sessionId);
    if (!session) throw new Error('session not found');
    const ac = new AbortController();
    this.running.set(sessionId, ac);
    this.publish(sessionId, { type: 'state', running: true });
    try {
      const history = this.deps.service.getHistory(sessionId) as ChatMessage[];
      this.deps.service.appendMessage(sessionId, { role: 'user', content: input, ...(images?.length ? { images } : {}) });
      const provider = await this.deps.resolveProvider();
      const ctx: RunContext = {
        sessionId,
        projectId: session.project_id,
        mode: 'chat',
        model: session.model || this.deps.defaultModel || 'delta-default',
        systemPrompt: '',
        maxTurns: this.deps.maxTurns ?? 50,
        signal: ac.signal,
        provider,
      };
      for await (const ev of runDirectChat(ctx, history, input, images)) {
        this.publish(sessionId, ev);
      }
    } catch (error) {
      this.publish(sessionId, { type: 'run_error', message: (error as Error).message });
    } finally {
      this.running.delete(sessionId);
      this.publish(sessionId, { type: 'state', running: false });
    }
  }

  async worktreeState(_sessionId: string): Promise<SessionGitState> {
    return { branch: '', worktree: { enabled: false, path: null }, git: false };
  }
  async listBranches(_sessionId: string): Promise<BranchSwitchResult> { return { ok: true, branch: '' }; }
  async checkoutBranch(_sessionId: string, _opts: { branch?: string; newBranch?: string }): Promise<BranchSwitchResult> { return { ok: true }; }
  async setWorktree(_sessionId: string, _enabled: boolean, _opts?: { branch?: string; newBranch?: string }): Promise<{ ok: boolean }> { return { ok: true }; }

  async getContextBreakdown(_sessionId: string): Promise<unknown> {
    return { totalTokens: 0, components: [], windowTokens: 200000 };
  }
}

export async function createSkillRuntime(_root: string): Promise<SkillRuntime> {
  return {
    load: async () => ({ ok: false, content: '' }),
    unload: () => ({ ok: false, content: '' }),
  };
}
