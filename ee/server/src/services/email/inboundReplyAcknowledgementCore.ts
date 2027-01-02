/**
 * The AI acknowledgment check, without the server-only out-of-credits notification, so that
 * the mail service can build it. Everything imported here is copied into that image by
 * services/email-service/Dockerfile.
 */
import { createTenantKnex } from '@alga-psa/db';
import type {
  InboundReplyAckDeciderInput,
  InboundReplyAckDeciderResult,
  InboundReplyAcknowledgementDecider,
} from '@alga-psa/shared/services/email/inboundReplyAcknowledgementDecider';
import { INBOUND_REPLY_ACK_TIMEOUT_MS } from '@alga-psa/shared/services/email/inboundReplyAcknowledgementLimit';
import { ADD_ONS, tenantHasAddOn, type AddOnKey } from '@alga-psa/types';

import { toAiCreditsError } from '../../lib/aiGateway/errors';
import type { AiCreditsError } from '../../lib/aiGateway/types';
import { resolveChatProvider } from '../chatProviderResolver';

export type AiCreditsNotice = (tenantId: string, error: AiCreditsError) => Promise<void>;

const ACK_PROMPT = [
  'Classify this customer ticket reply.',
  'Return exactly one token: ACK or NOT_ACK.',
  'ACK only when it is a short acknowledgement with no request, no question, and no new work.',
  'Otherwise return NOT_ACK.',
].join(' ');

const ACK_CANDIDATE_MAX_CHARS = 280;
const ACK_CANDIDATE_MAX_WORDS = 40;

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function isAckCandidate(text: string): boolean {
  const normalized = normalizeText(text).toLowerCase();
  if (!normalized) {
    return false;
  }

  const words = normalized.split(' ').filter(Boolean);
  if (normalized.length > ACK_CANDIDATE_MAX_CHARS || words.length > ACK_CANDIDATE_MAX_WORDS) {
    return false;
  }

  if (normalized.includes('?')) {
    return false;
  }

  const cuePatterns = [
    /\bthanks?\b/,
    /\bthank you\b/,
    /\bgot it\b/,
    /\blooks good\b/,
    /\bok(ay)?\b/,
    /\bperfect\b/,
    /\bappreciate\b/,
    /\bresolved\b/,
  ];

  return cuePatterns.some((pattern) => pattern.test(normalized));
}

/** Throws when the add-ons cannot be read, so that it is not reported as a missing add-on. */
async function tenantHasAiAssistantAddOn(tenantId: string): Promise<boolean> {
  const { knex } = await createTenantKnex(tenantId);
  const rows = await knex('tenant_addons')
    .select('addon_key', 'expires_at')
    .where({ tenant: tenantId }) as Array<{ addon_key: string; expires_at: string | Date | null }>;

  const now = Date.now();
  const knownAddOns = new Set<string>(Object.values(ADD_ONS));
  const active = rows
    .filter((row) => !row.expires_at || new Date(row.expires_at).getTime() > now)
    .map((row) => row.addon_key)
    .filter((value): value is AddOnKey => knownAddOns.has(value));

  return tenantHasAddOn(active, ADD_ONS.AI_ASSISTANT);
}

function parseAckDecision(raw: unknown): 'ACK' | 'NOT_ACK' | null {
  if (typeof raw !== 'string') {
    return null;
  }

  const normalized = raw.trim().toUpperCase();
  if (normalized === 'ACK' || normalized === 'NOT_ACK') {
    return normalized;
  }

  return null;
}

export function createInboundReplyAcknowledgementCore(
  { onCreditsUnavailable }: { onCreditsUnavailable: AiCreditsNotice },
): InboundReplyAcknowledgementDecider {
  return {
    async decide(input: InboundReplyAckDeciderInput): Promise<InboundReplyAckDeciderResult> {
      // Starts with the caller's wait, so the provider request ends when the caller stops waiting.
      const signal = AbortSignal.timeout(INBOUND_REPLY_ACK_TIMEOUT_MS);
      const normalizedText = normalizeText(input.text);
      if (!isAckCandidate(normalizedText)) {
        return {
          decision: 'NOT_ACK',
          source: 'ee_ai',
          attempted: false,
          reason: 'message_not_candidate',
          model: null,
          rawOutput: null,
          error: null,
        };
      }

      let hasAiAssistant: boolean;
      try {
        hasAiAssistant = await tenantHasAiAssistantAddOn(input.tenantId);
      } catch (error) {
        return {
          decision: 'NOT_ACK',
          source: 'ee_ai',
          attempted: false,
          reason: 'addon_lookup_failed',
          model: null,
          rawOutput: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      if (!hasAiAssistant) {
        return {
          decision: 'NOT_ACK',
          source: 'ee_ai',
          attempted: false,
          reason: 'ai_addon_missing',
          model: null,
          rawOutput: null,
          error: null,
        };
      }

      try {
        const provider = await resolveChatProvider(input.tenantId, 'email-reply-ack');
        // Provider setup can outlast the caller's limit; nothing is sent after it.
        signal.throwIfAborted();
        const completion = await provider.client.chat.completions.create({
          model: provider.model,
          messages: [
            { role: 'system', content: ACK_PROMPT },
            {
              role: 'user',
              content: `Subject: ${input.subject ?? ''}\nReply: ${normalizedText}`,
            },
          ],
          temperature: 0,
          max_tokens: 8,
          ...provider.requestOverrides.resolveTurnOverrides(),
        }, { signal, maxRetries: 0 });

        const rawOutput = completion.choices?.[0]?.message?.content ?? '';
        const decision = parseAckDecision(rawOutput);
        if (!decision) {
          return {
            decision: 'NOT_ACK',
            source: 'ee_ai',
            attempted: true,
            reason: 'ai_invalid_output',
            model: provider.model,
            rawOutput: typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput),
            error: 'AI returned an unexpected acknowledgement classification payload.',
          };
        }

        return {
          decision,
          source: 'ee_ai',
          attempted: true,
          reason: 'ai_classified',
          model: provider.model,
          rawOutput: typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput),
          error: null,
        };
      } catch (error) {
        const creditsError = toAiCreditsError(error);
        if (creditsError) {
          try {
            await onCreditsUnavailable(input.tenantId, creditsError);
          } catch {
            // The notice is a courtesy; the classification result stands.
          }
        }
        return {
          decision: 'NOT_ACK',
          source: 'ee_ai',
          attempted: true,
          reason: 'ai_failed',
          model: null,
          rawOutput: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
