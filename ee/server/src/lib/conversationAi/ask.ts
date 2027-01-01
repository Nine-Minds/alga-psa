import '@alga-psa/tickets/lib/conversations/registerTicketConversationAccess';
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { ConversationAudience } from '@alga-psa/conversations';
import { tenantDb } from '@alga-psa/db';
import type { ISO8601String } from '@alga-psa/types';
import {
  isConversationUuid, publishConversationAiExchange, type ConversationActor, type ConversationMessagePublication,
} from '@alga-psa/conversations/server';
import { createTicketRichTextParagraph } from '@alga-psa/tickets/lib/ticketRichText';
import { admitConversationAiDestination, discoverConversationAiSources } from './context';
import { resolveConversationAiProvider } from './provider';
import { CONVERSATION_AI_RUNS, runConversationAi } from './run';

/**
 * Budget for the serialized sources array. Threads are ordered by newest
 * admitted message (thread UUID breaks ties). Each thread is sent whole, oldest
 * message first, or skipped in favor of older threads that fit. With no material
 * left to send, the request is refused.
 */
export const ASK_AI_SOURCE_BUDGET_BYTES = 24 * 1024;
const QUESTION_MAX_BYTES = 4096;
const ANSWER_MAX_BYTES = 24 * 1024;
const REQUEST_FIELDS = new Set(['actor', 'ticketId', 'conversationId', 'operationId', 'question', 'sourceConversationIds']);
const INSTRUCTIONS = 'Answer the technician’s question using the supplied conversation messages. State when the reference data does not support an answer. Return plain text.';

export interface AskAiDestination {
  /** Pass only the authenticated server session identity. */
  actor: ConversationActor;
  ticketId: string;
  conversationId: string;
}

export interface AskAiRequest extends AskAiDestination {
  operationId: string;
  question: string;
  /** Undefined selects all eligible named conversations. An empty list refuses. */
  sourceConversationIds?: readonly string[];
}

export interface AskAiSourceOption {
  conversationId: string;
  name: string;
  audience: ConversationAudience;
  createdAt: ISO8601String;
}

export type AskAiResult =
  | { status: 'succeeded'; question: ConversationMessagePublication; answer: ConversationMessagePublication }
  | { status: 'refused' | 'conflict' | 'running' | 'failed' | 'discarded' };

const snapshot = { isolationLevel: 'repeatable read' } as const;

function coordinates({ actor, ticketId, conversationId }: AskAiDestination) {
  return {
    actor: { ...actor }, ticketId: ticketId.toLowerCase(),
    output: { kind: 'conversation' as const, conversationId: conversationId.toLowerCase() },
  };
}

export async function listAskAiSources(knex: Knex, input: AskAiDestination): Promise<AskAiSourceOption[] | null> {
  if (knex.isTransaction || !isConversationUuid(input.ticketId) || !isConversationUuid(input.conversationId)) return null;
  const destination = coordinates(input);
  return knex.transaction(trx => discoverConversationAiSources(trx, destination), snapshot).catch(() => null);
}

function validText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0') &&
    !/\p{Surrogate}/u.test(value) && Buffer.byteLength(value) <= maxBytes;
}

function plainTextNote(text: string): string {
  return JSON.stringify(createTicketRichTextParagraph(text));
}

/**
 * Publishes the exchange only on success. The answer stores the server's budget
 * disclosure before the model text. Retry a running operation with the same ID;
 * a new attempt after a terminal failure uses a fresh operation ID.
 */
export async function askConversationAi(knex: Knex, input: AskAiRequest): Promise<AskAiResult> {
  const { question, sourceConversationIds } = input;
  if (knex.isTransaction || Object.keys(input).some(key => !REQUEST_FIELDS.has(key)) ||
      !isConversationUuid(input.operationId) || !isConversationUuid(input.ticketId) || !isConversationUuid(input.conversationId) || !validText(question, QUESTION_MAX_BYTES) ||
      (sourceConversationIds !== undefined && (!Array.isArray(sourceConversationIds) ||
        !sourceConversationIds.length || !sourceConversationIds.every(isConversationUuid)))) return { status: 'refused' };

  const selection = sourceConversationIds?.map(id => id.toLowerCase()).sort();
  if (selection && new Set(selection).size !== selection.length) return { status: 'refused' };
  const destination = coordinates(input);
  const { actor, ticketId, output } = destination;
  const { conversationId } = output;
  const operationId = input.operationId.toLowerCase();
  const owner = { tenant: actor.tenant, ownerType: 'ticket' as const, ownerId: ticketId };
  const requestFingerprint = createHash('sha256').update(JSON.stringify([
    actor.userId.toLowerCase(), ticketId, conversationId, question, selection ?? null,
  ])).digest('hex');

  // Replay stays behind the same destination admission even if the original
  // sources have since changed or the model provider is unavailable.
  const readExisting = () => knex.transaction(async (trx): Promise<AskAiResult | null> => {
    if (!await admitConversationAiDestination(trx, destination)) return { status: 'refused' };
    const db = tenantDb(trx, owner.tenant);
    const run = await db.table(CONVERSATION_AI_RUNS).where({ operation_id: operationId })
      .first('run_id', 'request_fingerprint', 'status');
    const receipts = () => db.table('conversation_message_publications');
    if (!run || run.status === 'discarded') {
      const receipt = await receipts().where({ operation_id: operationId }).first('operation_id');
      if (receipt) return { status: 'conflict' };
    }
    if (!run) return null;
    if (run.request_fingerprint !== requestFingerprint) return { status: 'conflict' };
    if (run.status === 'running' || run.status === 'failed' || run.status === 'discarded') return { status: run.status };
    if (run.status !== 'succeeded') return { status: 'refused' };
    const rows = await receipts().where({
      conversation_id: conversationId, owner_type: owner.ownerType, owner_id: ticketId, author_id: actor.userId,
    }).whereIn('operation_id', [operationId, run.run_id]).select('operation_id', 'comment_id', 'thread_id');
    const asked = rows.find(row => row.operation_id === operationId);
    const answered = rows.find(row => row.operation_id === run.run_id);
    if (!asked?.thread_id || !answered || asked.thread_id !== answered.thread_id) return { status: 'discarded' };
    return {
      status: 'succeeded',
      question: { commentId: asked.comment_id, threadId: asked.thread_id },
      answer: { commentId: answered.comment_id, threadId: answered.thread_id },
    };
  }, snapshot).catch((): AskAiResult => ({ status: 'refused' }));

  const existing = await readExisting();
  if (existing) return existing;

  let published: Awaited<ReturnType<typeof publishConversationAiExchange>> | undefined;
  const result = await runConversationAi(knex, {
    ...destination, candidateCommentIds: [], instructions: INSTRUCTIONS, request: question,
  }, async modelInput => {
    const provider = await resolveConversationAiProvider(actor.tenant);
    if (provider.status === 'unavailable') return { text: null, requestedTools: false, stopped: false };
    const answer = await provider.generate(modelInput);
    return validText(answer.text, ANSWER_MAX_BYTES) ? answer : { ...answer, text: null };
  }, {
    operationId,
    requestFingerprint,
    sourceConversationIds: selection,
    budget: ASK_AI_SOURCE_BUDGET_BYTES,
    async publish(trx, { runId, text, omittedThreads, omittedMessages }) {
      const disclosure = omittedThreads
        ? `Context limit: omitted ${omittedThreads} eligible thread(s) containing ${omittedMessages} message(s).\n\n`
        : '';
      published = await publishConversationAiExchange(trx, actor, owner, conversationId,
        { operationId, content: plainTextNote(question) },
        { operationId: runId, content: plainTextNote(disclosure + text.trim()) });
    },
  });
  if (result.status === 'succeeded' && published) return { status: 'succeeded', ...published };
  // The unique run claim can lose to a concurrent request with this operation ID.
  if (result.status === 'refused') return await readExisting() ?? { status: 'refused' };
  if (result.status === 'discarded' && (await readExisting())?.status === 'conflict') return { status: 'conflict' };
  return { status: result.status === 'failed' ? 'failed' : 'discarded' };
}
