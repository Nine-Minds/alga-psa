/**
 * The closed-ticket policy for inbound replies, shared by native email replies and
 * Pro email conversations, and the status transition it leads to.
 *
 * Nothing here reads an Enterprise-only column: a caller with a switch of its own
 * reads it and passes the value in as `sideEnabled`.
 */
import type { TenantDb } from '@alga-psa/db';
import type { IEventPublisher } from '@alga-psa/types';
import { ticketStatusClockPatch } from '../../lib/ticketStatusClock';
import { captureTicketTransitionSnapshot, publishTicketTransitionsAfterCommit } from '../../lib/tickets/ticketLifecycleEvents';
import { INBOUND_REPLY_ACK_TIMEOUT_MS } from './inboundReplyAcknowledgementLimit';
import { checkInboundReopenRateLimit, type InboundReopenRateLimitResult } from './inboundReopenRateLimiter';
import {
  resolveInboundReplyAcknowledgementDecider,
  type InboundReplyAckDeciderResult,
} from './inboundReplyAcknowledgementDecider';
import { withTenantAdminTransaction } from './tenantAdminTransaction';

export type InboundReplyReopenPolicyContext = {
  ticketId: string;
  boardId: string;
  statusId: string | null;
  statusIsClosed: boolean;
  ticketIsClosed: boolean;
  closedAt: string | null;
  inboundReplyReopenEnabled: boolean;
  inboundReplyReopenCutoffHours: number;
  inboundReplyReopenStatusId: string | null;
  inboundReplyAiAckSuppressionEnabled: boolean;
  clientId: string | null;
  contactId: string | null;
  attributes: unknown;
};

export type InboundReplyReopenFacts = {
  policy: InboundReplyReopenPolicyContext;
  /** The caller's own switch, on top of the board's reopen option. */
  sideEnabled: boolean;
  receivedAt?: string;
  /** Automatic mail in the narrow sense (`isAutomaticMail`). It never reopens or opens a ticket. */
  automaticMail: boolean;
  /** Any automated signal the caller suppresses a reopen for. Past the cutoff it does not count. */
  automated: boolean;
  senderIsInternal: boolean;
};

export type InboundReplyReopenScreening =
  | 'ticket_open'
  | 'reopen_disabled'
  | 'side_disabled'
  | 'past_cutoff'
  | 'automated'
  /** Still a candidate, but the reply has to be classified as an acknowledgment or not. */
  | 'needs_acknowledgement_check'
  | 'eligible';

export type InboundReplyReopenTarget = { statusId: string; source: 'explicit' | 'board_default' };

export type InboundReplyReopenDecision = {
  result:
    | Exclude<InboundReplyReopenScreening, 'needs_acknowledgement_check' | 'eligible'>
    | 'acknowledgement'
    | 'rate_limited'
    | 'no_open_status'
    | 'reopen';
  /** Set when the acknowledgment check applied. */
  acknowledgement?: InboundReplyAckDeciderResult;
  /** Set when a reopen attempt was counted. */
  rateLimit?: InboundReopenRateLimitResult;
  /** Set for `reopen`. */
  target?: InboundReplyReopenTarget;
};

function normalizePositiveInteger(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.max(1, Math.floor(parsed));
}

function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function isClosedTicketBeyondReopenCutoff(params: {
  closedAt: string | null;
  receivedAt?: string;
  cutoffHours: number;
}): boolean {
  if (!params.closedAt || !params.receivedAt) {
    return false;
  }

  const closedAtMs = new Date(params.closedAt).getTime();
  const receivedAtMs = new Date(params.receivedAt).getTime();
  if (Number.isNaN(closedAtMs) || Number.isNaN(receivedAtMs)) {
    return false;
  }

  const cutoffMs = params.cutoffHours * 60 * 60 * 1000;
  return (receivedAtMs - closedAtMs) > cutoffMs;
}

export async function loadInboundReplyPolicyContext(params: {
  tenantId: string;
  ticketId: string;
  /** Read on the caller's transaction instead of a new one. */
  connection?: any;
  /** Hold the ticket row until the caller commits, so only one caller sees it closed. */
  lockTicket?: boolean;
}): Promise<InboundReplyReopenPolicyContext | null> {
  return withTenantAdminTransaction(params.tenantId, async (_trx: any, db: any) => {
    const ticketQuery = db.table('tickets')
      .select(
        'ticket_id',
        'board_id',
        'status_id',
        'is_closed',
        'closed_at',
        'client_id',
        'contact_name_id',
        'attributes',
      )
      .where('ticket_id', params.ticketId);
    // NO KEY UPDATE stays compatible with the key locks new comments take on the ticket.
    if (params.lockTicket) ticketQuery.forNoKeyUpdate();
    const ticket = await ticketQuery.first();

    if (!ticket?.ticket_id || !ticket?.board_id) {
      return null;
    }

    const status = ticket.status_id
      ? await db.table('statuses')
          .select('is_closed')
          .where({
            status_id: ticket.status_id,
          })
          .first()
      : null;

    const board = await db.table('boards')
      .select(
        'inbound_reply_reopen_enabled',
        'inbound_reply_reopen_cutoff_hours',
        'inbound_reply_reopen_status_id',
        'inbound_reply_ai_ack_suppression_enabled',
      )
      .where({
        board_id: ticket.board_id,
      })
      .first();

    const statusIsClosed = Boolean(status?.is_closed);
    const ticketIsClosed = ticket.is_closed === null || ticket.is_closed === undefined
      ? statusIsClosed
      : Boolean(ticket.is_closed);

    return {
      ticketId: ticket.ticket_id,
      boardId: ticket.board_id,
      statusId: ticket.status_id ?? null,
      statusIsClosed,
      ticketIsClosed,
      closedAt: toIsoOrNull(ticket.closed_at),
      inboundReplyReopenEnabled: Boolean(board?.inbound_reply_reopen_enabled),
      inboundReplyReopenCutoffHours: normalizePositiveInteger(board?.inbound_reply_reopen_cutoff_hours, 168),
      inboundReplyReopenStatusId: board?.inbound_reply_reopen_status_id ?? null,
      inboundReplyAiAckSuppressionEnabled: Boolean(board?.inbound_reply_ai_ack_suppression_enabled),
      clientId: ticket.client_id ?? null,
      contactId: ticket.contact_name_id ?? null,
      attributes: ticket.attributes,
    };
  }, params.connection);
}

/** The part of the policy that needs no I/O, in order. The first rule that stops the reopen wins. */
export function screenInboundReplyReopen(facts: InboundReplyReopenFacts): InboundReplyReopenScreening {
  const { policy } = facts;
  if (!policy.ticketIsClosed) return 'ticket_open';
  if (!policy.inboundReplyReopenEnabled) return 'reopen_disabled';
  if (!facts.sideEnabled) return 'side_disabled';
  // Before the cutoff, so that a late bounce or auto-reply never opens a ticket.
  if (facts.automaticMail) return 'automated';
  if (isClosedTicketBeyondReopenCutoff({
    closedAt: policy.closedAt,
    receivedAt: facts.receivedAt,
    cutoffHours: policy.inboundReplyReopenCutoffHours,
  })) return 'past_cutoff';
  if (facts.automated) return 'automated';
  if (!facts.senderIsInternal && policy.inboundReplyAiAckSuppressionEnabled) return 'needs_acknowledgement_check';
  return 'eligible';
}

const UNDECIDED_REASONS: ReadonlySet<InboundReplyAckDeciderResult['reason']> = new Set([
  'ai_failed',
  'ai_timed_out',
  'ai_invalid_output',
  'addon_lookup_failed',
  'ee_module_unavailable',
]);

/**
 * Always answers, within the time limit. When the check cannot decide, the answer is
 * NOT_ACK, so the reply reopens the ticket as it would without the check.
 */
export async function classifyInboundReplyAcknowledgement(input: {
  tenantId: string;
  boardId: string;
  ticketId: string;
  subject?: string;
  text: string;
}): Promise<InboundReplyAckDeciderResult> {
  const undecided = (reason: 'ai_failed' | 'ai_timed_out', error: unknown): InboundReplyAckDeciderResult => ({
    decision: 'NOT_ACK',
    source: 'ee_ai',
    attempted: true,
    reason,
    model: null,
    rawOutput: null,
    error: error instanceof Error ? error.message : String(error),
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<InboundReplyAckDeciderResult>((resolve) => {
    timer = setTimeout(
      () => resolve(undecided('ai_timed_out', 'Acknowledgment check timed out')),
      INBOUND_REPLY_ACK_TIMEOUT_MS,
    );
  });
  const answer = (async () => {
    const decider = await resolveInboundReplyAcknowledgementDecider();
    return decider.decide(input);
  })().catch((error) => undecided('ai_failed', error));

  const result = await Promise.race([answer, timedOut]);
  clearTimeout(timer);

  if (UNDECIDED_REASONS.has(result.reason)) {
    // Identifiers and the reason only: never the message, an address or the provider's error.
    console.warn('inbound reply acknowledgment check could not decide; treating the reply as NOT_ACK', {
      tenantId: input.tenantId,
      ticketId: input.ticketId,
      boardId: input.boardId,
      reason: result.reason,
    });
  }
  return result;
}

/**
 * Whether the board's acknowledgment check applies to a reply that would reopen a bundle
 * master. `facts` describe the ticket that was replied to, which may itself be open.
 */
export function bundleMasterAcknowledgementApplies(
  facts: Pick<InboundReplyReopenFacts, 'policy' | 'automaticMail' | 'automated' | 'senderIsInternal'>,
): boolean {
  return screenInboundReplyReopen({
    ...facts,
    policy: { ...facts.policy, ticketIsClosed: true },
    sideEnabled: true,
  }) === 'needs_acknowledgement_check';
}

/** What a reopen activity records about the check: no message text and no provider error. */
export function acknowledgementActivityDetails(result: InboundReplyAckDeciderResult | undefined) {
  return result
    ? { acknowledgement_check: { decision: result.decision, reason: result.reason, attempted: result.attempted } }
    : {};
}

/** Null when the board has neither a usable explicit status nor a default one. */
async function resolveBoardReopenStatusTarget(params: {
  tenantId: string;
  boardId: string;
  explicitStatusId: string | null;
  connection?: any;
}): Promise<InboundReplyReopenTarget | null> {
  const { TicketModel } = await import('../../models/ticketModel');

  return withTenantAdminTransaction(params.tenantId, async (trx: any, db: any) => {
    if (params.explicitStatusId) {
      const explicitStatus = await db.table('statuses')
        .select('status_id', 'is_closed')
        .where({
          board_id: params.boardId,
          status_id: params.explicitStatusId,
          status_type: 'ticket',
        })
        .first();

      if (explicitStatus?.status_id && !explicitStatus.is_closed) {
        return {
          statusId: explicitStatus.status_id,
          source: 'explicit' as const,
        };
      }
    }

    const defaultStatusId = await TicketModel.getDefaultStatusId(params.tenantId, trx, params.boardId);
    return defaultStatusId ? { statusId: defaultStatusId, source: 'board_default' as const } : null;
  }, params.connection);
}

/**
 * Decide whether an inbound reply reopens its ticket. The order is: ticket closed,
 * board switch, side switch, automatic mail, cutoff, other automated signals,
 * internal sender, acknowledgment, rate limit, target status. It writes nothing to
 * the ticket, but it counts a reopen attempt against the ticket's rate limit, so call
 * it once per accepted reply.
 */
export async function decideInboundReplyReopen(params: InboundReplyReopenFacts & {
  tenantId: string;
  ticketId: string;
  /** The cleaned reply, as the acknowledgment check may send it to an AI model. */
  reply: { subject?: string; text: string };
  /** A classification the caller already has, e.g. made before it took row locks. */
  acknowledgement?: InboundReplyAckDeciderResult;
  connection?: any;
}): Promise<InboundReplyReopenDecision> {
  const { tenantId, ticketId, policy } = params;
  const screening = screenInboundReplyReopen(params);
  if (screening !== 'eligible' && screening !== 'needs_acknowledgement_check') return { result: screening };

  let acknowledgement: InboundReplyAckDeciderResult | undefined;
  if (screening === 'needs_acknowledgement_check') {
    acknowledgement = params.acknowledgement ?? await classifyInboundReplyAcknowledgement({
      tenantId,
      boardId: policy.boardId,
      ticketId,
      subject: params.reply.subject,
      text: params.reply.text,
    });
    if (acknowledgement.decision === 'ACK') return { result: 'acknowledgement', acknowledgement };
  }

  // RFC 5230 backstop: cap inbound-triggered reopens per ticket per window so that an
  // auto-responder which slips past the auto-reply header detection cannot drive a
  // runaway reopen loop. Only consulted on the reopen path so ordinary comment-only
  // replies are not counted. Fails closed (see inboundReopenRateLimiter).
  const rateLimit = await checkInboundReopenRateLimit({ tenantId, ticketId });
  if (!rateLimit.allowed) return { result: 'rate_limited', acknowledgement, rateLimit };

  const target = await resolveBoardReopenStatusTarget({
    tenantId,
    boardId: policy.boardId,
    explicitStatusId: policy.inboundReplyReopenStatusId,
    connection: params.connection,
  });
  return target
    ? { result: 'reopen', acknowledgement, rateLimit, target }
    : { result: 'no_open_status', acknowledgement, rateLimit };
}

export async function applyInboundReplyReopenTransition(params: {
  tenantId: string;
  ticketId: string;
  statusId: string;
  updatedByUserId?: string;
  /** The check that let this reply reopen, recorded on the reopen activity. */
  acknowledgement?: InboundReplyAckDeciderResult;
  existingConnection?: any;
  /** Durable-path outbox publisher; the status event is enqueued in the same transaction. */
  eventPublisher?: IEventPublisher;
}): Promise<void> {
  const {
    writeTicketActivity,
    TICKET_ACTIVITY_EVENT,
    TICKET_ACTIVITY_ENTITY,
    TICKET_ACTIVITY_ACTOR,
    TICKET_ACTIVITY_SOURCE,
  } = await import('../../lib/ticketActivity/index');

  await withTenantAdminTransaction(
    params.tenantId,
    async (trx: any, db: TenantDb) => {
    const previous = await db.table('tickets')
      .select('status_id')
      .where({ ticket_id: params.ticketId })
      .first();
    const beforeSnapshot = await captureTicketTransitionSnapshot(trx, params.tenantId, params.ticketId);

    const [stamped] = await db.table('tickets')
      .where({ ticket_id: params.ticketId })
      // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
      .update({
        status_id: params.statusId,
        ...ticketStatusClockPatch(trx, params.statusId),
        is_closed: false,
        closed_at: null,
        closed_by: null,
        // Timeline: the REOPENED entry below is written at this exact stamp (read back, not re-clocked).
        updated_at: trx.fn.now(),
        updated_by: params.updatedByUserId ?? null,
      })
      .returning('updated_at');

    // Reopen activity row. Source is inbound_email even though we don't have
    // an email contact_id here — the reopen was triggered by inbound mail.
    await writeTicketActivity(trx, {
      tenant: params.tenantId,
      ticketId: params.ticketId,
      eventType: TICKET_ACTIVITY_EVENT.REOPENED,
      entityType: TICKET_ACTIVITY_ENTITY.TICKET,
      entityId: params.ticketId,
      actor: {
        actorType: TICKET_ACTIVITY_ACTOR.SYSTEM,
        userId: params.updatedByUserId ?? null,
      },
      source: TICKET_ACTIVITY_SOURCE.INBOUND_EMAIL,
      occurredAt: stamped?.updated_at ?? undefined,
      changes: {
        status_id: { old: previous?.status_id ?? null, new: params.statusId },
        closed_at: { old: null, new: null },
      },
      details: {
        reopen_trigger: 'inbound_email_reply',
        ...acknowledgementActivityDetails(params.acknowledgement),
      },
    });

    if (beforeSnapshot) {
      await publishTicketTransitionsAfterCommit(trx, {
        tenant: params.tenantId,
        before: beforeSnapshot,
        actorUserId: params.updatedByUserId,
        publisher: params.eventPublisher,
      });
    }
  },
    params.existingConnection
  );
}
