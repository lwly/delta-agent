import type { AgentEvent, ChatMessage, MessageImage, PlanDecision, PlanApprovalRequest, Usage } from '@delta/shared';
import { computeCostUsd } from '../llm/pricing.js';
import type { LLMProvider } from '@delta/shared';

export interface RunContext {
  sessionId: string;
  projectId: string;
  mode: 'chat';
  model: string;
  systemPrompt: string;
  systemPromptParts?: { staticText: string; dynamicText: string };
  dynamicProvider?: (turn: number) => string;
  summarizeRoute?: { provider: LLMProvider; model: string };
  maxTurns: number;
  signal: AbortSignal;
  provider: LLMProvider;
  registry?: unknown;
  budget?: unknown;
  budgetDegrade?: boolean;
  windowTokens?: number;
  toolContext?: unknown;
  planApproval?: (req: PlanApprovalRequest) => Promise<PlanDecision>;
}

export async function* runDirectChat(
  ctx: RunContext,
  history: ChatMessage[],
  userInput: string,
  images?: MessageImage[],
): AsyncIterable<AgentEvent> {
  const usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const messages: ChatMessage[] = [
    ...history,
    {
      role: 'user',
      content: userInput,
      ...(images?.length ? { images } : {}),
    },
  ];

  try {
    yield { type: 'turn_start', turn: 1 };
    for await (const event of ctx.provider.chat({
      messages: [
        { role: 'system', content: ctx.systemPromptParts?.staticText ?? ctx.systemPrompt },
        ...messages,
      ],
      tools: [],
      model: ctx.model,
      maxTokens: 4096,
      signal: ctx.signal,
      systemStatic: ctx.systemPromptParts?.staticText,
    })) {
      if (ctx.signal.aborted) return;
      if (event.type === 'text_delta') {
        yield { type: 'text_delta', text: event.text };
      } else if (event.type === 'thinking_delta') {
        yield { type: 'thinking_delta', text: event.text };
      } else if (event.type === 'usage') {
        usage.inputTokens = event.input;
        usage.outputTokens = event.output;
      } else if (event.type === 'error') {
        throw new Error(event.message);
      }
    }
  } catch (error) {
    if (ctx.signal.aborted) {
      yield { type: 'error', message: 'aborted by user', fatal: false };
    } else {
      yield { type: 'error', message: (error as Error).message, fatal: true };
    }
  } finally {
    const cost = computeCostUsd(ctx.model, usage.inputTokens, usage.outputTokens);
    if (cost !== undefined) usage.costUsd = cost;
    if (usage.inputTokens > 0 || usage.outputTokens > 0) {
      yield { type: 'usage', usage, model: ctx.model };
    }
    yield { type: 'done', usage };
  }
}
