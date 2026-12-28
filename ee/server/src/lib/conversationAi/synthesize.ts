import 'server-only';
import type { Knex } from 'knex';
import {
  getConversationDraft, isConversationError, savePreparedConversationDraft, type ConversationOwnerRef,
} from '@alga-psa/conversations/server';
import '@alga-psa/tickets/lib/conversations/registerTicketConversationAccess';
import {
  fingerprint, MAX_SYNTHESIS_MESSAGE_BYTES, type ConversationAiCoordinates, type ConversationAiSource,
} from './context';
import { resolveConversationAiProvider, type ConversationAiGenerate, type ConversationAiModelInput } from './provider';
import { executeConversationAi, isCompleteModelAnswer } from './run';

const MAX_SEGMENTS = 24;
const MAX_SUMMARY_BYTES = 2_000;
const MAX_DRAFT_BYTES = 6_000;
const DRAFT_REQUEST = 'Write one coherent, editable ticket-conversation draft in plain text. Preserve the key facts, decisions and open questions in order. Do not invent details.';
const SUMMARY_REQUEST = 'Summarize this consecutive portion of the conversation or its earlier summaries. Preserve material facts, decisions, open questions and reply context in order. Write plain text under 2000 UTF-8 bytes.';

export interface SynthesizeConversationInput extends ConversationAiCoordinates {
  /** Null selects the ticket's main stream. The actor comes from the authenticated server session. */
  sourceConversationId: string | null;
  expectedDraftRevision: number;
  /** Send only after the author confirms replacement of the draft at this revision. */
  confirmedReplacementRevision?: number;
}

export type SynthesizeConversationResult =
  | { status: 'succeeded'; runId: string; draftRevision: number }
  | { status: 'refused' | 'unavailable' | 'failed' | 'discarded' | 'conflict'; runId?: string };

// Measure the exact JSON envelope sent by the provider, including escaped characters.
function segment(sources: readonly ConversationAiSource[], request: string): ConversationAiSource[][] | null {
  const fits = (items: ConversationAiSource[]) =>
    Buffer.byteLength(JSON.stringify({ request, sources: items })) <= MAX_SYNTHESIS_MESSAGE_BYTES;
  const groups: ConversationAiSource[][] = [];
  let group: ConversationAiSource[] = [];
  for (const source of sources) {
    if (!fits([...group, source])) {
      if (!group.length || !fits([source])) return null;
      groups.push(group);
      if (groups.length === MAX_SEGMENTS) return null;
      group = [];
    }
    group.push(source);
  }
  if (group.length) groups.push(group);
  return groups;
}

async function generateDraft(
  generate: ConversationAiGenerate, instructions: string, groups: ConversationAiSource[][],
): Promise<{ status: 'generated'; text: string } | { status: 'failed' }> {
  const signal = AbortSignal.timeout(120_000);
  const answer = async (sources: ConversationAiSource[], request: string, bytes: number) => {
    const input: ConversationAiModelInput = { sources, instructions, request, maxTokens: 2_048, signal };
    const result = await generate(input);
    return isCompleteModelAnswer(result) && Buffer.byteLength(result.text) <= bytes ? result.text : null;
  };

  while (groups.length > 1) {
    const summaries: ConversationAiSource[] = [];
    for (const sources of groups) {
      const text = await answer(sources, SUMMARY_REQUEST, MAX_SUMMARY_BYTES);
      if (text === null) return { status: 'failed' };
      summaries.push({ commentId: sources[0].commentId, text });
    }
    const combined = segment(summaries, SUMMARY_REQUEST);
    if (!combined || combined.length >= groups.length) return { status: 'failed' };
    groups = combined;
  }

  const text = await answer(groups[0], DRAFT_REQUEST, MAX_DRAFT_BYTES);
  return text === null ? { status: 'failed' } : { status: 'generated', text };
}

/** Private server operation. Identity must come from the caller's authenticated session. */
export async function synthesizeConversation(
  knex: Knex, input: SynthesizeConversationInput,
): Promise<SynthesizeConversationResult> {
  const { ticketId, sourceConversationId, expectedDraftRevision, confirmedReplacementRevision } = input;
  const actor = { ...input.actor };
  const output = { ...input.output };
  if (!Number.isInteger(expectedDraftRevision) || expectedDraftRevision < 0 || expectedDraftRevision >= 2147483647) {
    return { status: 'refused' };
  }
  const owner: ConversationOwnerRef = { tenant: actor.tenant, ownerType: 'ticket', ownerId: ticketId };
  const destination = output.kind === 'conversation' ? output.conversationId : null;
  const result = await executeConversationAi(knex, { actor, output, ticketId, sourceConversationId }, {
    async generate(sources, instructions) {
      const groups = segment(sources, SUMMARY_REQUEST);
      if (!groups) return { status: 'refused' };
      try {
        const draft = await getConversationDraft(knex, actor, owner, destination);
        if (draft.revision !== expectedDraftRevision ||
            (draft.payload && confirmedReplacementRevision !== expectedDraftRevision)) {
          return { status: 'conflict' };
        }
      } catch (error) {
        if (isConversationError(error)) return { status: 'refused' };
        throw error;
      }
      const provider = await resolveConversationAiProvider(actor.tenant);
      if (provider.status === 'unavailable') return provider;
      return generateDraft(provider.generate, instructions, groups);
    },
    complete: (trx, { runId, text, snapshot }) => savePreparedConversationDraft(
      trx, actor, owner, destination,
      { content: text, expectedRevision: expectedDraftRevision, confirmedReplacementRevision },
      { kind: 'synthesis', runId, sourceConversationId, snapshotFingerprint: fingerprint(snapshot) },
    ),
  });

  if (result.status === 'succeeded') {
    return { status: 'succeeded', runId: result.runId, draftRevision: result.value };
  }
  return result;
}
