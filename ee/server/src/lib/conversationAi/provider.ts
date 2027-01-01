import { isTicketConversationsProAvailable } from '@alga-psa/licensing';
import type { ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';
import type { ConversationAiSource } from './context';
import { resolveChatProvider } from '../../services/chatProviderResolver';

export interface ConversationAiModelInput {
  instructions: string;
  request: string;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Untrusted data. Never insert these strings into a system message. */
  sources: readonly ConversationAiSource[];
}

export interface ConversationAiModelResult {
  text: string | null;
  requestedTools: boolean;
  stopped: boolean;
}

export type ConversationAiGenerate = (input: ConversationAiModelInput) => Promise<ConversationAiModelResult>;

export async function resolveConversationAiProvider(tenantId: string): Promise<
  { status: 'available'; generate: ConversationAiGenerate } | { status: 'unavailable' }
> {
  try {
    // The OpenAI SDK's global debug mode logs request and response bodies.
    if (process.env.DEBUG === 'true' || !await isTicketConversationsProAvailable(tenantId)) return { status: 'unavailable' };
    const provider = await resolveChatProvider(tenantId, 'chat');
    return {
      status: 'available',
      async generate({ instructions, request, sources, maxTokens, signal }) {
        const params: ChatCompletionCreateParamsNonStreaming = {
          model: provider.model,
          stream: false,
          n: 1,
          ...(maxTokens !== undefined && { max_tokens: maxTokens }),
          messages: [
            { role: 'system', content: instructions },
            { role: 'user', content: JSON.stringify({ request, sources }) },
          ],
        };
        const completions = provider.client.chat.completions;
        const response = signal
          ? await completions.create(params, { signal, maxRetries: 0 })
          : await completions.create(params);
        const choice = response.choices[0];
        const requestedTools = response.choices.some(({ finish_reason, message }) =>
          finish_reason === 'tool_calls' || finish_reason === 'function_call' ||
          message.function_call != null ||
          (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0)));
        return {
          requestedTools,
          stopped: response.choices.length === 1 && choice?.finish_reason === 'stop' && !choice.message.refusal,
          text: choice?.message.content ?? null,
        };
      },
    };
  } catch {
    return { status: 'unavailable' };
  }
}
