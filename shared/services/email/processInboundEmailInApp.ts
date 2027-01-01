import { InboundRetryLaterError, isInboundRetryLaterError } from './inboundRetryLaterError';
import { countNonInlineAttachments } from './countNonInlineAttachments';
import { classifyReplyToken, coManagedDeliverySeam, coManagedInboundCommentSeam, coManagedInboundOperationId, parseCm2Metadata } from '../../lib/coManagedDelivery';
import { resolveCommentAudienceForRead, type CommentAudience } from '../../lib/commentAudience';
import { readNotificationAudience, resolveInboundReplyAudience } from '../../lib/notificationAudience';
import type { TenantDb } from '@alga-psa/db';
import { runWithWriteOrigin } from '@alga-psa/db/writeOrigin';
import { htmlToVisibleText } from '../../lib/email/replyParser';
import type { EmailMessageDetails } from '../../interfaces/inbound-email.interfaces';
import type { IEventPublisher } from '@alga-psa/types';
import type { InboundEmailExecutionOptions } from '../../workflow/actions/emailWorkflowActions';
import { createHash, randomUUID } from 'node:crypto';
import { ticketStatusClockPatch } from '../../lib/ticketStatusClock';
import { extractEmailDomain, normalizeEmailAddress } from '../../lib/email/addressUtils';
import { contactEmailMatch } from '../../lib/email/contactEmailMatch';
import { analyzeForwardedSender, isForwardedSenderResolutionEnabled } from '../../lib/email/forwardedMessage';
import {
  detectAutomatedInboundMessage,
  extractRelevantInboundHeaders,
  type AutomatedMessageSignal,
} from '../../lib/email/automatedMessage';
import { isMailboxOriginProven } from '../../lib/email/mailboxOrigin';
import { classifySubjectPrefix } from '../../lib/email/subjectPrefix';
import { buildMailboxOwnerReplyMetadata } from '../../lib/tickets/mailboxOwnerReply';
import {
  checkInboundReopenRateLimit,
  type InboundReopenRateLimitResult,
} from './inboundReopenRateLimiter';
import { canArchiveOriginalEmail, processInboundEmailArtifactsBestEffort } from './processInboundEmailArtifacts';
import {
  applyEmbeddedImageUrlMappingsToStoredBodies,
  blocksFromEmailBody,
} from './inboundEmbeddedImageUrlRewrite';
import {
  hasSubstantiveReplyContent,
  newTicketBodyForDescription,
  replyBodyForComment,
} from './inboundReplyBody';
import {
  buildInboundWatchListRecipients,
  getActiveWatchListEmails,
  mergeTicketWatchListRecipients,
  setTicketWatchListOnAttributes,
  type TicketWatchListRecipientInput,
} from '../../lib/tickets/watchList';
import { getTicketOneOffRecipients } from '../../lib/tickets/commentEmailRecipients';
import {
  resolveInboundReplyAcknowledgementDecider,
  type InboundReplyAckDeciderResult,
} from './inboundReplyAcknowledgementDecider';
import { evaluateInboundEmailRules } from './inboundEmailRules';
import { normalizeRfc822MessageId, rfcMessageIdLookupForms } from './inboundEmailIdentity';
import { captureTicketTransitionSnapshot, publishTicketTransitionsAfterCommit } from '../../lib/tickets/ticketLifecycleEvents';
import { withTenantAdminTransaction } from './tenantAdminTransaction';
import { commitInboundConversationQuarantine, QUARANTINE_REASONS, surfaceInboundQuarantine, type QuarantineReason } from './inboundQuarantine';
import {
  admitTicketConversationInbound,
  isTicketConversationReplyToken,
  openTicketConversationArtifactDestination,
} from './ticketConversationInboundAdmission';

export { QUARANTINE_REASONS };
export type { QuarantineReason };
import { associateAssetWithTicket } from '../assets/assetTicketAssociation';
import {
  detectOutboundNotificationLoop,
  detectThreadHeaderSelfAutomatedLoop,
  type NotificationLoopDetectionResult,
} from './notificationLoopDetection';
import {
  contactDkimAlignedFromEvidence,
  trustedAuthBlocksFromEvidence,
  isMicrosoftIntraOrgSender,
  allowsInternalSenderAttribution,
  senderAuthResultsFromEvidence,
} from '../../lib/email/senderAuthVerification';
import {
  evaluateContactAttribution,
  parseArcAuthenticationResults,
  type ArcSealVerdict,
  type InboundAuthTrustPolicy,
} from '../../lib/email/authResultsChain';

export interface ProcessInboundEmailInAppInput {
  tenantId: string;
  providerId: string;
  emailData: EmailMessageDetails;
  /**
   * The inbox's trusted-gateway policy and the ARC seal verdict computed from the
   * raw MIME (see inboundAuthTrust.ts). Absent means mode `off`, i.e. only the
   * receiving MTA's own Authentication-Results block can attribute a contact.
   */
  inboundAuthTrust?: {
    policy: InboundAuthTrustPolicy;
    arcSeal?: ArcSealVerdict | null;
  };
}

async function logInboundSenderAuthFailure(input: {
  tenantId: string;
  providerId: string;
  emailId: string;
  senderEmail: string;
  authResults: unknown;
}): Promise<void> {
  try {
    const { withAdminTransaction, tenantDb } = await import('@alga-psa/db');
    await withAdminTransaction(async (trx: any) => {
      await tenantDb(trx, input.tenantId).table('audit_logs').insert({
        audit_id: randomUUID(),
        tenant: input.tenantId,
        operation: 'inbound_email_internal_sender_auth_failed',
        table_name: 'email_providers',
        record_id: input.providerId,
        changed_data: {},
        details: { emailId: input.emailId, senderEmail: input.senderEmail, authResults: input.authResults },
        timestamp: new Date().toISOString(),
      });
    });
  } catch (error) {
    // Security logging must not discard the inbound message; the identity gate
    // remains fail-closed even if the audit store is temporarily unavailable.
    console.error('Failed to persist inbound sender-auth security event', { ...input, error });
  }
}

export interface ProcessInboundEmailInAppOptions {
  collectDiagnostics?: boolean;
  /** Legacy Gmail loads raw MIME only when conversation admission needs a digest. */
  loadSourceSha256?: () => Promise<string>;
  /**
   * Durable pipeline execution. When present, all ticket/comment/watch-list/
   * reopen writes execute inside the provided transaction with the injected
   * outbox event publishers, and inline artifact processing is deferred to the
   * artifact ledger. The caller owns transaction commit and effects/outbox/inbox
   * terminal writes.
   */
  durableExecution?: {
    mode: 'shadow' | 'enforce';
    trx: any;
    inboxId: string;
    eventPublishers?: {
      ticket?: IEventPublisher;
      comment?: IEventPublisher;
      contact?: IEventPublisher;
    };
  };
}

/** Why a message from the connected mailbox's own address was not recorded on a ticket. */
type OwnerReplyFailedGate =
  | 'automated'
  | 'not_a_reply'
  | 'origin_unproven'
  | 'co_managed_token'
  | 'outbound_ledger'
  | 'no_ticket_match'
  | 'client_contact_address'
  | 'narrower_audience'
  | 'audience_refused';

export interface ProcessInboundEmailInAppDiagnostics extends Record<string, unknown> {
  /** Present only when the From is the connected mailbox address and the message has reply signals. */
  ownerReply?: {
    eligible: boolean;
    failedGate: OwnerReplyFailedGate | null;
    /** Nobody on the client side was addressed, so the reply was stored as an internal note. */
    internalNote?: true;
  };
  senderResolution?: {
    autoCreatedContactId: string | null;
    autoCreateSkipReason: 'auto_create_disabled' | 'auth_not_aligned' | 'automated' | 'provider_mailbox' | 'exists_elsewhere' | 'client_inactive' | 'error' | null;
  };
  parser: {
    confidence: number | null;
    strategy: string | null;
    heuristics: string[];
    warnings: string[];
    parseError: string | null;
    tokenPresent: boolean;
    replyTokenHash: string | null;
    replyTokenSuffix: string | null;
  };
  headersSnapshot: {
    messageId: string;
    threadId: string | null;
    inReplyTo: string | null;
    references: string[];
    from: string | null;
    to: string[];
    subject: string | null;
    /** Standards-relevant headers (Auto-Submitted, Precedence, List-*, etc.) for loop diagnostics. */
    relevantHeaders?: Record<string, string>;
  };
  threading: {
    tokenLookupAttempted: boolean;
    tokenLookupMatched: boolean;
    tokenLookupMissReason: 'token_missing' | 'token_not_found' | 'token_lookup_error' | null;
    tokenLookupError: string | null;
    headerLookupAttempted: boolean;
    headerLookupMatched: boolean;
    headerLookupMissReason: 'header_no_match' | 'header_lookup_error' | null;
    headerLookupError: string | null;
    matchedBy: 'reply_token' | 'thread_headers' | null;
    matchedTicketId: string | null;
    matchedCommentId: string | null;
    threadId: string | null;
    inReplyTo: string | null;
    references: string[];
    originalMessageIdCandidate: string | null;
    failureReason:
      | 'invalid_email_data'
      | 'missing_defaults'
      | 'self_notification'
      | 'notification_loop'
      | 'rule_skip'
      | 'new_ticket_created'
      | 'deduped'
      | 'quarantined'
      | 'co_managed_token_unserved'
      | null;
  };
  /**
   * Present only when `outcome.reason === 'notification_loop'`: the composite
   * evidence that decided this was our own outbound notification looping back
   * into a connected mailbox (directly, or through a group, alias or forwarding
   * rule), not genuine correspondence. See
   * `notificationLoopDetection.ts` for what each field means.
   */
  notificationLoop?: NotificationLoopDetectionResult;
  outcome?: {
    kind: 'skipped' | 'deduped' | 'replied' | 'created' | 'quarantined' | 'conversation_accepted';
    matchedBy?: 'reply_token' | 'thread_headers';
    ticketId?: string;
    ticketNumber?: string;
    commentId?: string;
    dedupeKey?: string;
    reason?: QuarantineReason | 'missing_defaults' | 'invalid_email_data' | 'self_notification' | 'notification_loop' | 'rule_skip';
    rule?: { ruleId: string; ruleName: string };
  };
}

type ProcessInboundEmailInAppBaseResult =
  | {
      outcome: 'skipped';
      reason: 'missing_defaults' | 'invalid_email_data' | 'self_notification' | 'notification_loop' | 'rule_skip';
      rule?: { ruleId: string; ruleName: string };
      /** A mailbox owner's reply that matched no ticket yet; the caller may look again (`nextTicketWaitMs`). */
      ticketMayFollow?: true;
    }
  | {
      outcome: 'deduped';
      dedupeKey: string;
      ticketId?: string;
      commentId?: string;
    }
  | {
      outcome: 'replied';
      matchedBy: 'reply_token' | 'thread_headers';
      ticketId: string;
      commentId: string;
    }
  | {
      outcome: 'created';
      ticketId: string;
      ticketNumber?: string;
      commentId: string;
    }
  | {
      outcome: 'quarantined';
      reason: QuarantineReason;
      ticketId: string | null;
      matchedBy: 'thread_headers' | 'reply_token' | null;
    }
  | { outcome: 'conversation_accepted' };

export type ProcessInboundEmailInAppResult = ProcessInboundEmailInAppBaseResult & {
  diagnostics?: ProcessInboundEmailInAppDiagnostics;
};

const REPLY_TOKEN_SUFFIX_LENGTH = 8;

function getReplyTokenFingerprint(token?: string): {
  replyTokenHash: string | null;
  replyTokenSuffix: string | null;
} {
  const trimmedToken = typeof token === 'string' ? token.trim() : '';
  if (!trimmedToken) {
    return {
      replyTokenHash: null,
      replyTokenSuffix: null,
    };
  }

  return {
    replyTokenHash: createHash('sha256').update(trimmedToken).digest('hex'),
    replyTokenSuffix: trimmedToken.slice(-REPLY_TOKEN_SUFFIX_LENGTH),
  };
}

type InboundReplyReopenPolicyContext = {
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

type InboundReplyDecisionMetadata = {
  policyEnabled: boolean;
  wasClosedTicketMatch: boolean;
  cutoffHours: number | null;
  cutoffExceeded: boolean;
  senderKind: 'internal' | 'client';
  action: 'reopen' | 'comment_only' | 'new_ticket';
  reopenTargetSource?: 'explicit' | 'board_default' | null;
  reopenTargetStatusId?: string | null;
  /** RFC 3834/5230 automated-message classification used to suppress reopen. */
  automated: AutomatedMessageSignal;
  /** Redis reopen rate-limit outcome; set only when a reopen was otherwise going to apply. */
  reopenRateLimit?: InboundReopenRateLimitResult | null;
  aiSuppression: {
    enabled: boolean;
    attempted: boolean;
    decision: 'ACK' | 'NOT_ACK' | null;
    source: 'default' | 'ee_ai' | null;
    reason: string | null;
    model: string | null;
    error: string | null;
    rawOutput: string | null;
  };
};
function buildDiagnostics(params: {
  emailData: EmailMessageDetails;
  senderEmail: string | null;
  parsedEmail?: any | null;
  parseError?: string | null;
  conversationToken?: string;
}): ProcessInboundEmailInAppDiagnostics {
  const fingerprint = getReplyTokenFingerprint(params.conversationToken);
  if (isTicketConversationReplyToken(params.conversationToken)) fingerprint.replyTokenSuffix = null;

  return {
    parser: {
      confidence: typeof params.parsedEmail?.confidence === 'number' ? params.parsedEmail.confidence : null,
      strategy:
        typeof params.parsedEmail?.strategy === 'string' && params.parsedEmail.strategy.trim()
          ? params.parsedEmail.strategy.trim()
          : null,
      heuristics: Array.isArray(params.parsedEmail?.appliedHeuristics)
        ? params.parsedEmail.appliedHeuristics.filter((value: unknown): value is string => typeof value === 'string')
        : [],
      warnings: Array.isArray(params.parsedEmail?.warnings)
        ? params.parsedEmail.warnings.filter((value: unknown): value is string => typeof value === 'string')
        : [],
      parseError: params.parseError ?? null,
      tokenPresent: Boolean(params.conversationToken),
      replyTokenHash: fingerprint.replyTokenHash,
      replyTokenSuffix: fingerprint.replyTokenSuffix,
    },
    headersSnapshot: {
      messageId: params.emailData.id,
      threadId: params.emailData.threadId ?? null,
      inReplyTo: params.emailData.inReplyTo ?? null,
      references: params.emailData.references ?? [],
      from: params.senderEmail,
      to: (params.emailData.to ?? []).map((recipient) => recipient.email),
      subject: params.emailData.subject ?? null,
      relevantHeaders: extractRelevantInboundHeaders(params.emailData),
    },
    threading: {
      tokenLookupAttempted: Boolean(params.conversationToken),
      tokenLookupMatched: false,
      tokenLookupMissReason: params.conversationToken ? null : 'token_missing',
      tokenLookupError: null,
      headerLookupAttempted: false,
      headerLookupMatched: false,
      headerLookupMissReason: null,
      headerLookupError: null,
      matchedBy: null,
      matchedTicketId: null,
      matchedCommentId: null,
      threadId: params.emailData.threadId ?? null,
      inReplyTo: params.emailData.inReplyTo ?? null,
      references: params.emailData.references ?? [],
      originalMessageIdCandidate: normalizeRfc822MessageId(params.emailData.inReplyTo ?? params.emailData.id),
      failureReason: null,
    },
  };
}

function withDiagnostics<T extends ProcessInboundEmailInAppBaseResult>(
  result: T,
  diagnostics?: ProcessInboundEmailInAppDiagnostics
): ProcessInboundEmailInAppResult {
  if (!diagnostics) {
    return result;
  }

  diagnostics.outcome =
    result.outcome === 'skipped'
      ? { kind: result.outcome, reason: result.reason, ...(result.rule ? { rule: result.rule } : {}) }
      : result.outcome === 'deduped'
        ? {
            kind: result.outcome,
            dedupeKey: result.dedupeKey,
            ticketId: result.ticketId,
            commentId: result.commentId,
          }
        : result.outcome === 'replied'
          ? {
              kind: result.outcome,
              matchedBy: result.matchedBy,
              ticketId: result.ticketId,
              commentId: result.commentId,
            }
          : result.outcome === 'created'
            ? {
                kind: result.outcome,
                ticketId: result.ticketId,
                ticketNumber: result.ticketNumber,
                commentId: result.commentId,
              }
            : result.outcome === 'quarantined'
              ? {
                  kind: result.outcome,
                  ticketId: result.ticketId ?? undefined,
                  matchedBy: result.matchedBy ?? undefined,
                  reason: result.reason,
                }
              : { kind: result.outcome };

  return {
    ...result,
    diagnostics,
  };
}

function extractConversationToken(parsedEmail: any): string | undefined {
  const direct = parsedEmail?.tokens?.conversationToken;
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }
  const nested = parsedEmail?.metadata?.parser?.tokens?.conversationToken;
  if (typeof nested === 'string' && nested.trim()) {
    return nested.trim();
  }
  return undefined;
}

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

/**
 * The addresses an agent Cc'd or Bcc'd on one of this ticket's comments. They
 * were deliberately looped in for a single reply, so a reply from one of them
 * is trusted but never promoted to the ticket watch list.
 */
async function loadTicketOneOffRecipients(tenantId: string, ticketId: string): Promise<Set<string>> {
  try {
    return await withTenantAdminTransaction(tenantId, async (trx: any) =>
      getTicketOneOffRecipients(trx, tenantId, ticketId)
    );
  } catch (error) {
    console.warn('processInboundEmailInApp: one-off recipient lookup failed (continuing)', {
      tenantId,
      ticketId,
      error: error instanceof Error ? error.message : String(error),
    });
    return new Set<string>();
  }
}

async function loadInboundReplyPolicyContext(params: {
  tenantId: string;
  ticketId: string;
}): Promise<InboundReplyReopenPolicyContext | null> {
  return withTenantAdminTransaction(params.tenantId, async (_trx: any, db: any) => {
    const ticket = await db.table('tickets')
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
      .where('ticket_id', params.ticketId)
      .first();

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
  });
}

async function resolveBoardReopenStatusTarget(params: {
  tenantId: string;
  boardId: string;
  explicitStatusId: string | null;
}): Promise<{ statusId: string; source: 'explicit' | 'board_default' }> {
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
    if (!defaultStatusId) {
      throw new Error(`No default open ticket status found for board ${params.boardId}`);
    }

    return {
      statusId: defaultStatusId,
      source: 'board_default' as const,
    };
  });
}

async function applyInboundReplyReopenTransition(params: {
  tenantId: string;
  ticketId: string;
  statusId: string;
  updatedByUserId?: string;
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

    await db.table('tickets')
      .where({ ticket_id: params.ticketId })
      // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
      .update({
        status_id: params.statusId,
        ...ticketStatusClockPatch(trx, params.statusId),
        is_closed: false,
        closed_at: null,
        closed_by: null,
        updated_at: trx.fn.now(),
        updated_by: params.updatedByUserId ?? null,
      });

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
      changes: {
        status_id: { old: previous?.status_id ?? null, new: params.statusId },
        closed_at: { old: null, new: null },
      },
      details: {
        reopen_trigger: 'inbound_email_reply',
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

function buildDedupeKey(input: ProcessInboundEmailInAppInput): string {
  return `inbound-email:${input.tenantId}:${input.providerId}:${input.emailData.id}`;
}

/**
 * Canonical form for a message-id value persisted into `email_metadata`.
 * Applies the same RFC normalizer used by every lookup so stored keys and
 * lookup keys can never disagree on bracketing or domain case.
 */
function normalizeStoredMessageId(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value.trim()) {
    return value ?? null;
  }
  return normalizeRfc822MessageId(value) ?? value;
}

/**
 * Whether the comment an inbound email became is readable in the client
 * portal. Asked only when that email carried an embedded image; a failure is
 * reported by the caller, which keeps the images staff-only.
 */
async function isClientVisibleComment(tenantId: string, commentId: unknown): Promise<boolean> {
  if (typeof commentId !== 'string' || !commentId) return false;
  return withTenantAdminTransaction(tenantId, async (_trx: any, db: any) => {
    const comment = await db.table('comments').where({ comment_id: commentId }).first('is_internal');
    return Boolean(comment) && comment.is_internal === false;
  });
}

async function findExistingEmailComment(params: {
  tenantId: string;
  ticketId: string;
  messageId: string;
  sourceSha256?: string;
}): Promise<string | null> {
  return withTenantAdminTransaction(params.tenantId, async (_trx: any, db: any) => {
    const forms = rfcMessageIdLookupForms(params.messageId);
    if (forms.length === 0) {
      return null;
    }
    const row = await db.table('comments as c')
      .select('c.comment_id as commentId')
      .where('c.ticket_id', params.ticketId)
      .andWhere(function (this: any) {
        for (const form of forms) {
          this.orWhereRaw("(c.metadata->'email'->>'messageId' = ? OR c.metadata->>'messageId' = ?) AND (c.metadata->'email'->>'sourceSha256' = ? OR c.metadata->'email'->>'sourceSha256' IS NULL)", [form, form, params.sourceSha256 || null]);
        }
      })
      .first();
    return row?.commentId ?? null;
  });
}

/**
 * A comment of this ticket stored from the same RFC Message-ID, whatever its source bytes. Only for
 * a mailbox owner's reply, whose sent copy and group copy differ in bytes: for any other sender a
 * reused Message-ID with a different digest is a different message (see findExistingEmailComment).
 * `ownerReplyByUserId` narrows it to a reply already recorded for that user as mailbox owner.
 */
async function findExistingCommentByMessageId(params: {
  tenantId: string;
  ticketId: string;
  messageId: string;
  ownerReplyByUserId?: string;
}): Promise<string | null> {
  const forms = rfcMessageIdLookupForms(params.messageId);
  if (forms.length === 0) return null;
  return withTenantAdminTransaction(params.tenantId, async (_trx: any, db: any) => {
    const query = db.table('comments as c')
      .select('c.comment_id as commentId')
      .where('c.ticket_id', params.ticketId)
      .whereRaw("(c.metadata->'email'->>'messageId' = ANY(?) OR c.metadata->>'messageId' = ANY(?))", [forms, forms]);
    if (params.ownerReplyByUserId) {
      query.where('c.user_id', params.ownerReplyByUserId).whereRaw("c.metadata->'mailboxOwnerReply' IS NOT NULL");
    }
    const row = await query.first();
    return row?.commentId ?? null;
  });
}

async function isActiveUser(tenantId: string, userId: string): Promise<boolean> {
  return withTenantAdminTransaction(tenantId, async (_trx: any, db: any) => {
    const user = await db.table('users').where({ user_id: userId }).first('is_inactive');
    return Boolean(user) && !user.is_inactive;
  });
}

async function isInternalCommentThread(tenantId: string, threadId: string): Promise<boolean> {
  return withTenantAdminTransaction(tenantId, async (_trx: any, db: any) => {
    const thread = await db.table('comment_threads').where({ thread_id: threadId }).first('is_internal');
    return Boolean(thread?.is_internal);
  });
}

/** Those of the given addresses that belong to this tenant's own side: staff users and connected mailboxes. */
async function findOwnSideAddresses(tenantId: string, addresses: string[]): Promise<Set<string>> {
  return withTenantAdminTransaction(tenantId, async (_trx: any, db: any) => {
    const users = await db.table('users')
      .select('email')
      .where({ user_type: 'internal' })
      .whereRaw('lower(email) = ANY(?)', [addresses]);
    const mailboxes = await db.table('email_providers')
      .select('mailbox as email')
      .whereRaw('lower(mailbox) = ANY(?)', [addresses]);
    return new Set<string>([...users, ...mailboxes].map((row: any) => String(row.email).toLowerCase()));
  });
}

/** Every address, primary and additional, of the contacts that own one of the given addresses. */
async function findAddressesOfSameContacts(tenantId: string, addresses: string[]): Promise<string[]> {
  if (addresses.length === 0) return [];
  return withTenantAdminTransaction(tenantId, async (trx: any, db: any) => {
    const contacts = await db.table('contacts')
      .select('contacts.contact_name_id', 'contacts.email')
      .where(function (this: any) {
        for (const address of addresses) this.orWhere(contactEmailMatch(db, trx, address));
      });
    if (contacts.length === 0) return [];
    const additional = await db.table('contact_additional_email_addresses')
      .select('normalized_email_address as email')
      .whereIn('contact_name_id', contacts.map((contact: any) => contact.contact_name_id));
    return [...contacts, ...additional].map((row: any) => row.email).filter(Boolean);
  });
}

async function findExistingEmailTicket(params: {
  tenantId: string;
  providerId: string;
  messageId: string;
  sourceSha256?: string;
  includeMailbox?: boolean;
}): Promise<{
  ticketId: string;
  ticketNumber?: string;
  mailbox?: { address: string | null; conversationReplyAcceptedAt: Date | null; hasConversationRoutes?: boolean };
} | null> {
  return withTenantAdminTransaction(params.tenantId, async (_trx: any, db: any) => {
    const forms = rfcMessageIdLookupForms(params.messageId);
    if (forms.length === 0) {
      return null;
    }
    const query = db.table('tickets as t')
      .select('t.ticket_id as ticketId', 't.ticket_number as ticketNumber');
    if (params.includeMailbox) {
      db.tenantJoin(query, 'email_providers as ep', 't.tenant', 'ep.tenant', {
        type: 'left',
        rootTenantColumn: 't.tenant',
        on: (join: import('knex').Knex.JoinClause) => join.andOnVal('ep.id', '=', params.providerId),
      });
      query.select('ep.mailbox', 'ep.conversation_reply_accepted_at', 'ep.conversation_routes_issued_at');
    }
    const row = await query
      .andWhere(function (this: any) {
        for (const form of forms) {
          this.orWhereRaw("t.email_metadata->>'messageId' = ? AND (t.email_metadata->>'sourceSha256' = ? OR t.email_metadata->>'sourceSha256' IS NULL)", [form, params.sourceSha256 || null]);
        }
      })
      .andWhere(function (this: any) {
        this.whereRaw("t.email_metadata->>'providerId' = ?", [params.providerId]).orWhereRaw(
          "t.email_metadata->>'provider_id' = ?",
          [params.providerId]
        );
      })
      .first();
    if (!row?.ticketId) return null;
    return {
      ticketId: row.ticketId,
      ticketNumber: row.ticketNumber,
      mailbox: params.includeMailbox ? {
        address: normalizeEmailAddress(row.mailbox ?? undefined),
        conversationReplyAcceptedAt: row.conversation_reply_accepted_at ?? null,
        hasConversationRoutes: row.conversation_routes_issued_at != null,
      } : undefined,
    };
  });
}

/**
 * Audience of the thread a cm token points at, for the unserved branch only (a psa token never gets
 * here). cm2 metadata without a thread, or no parseable metadata (cm1), is the requester thread. A
 * thread that cannot be read is NOT requester: unknown must not reach the native writer.
 */
async function cmTokenIsRequesterThread(tenantId: string, metadata: unknown): Promise<boolean> {
  const threadId = parseCm2Metadata(metadata)?.threadId ?? null;
  if (!threadId) return true;
  const thread = await withTenantAdminTransaction(tenantId, async (_trx: any, db: any) =>
    db.table('comment_threads').select('collaboration_audience', 'is_internal').where({ thread_id: threadId }).first());
  return thread ? resolveCommentAudienceForRead(thread) === 'requester' : false;
}

async function resolveReplyTargetFromComment(params: {
  tenantId: string;
  commentId: string;
}): Promise<{ ticketId: string; threadId: string; parentCommentId: string; namedConversation?: true } | null> {
  return withTenantAdminTransaction(params.tenantId, async (_trx: any, db: any) => {
    const sourceQuery = db.table('comments')
      .select('comments.ticket_id as ticketId', 'comments.thread_id as threadId', 'thread.conversation_id as conversationId')
      .where({ 'comments.comment_id': params.commentId });
    db.tenantJoin(sourceQuery, 'comment_threads as thread', 'comments.thread_id', 'thread.thread_id', { type: 'left' });
    const source = await sourceQuery.first();

    if (!source?.ticketId || !source?.threadId) {
      return null;
    }

    const latest = await db.table('comments')
      .select('comment_id as parentCommentId')
      .where({ thread_id: source.threadId })
      .orderBy('created_at', 'desc')
      .orderBy('comment_id', 'desc')
      .first();

    return latest?.parentCommentId
      ? {
          ticketId: source.ticketId,
          threadId: source.threadId,
          parentCommentId: latest.parentCommentId,
          ...(source.conversationId ? { namedConversation: true as const } : {}),
        }
      : null;
  });
}

async function resolveReplyTargetFromCommentThread(params: {
  tenantId: string;
  threadId: string;
}): Promise<ReplyTarget | null> {
  return withTenantAdminTransaction(params.tenantId, async (_trx: any, db: any) => {
    const thread = await db.table('comment_threads')
      .select('ticket_id as ticketId', 'thread_id as threadId', 'conversation_id as conversationId')
      .where({ thread_id: params.threadId })
      .first();

    if (!thread?.ticketId || !thread?.threadId) {
      return null;
    }

    const latest = await db.table('comments')
      .select('comment_id as parentCommentId')
      .where({ thread_id: thread.threadId })
      .orderBy('created_at', 'desc')
      .orderBy('comment_id', 'desc')
      .first();

    // A named thread stays a match even with no comment left: "no match" would let the message
    // fall through to another thread or a new ticket instead of being quarantined.
    if (thread.conversationId) {
      return {
        ticketId: thread.ticketId,
        threadId: thread.threadId,
        parentCommentId: latest?.parentCommentId ?? null,
        namedConversation: true,
      };
    }

    return latest?.parentCommentId
      ? {
          ticketId: thread.ticketId,
          threadId: thread.threadId,
          parentCommentId: latest.parentCommentId,
        }
      : null;
  });
}

type OutboundLogRow = { threadId: string | null; entityType: string | null; entityId: string | null };
type ReplyTarget = {
  ticketId: string;
  threadId: string | null;
  parentCommentId: string | null;
  /** The matched thread belongs to a named conversation: quarantine, never write. */
  namedConversation?: true;
};

// LEVERAGE: friction rfc-lookup-forms-bracketed — rfcMessageIdLookupForms yields bare + raw forms, but
// email_sending_logs stores the bracketed header value, so callers re-derive the bracketed variant.
function outboundLookupForms(rfcMessageId: string): string[] {
  return Array.from(
    new Set(rfcMessageIdLookupForms(rfcMessageId).flatMap((form) => (form.startsWith('<') ? [form] : [form, `<${form}>`])))
  );
}

/** Cap on Message-IDs resolved per inbound email (newest kept); bounds the IN lists. */
const MAX_OUTBOUND_LOOKUP_IDS = 50;

/**
 * Predicate matching a log row by either id a reply can name: the on-wire id (rfc_message_id, index
 * idx_email_sending_logs_tenant_rfc_message) or the id we generated before the provider replaced it
 * (metadata.generatedRfcMessageId, kept for References already sent to customers; index
 * idx_email_sending_logs_tenant_generated_rfc_message, so the second branch must stay that index's exact
 * expression and partial predicate). Wrapped in parentheses so the OR stays inside the tenant filter.
 */
const OUTBOUND_MESSAGE_ID_MATCH_SQL =
  "(rfc_message_id = ANY(?) OR ((metadata->>'generatedRfcMessageId') IS NOT NULL AND (metadata->>'generatedRfcMessageId') = ANY(?)))";

/**
 * Find the email_sending_logs row for each Message-ID (same index as input; null = no match) with ONE
 * tenant-scoped statement regardless of how many ids are given (both indexes combine as a bitmap OR).
 * Per id an on-wire match wins over a generated-id match; within each kind the newest row wins.
 * Old generated ids stored with an upper-case domain are not matched.
 */
async function findOutboundLogRowsForMessageIds(
  tenantId: string,
  messageIds: string[]
): Promise<Array<OutboundLogRow | null>> {
  const formsById = messageIds.map((id) => outboundLookupForms(id));
  const result: Array<OutboundLogRow | null> = messageIds.map(() => null);
  const allForms = Array.from(new Set(formsById.flat()));
  if (allForms.length === 0) return result;

  const toRow = (r: any): OutboundLogRow => ({ threadId: r.threadId ?? null, entityType: r.entityType ?? null, entityId: r.entityId ?? null });
  const generatedIdOf = (r: any): unknown => {
    let meta = r.metadata;
    if (typeof meta === 'string') {
      try { meta = JSON.parse(meta); } catch { meta = null; }
    }
    return meta?.generatedRfcMessageId;
  };

  const rows: any[] = await withTenantAdminTransaction(tenantId, async (_trx: any, db: any) => {
    const found = await db.table('email_sending_logs')
      .select('rfc_message_id', 'metadata', 'comment_thread_id as threadId', 'entity_type as entityType', 'entity_id as entityId')
      .whereRaw(OUTBOUND_MESSAGE_ID_MATCH_SQL, [allForms, allForms])
      .orderBy('created_at', 'desc');
    return Array.isArray(found) ? found : [];
  });

  // Rows are newest first, so the first row seen for an id is the newest one.
  formsById.forEach((forms, index) => {
    const hit = rows.find((r) => forms.includes(r.rfc_message_id))
      ?? rows.find((r) => forms.includes(generatedIdOf(r) as string));
    if (hit) result[index] = toRow(hit);
  });
  return result;
}

async function resolveReplyTargetFromOutboundLogRow(tenantId: string, row: OutboundLogRow): Promise<ReplyTarget | null> {
  // Comment-thread match: resolve to the latest comment in the thread.
  if (row.threadId) {
    return resolveReplyTargetFromCommentThread({ tenantId, threadId: row.threadId });
  }

  // Ticket-scoped match: a reply to any non-comment ticket notification
  // (created/updated/closed/assigned). Append at ticket level, no parent comment.
  if (row.entityType === 'ticket' && row.entityId) {
    const entityId = row.entityId;
    const ticketExists = await withTenantAdminTransaction(tenantId, async (_trx: any, db: any) => {
      return db.table('tickets')
        .where({ ticket_id: entityId })
        .first('ticket_id');
    });
    if (ticketExists?.ticket_id) {
      return { ticketId: entityId, threadId: null, parentCommentId: null };
    }
  }

  return null;
}

export async function resolveReplyTargetFromOutboundMessageId(params: {
  tenantId: string;
  rfcMessageId: string;
}): Promise<ReplyTarget | null> {
  const [row] = await findOutboundLogRowsForMessageIds(params.tenantId, [params.rfcMessageId]);
  return row ? resolveReplyTargetFromOutboundLogRow(params.tenantId, row) : null;
}

async function resolveReplyTargetFromReferences(params: {
  tenantId: string;
  references?: string[];
}): Promise<ReplyTarget | null> {
  const references = (params.references ?? [])
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(-MAX_OUTBOUND_LOOKUP_IDS);
  if (references.length === 0) return null;

  // One batched lookup for the whole chain, then prefer the newest reference that resolves.
  const rows = await findOutboundLogRowsForMessageIds(params.tenantId, references);
  for (let index = references.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row) continue;
    const target = await resolveReplyTargetFromOutboundLogRow(params.tenantId, row);
    if (target) return target;
  }
  return null;
}

async function resolveReplyTargetFromProviderThreadId(params: {
  tenantId: string;
  providerThreadId?: string | null;
}): Promise<ReplyTarget | null> {
  const providerThreadId = params.providerThreadId?.trim();
  if (!providerThreadId) {
    return null;
  }

  const row = await withTenantAdminTransaction(params.tenantId, async (_trx: any, db: any) => {
    return db.table('comment_threads')
      .select('thread_id as threadId')
      .where({
        email_provider_thread_id: providerThreadId,
      })
      .whereNotNull('ticket_id')
      .orderBy('last_activity_at', 'desc')
      .first();
  });

  return row?.threadId
    ? resolveReplyTargetFromCommentThread({
        tenantId: params.tenantId,
        threadId: row.threadId,
      })
    : null;
}

/**
 * D2 (alga-2026-0002798): an external (client/contact/watcher) sender's reply
 * must never be attached to an internal thread. Header matching (References
 * fallback, provider thread id, In-Reply-To, reply token) can resolve to the
 * internal note's thread; retarget to the ticket's newest non-internal thread,
 * or to no parent (a top-level public comment) when the ticket has none.
 */
async function retargetAwayFromInternalThread(params: {
  tenantId: string;
  ticketId: string;
  threadId?: string | null;
  parentCommentId?: string | null;
}): Promise<{ parentCommentId: string | null; retargeted: boolean }> {
  const unchanged = { parentCommentId: params.parentCommentId ?? null, retargeted: false };
  if (!params.threadId || !params.parentCommentId) {
    return unchanged;
  }

  return withTenantAdminTransaction(params.tenantId, async (_trx: any, db: any) => {
    const thread = await db.table('comment_threads')
      .select('is_internal as isInternal')
      .where({ thread_id: params.threadId })
      .first();
    if (!thread?.isInternal) {
      return unchanged;
    }

    const publicThread = await db.table('comment_threads')
      .select('thread_id as threadId')
      .where({ ticket_id: params.ticketId, is_internal: false })
      .orderBy('last_activity_at', 'desc')
      .first();

    let publicParentCommentId: string | null = null;
    if (publicThread?.threadId) {
      const latest = await db.table('comments')
        .select('comment_id as parentCommentId')
        .where({ thread_id: publicThread.threadId })
        .orderBy('created_at', 'desc')
        .orderBy('comment_id', 'desc')
        .first();
      publicParentCommentId = latest?.parentCommentId ?? null;
    }
    return { parentCommentId: publicParentCommentId, retargeted: true };
  });
}

/**
 * Legacy path only, best-effort: the reply is kept and a failed file is logged, not retried.
 * A repeat announcement is dropped as a duplicate before it reaches this function.
 */
async function importConversationReplyFiles(
  tenantId: string,
  providerId: string,
  emailData: EmailMessageDetails
): Promise<void> {
  if (!emailData.attachments?.length && !emailData.body?.html) return;
  try {
    const destination = await openTicketConversationArtifactDestination({ tenantId, providerId, emailData });
    if (!destination) return;
    await processInboundEmailArtifactsBestEffort({
      tenantId, providerId, emailData, scopeLabel: 'reply', destination,
    });
  } catch (error) {
    console.warn('processInboundEmailInApp: conversation reply file import failed (continuing)', {
      tenantId, providerId, error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function processInboundEmailInApp(
  input: ProcessInboundEmailInAppInput,
  options: ProcessInboundEmailInAppOptions = {}
): Promise<ProcessInboundEmailInAppResult> {
  return runWithWriteOrigin(
    { kind: 'inbound_email', id: input?.providerId || undefined },
    () => processInboundEmail(input, options),
  );
}

async function processInboundEmail(
  input: ProcessInboundEmailInAppInput,
  options: ProcessInboundEmailInAppOptions
): Promise<ProcessInboundEmailInAppResult> {
  if (!input?.tenantId || !input?.providerId || !input?.emailData?.id) {
    const diagnostics = options.collectDiagnostics
      ? buildDiagnostics({
          emailData: input?.emailData ?? ({
            id: '',
            provider: 'imap',
            providerId: input?.providerId ?? '',
            tenant: input?.tenantId ?? '',
            receivedAt: '',
            from: { email: '' },
            to: [],
            subject: '',
            body: { text: '' },
          } as EmailMessageDetails),
          senderEmail: null,
        })
      : undefined;
    if (diagnostics) {
      diagnostics.threading.failureReason = 'invalid_email_data';
    }
    return withDiagnostics({ outcome: 'skipped', reason: 'invalid_email_data' }, diagnostics);
  }

  const tenantId = input.tenantId;
  const providerId = input.providerId;
  const emailData = input.emailData;
  const dedupeKey = buildDedupeKey(input);
  const senderEmail = normalizeEmailAddress(emailData.from?.email);
  // The only sender-auth input is the evidence the ingestion path stamped. Raw
  // Authentication-Results text in emailData.headers is diagnostics and is never parsed
  // here; missing or untrusted evidence is null results (fail closed).
  const senderAuthResults = senderAuthResultsFromEvidence(emailData.senderAuth, senderEmail);
  const headerValue = (name: string) =>
    Object.entries(emailData.headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
  // Trusted-gateway policy: the receiving-MTA block comes from ingestion evidence only
  // (never re-parsed from raw headers). ARC sets are seal-verified (arc-sealed) or vouched
  // for by that trusted block's arc=pass (mta-arc-pass), so they are not a forgeable
  // Authentication-Results source.
  const contactAttribution = evaluateContactAttribution({
    blocks: trustedAuthBlocksFromEvidence(emailData.senderAuth, senderEmail),
    arcSets: parseArcAuthenticationResults(
      { authenticationResults: headerValue('arc-authentication-results'), seal: headerValue('arc-seal') },
      senderEmail
    ),
    arcSeal: input.inboundAuthTrust?.arcSeal ?? null,
    policy: input.inboundAuthTrust?.policy ?? null,
  });
  const isVerifiedListRewrite = Boolean(emailData.headers?.['x-resolved-original-sender']);
  // Same-M365-tenant mail has no Authentication-Results; Exchange's internal-auth stamp
  // stands in for aligned SPF/DKIM for both contact and internal-user attribution.
  const isTrustedIntraOrgSender = isMicrosoftIntraOrgSender(emailData.provider, emailData.headers);
  // Independent raw-MIME DKIM (IMAP only) widens CONTACT attribution and nothing else: the
  // internal-user gate and cm2 internalAttributionTrusted below read senderAuthResults only.
  const contactSenderTrusted = contactAttribution.trusted
    || contactDkimAlignedFromEvidence(emailData.senderAuth, senderEmail)
    || isVerifiedListRewrite
    || isTrustedIntraOrgSender;
  // Set when a known contact matched the From address but authentication did not vouch
  // for it; such an unverified address must not be added as a watcher (and so mailed).
  let contactMatchDroppedForAuth = false;
  const durableExecution = options.durableExecution ?? null;

  const helperExecutionOptions = (kind: 'ticket' | 'comment'): InboundEmailExecutionOptions | undefined => {
    if (!durableExecution) return undefined;
    return {
      existingConnection: durableExecution.trx,
      inboxId: durableExecution.inboxId,
      eventPublisher:
        kind === 'ticket' ? durableExecution.eventPublishers?.ticket : durableExecution.eventPublishers?.comment,
    };
  };

  /**
   * Extra helper arguments. In durable mode the helpers receive an existing
   * transaction plus injected adapters; otherwise the original (ticketData,
   * tenant[, userId]) call shape is preserved exactly.
   */
  const helperExtraArgs = (kind: 'ticket' | 'comment'): any[] =>
    durableExecution ? [undefined, helperExecutionOptions(kind)] : [];

  const skipInlineArtifacts = Boolean(durableExecution);

  const {
    parseEmailReplyBody,
    findTicketByReplyToken,
    findTicketByEmailThread,
    resolveInboundTicketDefaults,
    resolveEffectiveInboundTicketDefaults,
    findContactByEmail,
    findInboundEmailDomainMapping,
    createContactForInboundSender,
    findValidClientPrimaryContactId,
    findInboundEmailProviderMailbox,
    upsertTicketWatchListRecipients,
    createTicketFromEmail,
    createCommentFromEmail,
  } = await import('../../workflow/actions/emailWorkflowActions');

  let parsedEmail: any | null = null;
  let parseError: string | null = null;
  try {
    parsedEmail = await parseEmailReplyBody({
      text: emailData.body?.text,
      html: emailData.body?.html,
    });
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }
  const replyToken = extractConversationToken(parsedEmail);
  // Read the receiving mailbox alongside a dedupe hit so that returning an
  // existing ticket costs one read. Admission still decides before the return.
  const existingTicket = await findExistingEmailTicket({
    tenantId,
    providerId,
    messageId: emailData.id,
    sourceSha256: emailData.sourceSha256,
    includeMailbox: true,
  });
  const mailbox = existingTicket?.mailbox ?? await findInboundEmailProviderMailbox(providerId, tenantId).catch(() => {
    throw new InboundRetryLaterError('could not read inbound mailbox admission state');
  });
  const providerMailboxEmail = mailbox.address;
  const diagnostics = options.collectDiagnostics
    ? buildDiagnostics({ emailData, senderEmail, parsedEmail, parseError, conversationToken: replyToken })
    : undefined;

  /**
   * THE choke point for every quarantined return. Builds the result, marks the
   * diagnostics, keeps the `security_event` log, and surfaces the quarantine
   * (durable row + best-effort admin notification). Conversation admission
   * requires the quarantine row before acknowledgment and retries a failed
   * write. Native quarantine keeps its existing best-effort behavior.
   */
  const quarantined = async (params: {
    reason: QuarantineReason;
    conversationAdmission?: boolean;
    ticketId?: string | null;
    matchedBy?: 'thread_headers' | 'reply_token' | null;
    /** Overrides the generic security log line for sites that already had a specific one. */
    securityEvent?: { name: string; details: Record<string, unknown> };
  }): Promise<ProcessInboundEmailInAppResult> => {
    if (diagnostics) diagnostics.threading.failureReason = 'quarantined';
    console.warn(`security_event: ${params.securityEvent?.name ?? 'inbound_quarantined'}`, params.securityEvent?.details ?? {
      tenantId,
      providerId,
      ticketId: params.ticketId ?? null,
      ...(params.conversationAdmission ? {} : { emailId: emailData.id }),
      reason: params.reason,
      matchedBy: params.matchedBy ?? null,
    });
    const quarantine = {
      tenant: tenantId,
      providerId,
      messageId: emailData.id,
      sender: senderEmail ?? emailData.from?.email ?? null,
      subject: params.conversationAdmission ? null : emailData.subject ?? null,
      receivedAt: emailData.receivedAt ?? null,
      reason: params.reason,
      matchedBy: params.matchedBy ?? null,
      ticketId: params.ticketId ?? null,
    };
    if (params.conversationAdmission) {
      await commitInboundConversationQuarantine(quarantine, durableExecution?.trx).catch(() => {
        throw new InboundRetryLaterError('could not record conversation quarantine');
      });
    } else {
      await surfaceInboundQuarantine(quarantine);
    }
    return withDiagnostics({
      outcome: 'quarantined',
      reason: params.reason,
      ticketId: params.ticketId ?? null,
      matchedBy: params.matchedBy ?? null,
    }, params.conversationAdmission ? undefined : diagnostics);
  };

  const admission = await admitTicketConversationInbound({ ...input, replyToken, mailbox, options }).catch(() => {
    throw new InboundRetryLaterError('could not decide conversation inbound admission');
  });
  if (admission.outcome !== 'not_ours') {
    if (admission.outcome === 'quarantined') {
      return quarantined({ reason: admission.reason, conversationAdmission: true });
    }
    // Durable execution imports through the artifact ledger after its commit.
    if (!durableExecution) await importConversationReplyFiles(tenantId, providerId, emailData);
    return admission;
  }

  if (parseError) {
    console.warn('processInboundEmailInApp: parseEmailReplyBody failed (continuing)', {
      tenantId, providerId, emailId: emailData.id, error: parseError,
    });
  }

  // The reserved token namespace never reaches native storage or lookup.
  const conversationToken = isTicketConversationReplyToken(replyToken) ? undefined : replyToken;

  // Fast-path: if we've already created a ticket for this email, never create a second one.
  if (existingTicket) {
    const diagnostics = options.collectDiagnostics
      ? buildDiagnostics({
          emailData,
          senderEmail,
        })
      : undefined;
    if (diagnostics) {
      diagnostics.threading.matchedTicketId = existingTicket.ticketId;
      diagnostics.threading.failureReason = 'deduped';
    }
    return withDiagnostics({
      outcome: 'deduped',
      dedupeKey,
      ticketId: existingTicket.ticketId,
    }, diagnostics);
  }

  const resolveSenderContact = async (context: {
    ticketId?: string;
    defaultClientId?: string | null;
  } = {}) => {
    if (!senderEmail) {
      return null;
    }

    const matched = await findContactByEmail(senderEmail, tenantId, context);
    if (!matched) return null;

    if (matched.user_type === 'internal') {
      if (allowsInternalSenderAttribution(senderAuthResults) || isTrustedIntraOrgSender) return matched;
      // A list rewrite may be trusted for contact matching, but never grants an internal
      // identity: only authentication aligned to the original From, or Exchange's
      // intra-org stamp on a Microsoft provider, can.
      console.warn('SECURITY_EVENT inbound_email_internal_sender_auth_failed', {
        tenantId, providerId, emailId: emailData.id, senderEmail,
        authResults: senderAuthResults,
      });
      await logInboundSenderAuthFailure({
        tenantId, providerId, emailId: emailData.id, senderEmail, authResults: senderAuthResults,
      });
      return null;
    }
    if (contactSenderTrusted) return matched;
    contactMatchDroppedForAuth = true;
    console.warn('processInboundEmailInApp: sender auth not aligned; discarding contact match', {
      tenantId, providerId, emailId: emailData.id, senderEmail,
      contactId: matched.contact_id ?? null,
      contactClientId: matched.client_id ?? null,
      authResults: senderAuthResults,
      authSource: contactAttribution.source,
      reason: contactAttribution.reason,
    });
    return null;
  };

  let inboundWatchListRecipients: TicketWatchListRecipientInput[] = [];
  try {
    inboundWatchListRecipients = buildInboundWatchListRecipients({
      to: emailData.to,
      cc: emailData.cc,
      senderEmail: emailData.from?.email,
      providerMailboxEmail,
    });
  } catch (error) {
    console.warn('processInboundEmailInApp: watch-list candidate build failed (continuing)', {
      tenantId,
      providerId,
      emailId: emailData.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Notification-loop guard (another connected mailbox, or a group, alias or
  // forwarding rule that delivers into this one): runs before the narrower
  // single-mailbox self_notification heuristics below (and before any
  // ticket/comment/watch-list mutation) because it is the most authoritative
  // signal available — a tenant-scoped ledger correlation, not a sender-string
  // heuristic. See notificationLoopDetection.ts for the full predicate and why
  // it cannot fire on genuine replies (including replies that legitimately
  // thread via In-Reply-To/References into our own outbound Message-ID, or
  // that quote the same reply token).
  let loopDetection: NotificationLoopDetectionResult | null = null;
  try {
    loopDetection = await detectOutboundNotificationLoop({
      tenantId,
      emailData,
      senderEmail,
      providerMailboxEmail,
      conversationToken,
    });
  } catch (error) {
    console.warn('processInboundEmailInApp: notification-loop detection failed (continuing)', {
      tenantId,
      providerId,
      emailId: emailData.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (diagnostics && loopDetection) {
    // Attached whether or not it suppressed: "we checked and here's why we
    // did/didn't" is useful forensic signal either way.
    diagnostics.notificationLoop = loopDetection;
  }

  if (loopDetection?.isLoop) {
    console.info('processInboundEmailInApp: skipping outbound-notification loop redelivery', {
      tenantId,
      providerId,
      emailId: emailData.id,
      senderEmail,
      providerMailboxEmail,
      tier: loopDetection.tier,
      matchedEntityType: loopDetection.matchedEntityType,
      matchedEntityId: loopDetection.matchedEntityId,
      recipientIndependentMatch: loopDetection.evidence.recipientIndependentMatch,
      notificationStamp: loopDetection.evidence.notificationStamp,
    });
    if (diagnostics) {
      diagnostics.threading.failureReason = 'notification_loop';
    }
    return withDiagnostics({ outcome: 'skipped', reason: 'notification_loop' }, diagnostics);
  }

  // Attachment submissions must reach the comment writer (response state and notifications)
  // and artifact processing even when the parsed body is empty, as in the workflow path.
  if (conversationToken && !emailData.attachments?.length
    && !hasSubstantiveReplyContent(parsedEmail, emailData.body)) {
    console.info('processInboundEmailInApp: skipping token-only inbound email with no reply content', {
      tenantId,
      providerId,
      emailId: emailData.id,
      hasConversationToken: true,
    });
    if (diagnostics) {
      diagnostics.threading.failureReason = 'self_notification';
    }
    return withDiagnostics({ outcome: 'skipped', reason: 'self_notification' }, diagnostics);
  }

  const senderIsProviderMailbox =
    Boolean(senderEmail) && Boolean(providerMailboxEmail) && senderEmail === providerMailboxEmail;
  const senderName =
    typeof emailData.from?.name === 'string' && emailData.from.name.trim()
      ? emailData.from.name.trim()
      : undefined;
  const hasReplySignals =
    Boolean(conversationToken) ||
    Boolean(emailData.inReplyTo) ||
    Boolean(emailData.threadId) ||
    Boolean(emailData.references?.length);

  const skipOwnMailboxMessage = (failedGate: OwnerReplyFailedGate): ProcessInboundEmailInAppResult => {
    console.info('processInboundEmailInApp: skipping self-sent notification email', {
      tenantId,
      providerId,
      emailId: emailData.id,
      senderEmail,
      providerMailboxEmail,
      hasConversationToken: Boolean(conversationToken),
      hasInReplyTo: Boolean(emailData.inReplyTo),
      hasThreadId: Boolean(emailData.threadId),
      hasReferences: Boolean(emailData.references?.length),
      failedGate,
    });
    if (diagnostics) {
      diagnostics.ownerReply = { eligible: false, failedGate };
      diagnostics.threading.failureReason = 'self_notification';
    }
    return withDiagnostics({
      outcome: 'skipped',
      reason: 'self_notification',
      ...(failedGate === 'no_ticket_match' ? { ticketMayFollow: true as const } : {}),
    }, diagnostics);
  };

  // A message from the connected mailbox's own address is one of our notifications, another
  // tool's notice, or the owner answering a ticket email from their mail client. Only the last
  // may continue, and only onto an existing ticket: every gate that fails keeps the skip.
  const isOwnerReply = senderIsProviderMailbox && hasReplySignals;
  if (isOwnerReply) {
    if (detectAutomatedInboundMessage(emailData).isAutomated) return skipOwnMailboxMessage('automated');
    // Forwards go to a third party; notices carry no reply prefix.
    if (classifySubjectPrefix(emailData.subject) !== 'reply') return skipOwnMailboxMessage('not_a_reply');
    if (!isMailboxOriginProven(emailData)) return skipOwnMailboxMessage('origin_unproven');
    if (conversationToken && classifyReplyToken(conversationToken) !== 'native') {
      return skipOwnMailboxMessage('co_managed_token');
    }
    const [sentByUs] = await findOutboundLogRowsForMessageIds(tenantId, [emailData.id]);
    if (sentByUs) return skipOwnMailboxMessage('outbound_ledger');
    if (diagnostics) diagnostics.ownerReply = { eligible: true, failedGate: null };
  }

  /**
   * The author of a proven owner reply: the active internal user of the mailbox address, or null
   * for a neutral author (shared mailbox). An address that is a client contact is refused.
   */
  const resolveOwnerReplyAuthor = async (ticketId: string) => {
    const matched = senderEmail ? await findContactByEmail(senderEmail, tenantId, { ticketId }) : null;
    if (matched && matched.user_type !== 'internal') return 'client_contact' as const;
    return matched?.user_id && (await isActiveUser(tenantId, matched.user_id)) ? matched : null;
  };

  /** To and Cc of the owner's reply, without the mailbox itself. */
  const ownerReplyRecipients = isOwnerReply
    ? Array.from(new Set(
        [...(emailData.to ?? []), ...(emailData.cc ?? [])]
          .map((recipient) => normalizeEmailAddress(recipient.email))
          .filter((email): email is string => Boolean(email) && email !== senderEmail)
      ))
    : [];

  /**
   * Whether the owner's reply was addressed to anyone on the client side of the ticket: its
   * contact, a contact of its client, a watcher or a one-off recipient. If not, recording the reply
   * as public would show the client a message that was never sent to them. Colleagues and our own
   * mailboxes do not count even when they watch the ticket.
   */
  const ownerReplyReachedClientSide = async (
    ticketId: string,
    policyContext: InboundReplyReopenPolicyContext | null,
    oneOffRecipients: Set<string>
  ): Promise<boolean> => {
    if (!policyContext || ownerReplyRecipients.length === 0) return false;

    const ownSide = await findOwnSideAddresses(tenantId, ownerReplyRecipients);
    const watchers = getActiveWatchListEmails(policyContext.attributes);
    for (const address of ownerReplyRecipients) {
      if (ownSide.has(address)) continue;
      if (watchers.includes(address) || oneOffRecipients.has(address)) return true;
      const contact = await findContactByEmail(address, tenantId, { ticketId });
      if (!contact?.contact_id || contact.user_type === 'internal') continue;
      if (contact.contact_id === policyContext.contactId) return true;
      if (policyContext.clientId && contact.client_id === policyContext.clientId) return true;
    }
    return false;
  };

  const buildCommentEmailMetadata = (options: {
    matchedSenderEmail?: string | null;
    primaryContactEmail?: string | null;
  } = {}) => ({
    messageId: normalizeStoredMessageId(emailData.id),
    sourceSha256: emailData.sourceSha256,
    provider: emailData.provider,
    providerId,
    threadId: emailData.threadId,
    inReplyTo: normalizeStoredMessageId(emailData.inReplyTo),
    references: (emailData.references ?? []).map((reference) => normalizeStoredMessageId(reference)),
    from: emailData.from,
    fromAddress: senderEmail ?? undefined,
    fromName: senderName,
    matchedAddress: options.matchedSenderEmail ?? senderEmail ?? undefined,
    contactEmail: options.primaryContactEmail ?? undefined,
    to: emailData.to,
    subject: emailData.subject,
    receivedAt: emailData.receivedAt,
    authResults: senderAuthResults,
  });

  const buildUnmatchedSenderWatchListRecipients = (
    matchedContactId?: string | null,
    oneOffRecipients?: Set<string>
  ) => {
    if (matchedContactId || !senderEmail || senderIsProviderMailbox) {
      return [] as TicketWatchListRecipientInput[];
    }

    // The From address matched a contact but failed authentication: it may be
    // spoofed, so it is neither a watcher nor a notification recipient. The
    // address stays in the message metadata, and the Default Contact is untouched.
    if (contactMatchDroppedForAuth) {
      return [] as TicketWatchListRecipientInput[];
    }

    // A one-off Cc/Bcc recipient was looped in for a single comment. Replying
    // must not turn them into a watcher that receives every later comment.
    if (oneOffRecipients?.has(normalizeEmailAddress(senderEmail) ?? '')) {
      return [] as TicketWatchListRecipientInput[];
    }

    return [
      {
        email: senderEmail,
        active: true,
        name: senderName,
        source: 'inbound_from',
      },
    ] as TicketWatchListRecipientInput[];
  };

  const upsertWatchListBestEffort = async (
    ticketId: string,
    recipients: TicketWatchListRecipientInput[] = inboundWatchListRecipients
  ) => {
    if (!recipients.length) {
      return;
    }

    try {
      if (durableExecution) {
        await upsertTicketWatchListRecipients(
          {
            ticketId,
            recipients,
          },
          tenantId,
          durableExecution.trx
        );
      } else {
        await upsertTicketWatchListRecipients(
          {
            ticketId,
            recipients,
          },
          tenantId
        );
      }
    } catch (error) {
      // The durable path requires watch-list mutations inside the same
      // transaction as the core effects; a failure must roll back everything.
      if (durableExecution) {
        throw error;
      }
      console.warn('processInboundEmailInApp: watch-list upsert failed (continuing)', {
        tenantId,
        providerId,
        emailId: emailData.id,
        ticketId,
        recipientCount: recipients.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  let rerouteToNewTicket = false;
  let rerouteReasonMetadata: InboundReplyDecisionMetadata | null = null;

  const handleThreadedReply = async (params: {
    ticketId: string;
    matchedBy: 'reply_token' | 'thread_headers';
    parentCommentId?: string | null;
    threadId?: string | null;
    authorizedRequesterContactId?: string;
    authorizedRequesterClientId?: string;
    /** The audience the answered notification was sent with, when its reply token recorded one. */
    notificationAudience?: CommentAudience | null;
    namedConversation?: boolean;
  }): Promise<ProcessInboundEmailInAppResult | null> => {
    // First, for every sender: a native match on a named conversation's thread is quarantined
    // before dedupe, reopen, new-ticket reroute, watch list or internal-thread retargeting.
    if (params.namedConversation) {
      return quarantined({
        reason: 'reply_to_named_conversation',
        ticketId: params.ticketId,
        matchedBy: params.matchedBy,
        securityEvent: {
          name: 'inbound_reply_to_named_conversation',
          details: { tenantId, providerId, ticketId: params.ticketId, emailId: emailData.id, matchedBy: params.matchedBy },
        },
      });
    }
    let matchedSenderContact: Awaited<ReturnType<typeof resolveSenderContact>> | undefined;
    if (params.authorizedRequesterContactId) {
      try {
        matchedSenderContact = await resolveSenderContact({ ticketId: params.ticketId });
      } catch {
        throw new InboundRetryLaterError('could not revalidate the admitted requester contact; retrying before any fallback processing');
      }
    }
    if (params.authorizedRequesterContactId && (
      !matchedSenderContact
      || matchedSenderContact.contact_id !== params.authorizedRequesterContactId
      || matchedSenderContact.client_id !== params.authorizedRequesterClientId
      || matchedSenderContact.user_type === 'internal'
      || matchedSenderContact.is_inactive !== false
    )) {
      return quarantined({
        reason: 'co_managed_token_refused',
        ticketId: params.ticketId,
        matchedBy: params.matchedBy,
      });
    }
    const dedupedByComment = (existingCommentId: string) => {
      if (diagnostics) {
        diagnostics.threading.matchedCommentId = existingCommentId;
        diagnostics.threading.failureReason = 'deduped';
      }
      return withDiagnostics({
        outcome: 'deduped',
        dedupeKey,
        ticketId: params.ticketId,
        commentId: existingCommentId,
      }, diagnostics);
    };
    const existingCommentId = isOwnerReply
      ? await findExistingCommentByMessageId({ tenantId, ticketId: params.ticketId, messageId: emailData.id })
      : await findExistingEmailComment({
          tenantId,
          ticketId: params.ticketId,
          messageId: emailData.id,
          sourceSha256: emailData.sourceSha256,
        });
    if (existingCommentId) return dedupedByComment(existingCommentId);

    const oneOffRecipients = await loadTicketOneOffRecipients(tenantId, params.ticketId);

    const { html: parsedHtml, text: parsedText } = replyBodyForComment(parsedEmail, emailData.body);
    const blocks = await blocksFromEmailBody({
      html: parsedHtml,
      text: parsedText,
    });
    const serializedBlocks = JSON.stringify(blocks);
    if (isOwnerReply) {
      const ownerAuthor = await resolveOwnerReplyAuthor(params.ticketId);
      if (ownerAuthor === 'client_contact') return skipOwnMailboxMessage('client_contact_address');
      matchedSenderContact = ownerAuthor;
    } else if (!matchedSenderContact) {
      matchedSenderContact = await resolveSenderContact({ ticketId: params.ticketId });
    }
    const senderContact = matchedSenderContact;
    const matchedSenderIsInternalUser = senderContact?.user_type === 'internal';
    // A shared mailbox's reply has no user but is still ours, never a client's.
    const authorIsInternal = matchedSenderIsInternalUser || isOwnerReply;
    const matchedSenderContactId = senderContact?.contact_id || undefined;
    const senderKind = authorIsInternal ? 'internal' : 'client';
    if (matchedSenderIsInternalUser && !isOwnerReply && senderContact?.user_id) {
      // The same reply can also reach another connected mailbox through a group.
      const ownerReplyCommentId = await findExistingCommentByMessageId({
        tenantId,
        ticketId: params.ticketId,
        messageId: emailData.id,
        ownerReplyByUserId: senderContact.user_id,
      });
      if (ownerReplyCommentId) return dedupedByComment(ownerReplyCommentId);
    }
    if (matchedSenderIsInternalUser && isForwardedSenderResolutionEnabled()) {
      // Observability only: forwards into an existing thread keep the thread's client.
      try {
        const forwarded = await analyzeForwardedSender({
          headers: emailData.headers,
          text: emailData.body?.text,
          html: emailData.body?.html,
          attachments: emailData.attachments,
        });
        if (forwarded.status !== 'none') {
          console.info('inbound_email_forwarded_sender_not_applied', {
            tenantId, providerId, emailId: emailData.id, reason: 'thread-path',
          });
        }
      } catch {
        // log-only; never affects the reply path
      }
    }

    // Reply audience (S33). A seat technician's reply keeps the audience of the notification it
    // answers; out of scope they are an external party, so it is stored as `requester`. A token that recorded a narrower
    // audience than `requester` was sent to a seat technician, so a reply to it from a sender
    // not attributed to an internal user is refused rather than retargeted to a public thread.
    const refuseReplyOutsideAudience = () => quarantined({
      reason: 'reply_outside_sender_audience',
      ticketId: params.ticketId,
      matchedBy: params.matchedBy,
      securityEvent: {
        name: 'inbound_reply_outside_sender_audience',
        details: {
          tenantId,
          providerId,
          ticketId: params.ticketId,
          emailId: emailData.id,
          matchedBy: params.matchedBy,
        },
      },
    });
    const replyAudience = matchedSenderIsInternalUser && senderContact?.user_id
      ? await withTenantAdminTransaction(tenantId, async (trx: any) => resolveInboundReplyAudience(trx, tenantId, {
          ticketId: params.ticketId,
          userId: senderContact.user_id as string,
          threadId: params.parentCommentId ? params.threadId : null,
          notificationAudience: params.notificationAudience,
        }))
      : null;
    const answersNarrowerAudience = Boolean(params.notificationAudience && params.notificationAudience !== 'requester');
    if (!matchedSenderIsInternalUser && answersNarrowerAudience) {
      return isOwnerReply ? skipOwnMailboxMessage('narrower_audience') : refuseReplyOutsideAudience();
    }
    const seatReply = replyAudience?.seat ? replyAudience : null;

    let policyContext: InboundReplyReopenPolicyContext | null = null;
    try {
      policyContext = await loadInboundReplyPolicyContext({
        tenantId,
        ticketId: params.ticketId,
      });
    } catch (error) {
      console.warn('processInboundEmailInApp: failed to load inbound reply reopen policy (continuing)', {
        tenantId,
        providerId,
        emailId: emailData.id,
        ticketId: params.ticketId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Nobody on the client side was addressed: the reply becomes an internal note in its own thread.
    let ownerReplyAsInternalNote = false;
    let ownerReplyIsInternal = false;
    if (isOwnerReply) {
      // A reply into an internal thread inherits it from the parent comment and stays internal.
      ownerReplyIsInternal = seatReply
        ? seatReply.audience !== 'requester'
        : Boolean(params.parentCommentId && params.threadId && (await isInternalCommentThread(tenantId, params.threadId)));
      if (!ownerReplyIsInternal) {
        if (answersNarrowerAudience) return skipOwnMailboxMessage('narrower_audience');
        if (!(await ownerReplyReachedClientSide(params.ticketId, policyContext, oneOffRecipients))) {
          // A seat technician works for the client: no audience of theirs excludes the client side.
          if (seatReply) return skipOwnMailboxMessage('audience_refused');
          ownerReplyAsInternalNote = true;
          ownerReplyIsInternal = true;
        }
      }
    }

    if (params.matchedBy === 'thread_headers') {
      // LEVERAGE: pattern principal-address-classification — sender classification (contact / internal user / watcher / ours) is re-derived here, in the board audience resolver and in the save-time guards.
      // Redelivery of our own automated notification through a DL that expands
      // into a connected mailbox: skip before the sender check so it is neither
      // quarantined as an unknown sender nor turned into a comment/watcher.
      const selfLoop = await detectThreadHeaderSelfAutomatedLoop({
        tenantId,
        ticketId: params.ticketId,
        emailData,
        senderEmail,
      });
      if (selfLoop.isLoop) {
        console.info('processInboundEmailInApp: skipping thread-header redelivery of our own notification', {
          tenantId,
          providerId,
          emailId: emailData.id,
          ticketId: params.ticketId,
          matchedLogId: selfLoop.matchedLogId,
        });
        if (diagnostics) {
          diagnostics.notificationLoop = selfLoop;
          diagnostics.threading.failureReason = 'notification_loop';
        }
        return withDiagnostics({ outcome: 'skipped', reason: 'notification_loop' }, diagnostics);
      }

      const senderIsTicketClientContact = Boolean(
        senderContact
        && !matchedSenderIsInternalUser
        && policyContext?.clientId
        && senderContact?.client_id === policyContext.clientId
      );
      const senderIsActiveWatcher = Boolean(
        senderEmail && policyContext && getActiveWatchListEmails(policyContext.attributes).includes(senderEmail)
      );
      // An agent explicitly Cc'd or Bcc'd this address on a comment of this
      // ticket, so it is an allowed sender here exactly like an active watcher.
      const senderIsOneOffRecipient = Boolean(
        senderEmail && oneOffRecipients.has(normalizeEmailAddress(senderEmail) ?? '')
      );

      if (
        !senderIsTicketClientContact
        && !authorIsInternal
        && !senderIsActiveWatcher
        && !senderIsOneOffRecipient
      ) {
        // Keep this a structured security log rather than creating a ticket by default.
        // Operations can route this event through their log/audit pipeline without giving
        // an untrusted sender another ticket-creation side effect.
        return quarantined({
          reason: 'unauthorized_thread_header_sender',
          ticketId: params.ticketId,
          matchedBy: 'thread_headers',
          securityEvent: {
            name: 'inbound_thread_header_sender_quarantined',
            details: {
              tenantId,
              providerId,
              ticketId: params.ticketId,
              senderEmail: senderEmail ?? null,
              matchedMessageId: emailData.inReplyTo ?? emailData.references?.at(-1) ?? null,
              emailId: emailData.id,
              matchedContactId: matchedSenderContactId ?? null,
              ticketClientId: policyContext?.clientId ?? null,
              authorization: {
                senderIsTicketClientContact,
                senderIsInternalUser: Boolean(matchedSenderIsInternalUser),
                senderIsActiveWatcher,
                senderIsOneOffRecipient,
              },
              securityBoardTicketHookEnabled:
                process.env.INBOUND_THREAD_HEADER_QUARANTINE_CREATE_SECURITY_TICKET === 'true',
            },
          },
        });
      }
    }

    const aiSuppressionDefault: InboundReplyDecisionMetadata['aiSuppression'] = {
      enabled: false,
      attempted: false,
      decision: null,
      source: null,
      reason: null,
      model: null,
      error: null,
      rawOutput: null,
    };

    // RFC 3834/5230: classify the message once so the reopen decision (and the persisted
    // decision metadata) can suppress reopen for auto-replies, bounces, and bulk/list mail.
    const automatedSignal = detectAutomatedInboundMessage(emailData);

    let decisionMetadata: InboundReplyDecisionMetadata = {
      policyEnabled: Boolean(policyContext?.inboundReplyReopenEnabled),
      wasClosedTicketMatch: Boolean(policyContext?.ticketIsClosed),
      cutoffHours: policyContext?.inboundReplyReopenCutoffHours ?? null,
      cutoffExceeded: false,
      senderKind,
      action: 'comment_only',
      reopenTargetSource: null,
      reopenTargetStatusId: null,
      automated: automatedSignal,
      aiSuppression: aiSuppressionDefault,
    };

    let shouldReopen = false;
    // The reopen policy is for a client asking for more work. The mailbox owner's own answer is
    // recorded on the closed ticket as it is: no reopen and no reroute to a new ticket.
    if (policyContext?.ticketIsClosed && !isOwnerReply) {
      if (!policyContext.inboundReplyReopenEnabled) {
        decisionMetadata.action = 'comment_only';
      } else {
        const cutoffExceeded = isClosedTicketBeyondReopenCutoff({
          closedAt: policyContext.closedAt,
          receivedAt: emailData.receivedAt,
          cutoffHours: policyContext.inboundReplyReopenCutoffHours,
        });
        decisionMetadata.cutoffExceeded = cutoffExceeded;

        if (cutoffExceeded) {
          decisionMetadata.action = 'new_ticket';
          rerouteToNewTicket = true;
          rerouteReasonMetadata = decisionMetadata;
          console.info('processInboundEmailInApp: rerouting closed-ticket reply to new ticket due to cutoff', {
            tenantId,
            providerId,
            emailId: emailData.id,
            ticketId: params.ticketId,
            matchedBy: params.matchedBy,
            metadata: decisionMetadata,
          });
          return null;
        }

        if (automatedSignal.isAutomated) {
          // RFC 3834/5230: never reopen a closed ticket on an automated message
          // (auto-reply, vacation/OOO, delivery-status bounce, or bulk/list mail).
          // This breaks the notification -> auto-reply -> reopen email loop. The reply
          // is still recorded as a comment; only the reopen transition is suppressed.
          decisionMetadata.action = 'comment_only';
          console.info('processInboundEmailInApp: suppressing reopen for automated inbound message (RFC 3834)', {
            tenantId,
            providerId,
            emailId: emailData.id,
            ticketId: params.ticketId,
            matchedBy: params.matchedBy,
            reason: automatedSignal.reason,
            detail: automatedSignal.detail,
          });
        } else if (matchedSenderIsInternalUser) {
          shouldReopen = true;
        } else {
          const aiSuppressionEnabled = policyContext.inboundReplyAiAckSuppressionEnabled;
          decisionMetadata.aiSuppression.enabled = aiSuppressionEnabled;

          if (aiSuppressionEnabled) {
            const decider = await resolveInboundReplyAcknowledgementDecider();
            const ackResult: InboundReplyAckDeciderResult = await decider.decide({
              tenantId,
              boardId: policyContext.boardId,
              ticketId: params.ticketId,
              subject: emailData.subject,
              text: parsedText ?? '',
            });
            decisionMetadata.aiSuppression = {
              enabled: aiSuppressionEnabled,
              attempted: ackResult.attempted,
              decision: ackResult.decision,
              source: ackResult.source,
              reason: ackResult.reason,
              model: ackResult.model ?? null,
              error: ackResult.error ?? null,
              rawOutput: ackResult.rawOutput ?? null,
            };
            shouldReopen = ackResult.decision !== 'ACK';
          } else {
            shouldReopen = true;
          }
        }
      }
    }

    if (shouldReopen && policyContext?.ticketIsClosed) {
      // RFC 5230 backstop: cap inbound-triggered reopens per ticket per window so that an
      // auto-responder which slips past the auto-reply header detection cannot drive a
      // runaway reopen loop. Only consulted on the reopen path so ordinary comment-only
      // replies are not counted. Fails open (see inboundReopenRateLimiter).
      const reopenRateLimit = await checkInboundReopenRateLimit({
        tenantId,
        ticketId: params.ticketId,
      });
      decisionMetadata.reopenRateLimit = reopenRateLimit;

      if (!reopenRateLimit.allowed) {
        decisionMetadata.action = 'comment_only';
        console.warn('processInboundEmailInApp: suppressing reopen; inbound reopen rate limit exceeded', {
          tenantId,
          providerId,
          emailId: emailData.id,
          ticketId: params.ticketId,
          matchedBy: params.matchedBy,
          count: reopenRateLimit.count,
          limit: reopenRateLimit.limit,
          windowSeconds: reopenRateLimit.windowSeconds,
        });
      } else {
        const reopenTarget = await resolveBoardReopenStatusTarget({
          tenantId,
          boardId: policyContext.boardId,
          explicitStatusId: policyContext.inboundReplyReopenStatusId,
        });
        await applyInboundReplyReopenTransition({
          tenantId,
          ticketId: params.ticketId,
          statusId: reopenTarget.statusId,
          updatedByUserId: matchedSenderIsInternalUser ? senderContact?.user_id : undefined,
          existingConnection: durableExecution?.trx,
          eventPublisher: durableExecution?.eventPublishers?.comment ?? durableExecution?.eventPublishers?.ticket,
        });
        decisionMetadata.action = 'reopen';
        decisionMetadata.reopenTargetSource = reopenTarget.source;
        decisionMetadata.reopenTargetStatusId = reopenTarget.statusId;
      }
    }

    // Reply-all from the requester (or from a copied address) carries the
    // one-off Cc list in its own To/Cc. Those addresses were loaned to a single
    // comment, so they are excluded from the watch-list additions here. A
    // genuinely new address on the reply is still picked up as before.
    const withoutOneOffRecipients = (recipients: TicketWatchListRecipientInput[]) =>
      recipients.filter(
        (recipient) => !oneOffRecipients.has(normalizeEmailAddress(recipient.email) ?? '')
      );
    const watchListRecipients = params.matchedBy === 'thread_headers'
      ? withoutOneOffRecipients(buildInboundWatchListRecipients({
          to: emailData.to,
          cc: emailData.cc,
          senderEmail: emailData.from?.email,
          providerMailboxEmail,
          requireMatchedContact: true,
        }))
      : mergeTicketWatchListRecipients(
          withoutOneOffRecipients(inboundWatchListRecipients),
          buildUnmatchedSenderWatchListRecipients(matchedSenderContactId ?? null, oneOffRecipients)
        );
    let replyParentCommentId = params.parentCommentId ?? null;
    if (!authorIsInternal) {
      const retarget = await retargetAwayFromInternalThread({
        tenantId,
        ticketId: params.ticketId,
        threadId: params.threadId,
        parentCommentId: replyParentCommentId,
      });
      if (retarget.retargeted) {
        console.warn('processInboundEmailInApp: external reply matched an internal thread; retargeted to public thread', {
          tenantId,
          providerId,
          emailId: emailData.id,
          ticketId: params.ticketId,
          matchedBy: params.matchedBy,
          internalThreadId: params.threadId ?? null,
          publicParentCommentId: retarget.parentCommentId,
        });
      }
      replyParentCommentId = retarget.parentCommentId;
    }
    const mailboxOwnerReply = isOwnerReply
      ? buildMailboxOwnerReplyMetadata(emailData, await findAddressesOfSameContacts(tenantId, ownerReplyRecipients))
      : null;
    const commentId = await createCommentFromEmail(
      {
        ticket_id: params.ticketId,
        content: serializedBlocks,
        // A comment takes the visibility of its parent's thread, so the note never joins a public one.
        parent_comment_id: ownerReplyAsInternalNote || (seatReply && !seatReply.joinThread)
          ? undefined
          : replyParentCommentId ?? undefined,
        ...(ownerReplyAsInternalNote ? { is_internal: true } : {}),
        ...(seatReply ? { audience: { author: seatReply.author, audience: seatReply.audience } } : {}),
        source: 'email',
        author_type: authorIsInternal ? 'internal' : 'contact',
        author_id: senderContact?.user_id,
        contact_id: matchedSenderIsInternalUser ? undefined : matchedSenderContactId,
        metadata: {
          email: buildCommentEmailMetadata({
            matchedSenderEmail: senderContact?.matched_email ?? senderEmail ?? null,
            primaryContactEmail: senderContact?.email ?? null,
          }),
          parser: {
            confidence: parsedEmail?.confidence,
            strategy: parsedEmail?.strategy,
            heuristics: parsedEmail?.appliedHeuristics,
            warnings: parsedEmail?.warnings,
          },
          inboundReopenDecision: decisionMetadata,
          ...(mailboxOwnerReply ? { mailboxOwnerReply } : {}),
        },
        inboundReplyEvent: {
          messageId: normalizeRfc822MessageId(emailData.id) ?? emailData.id,
          threadId: emailData.threadId,
          from: emailData.from?.email ?? '',
          to: (() => {
            const recipients = (emailData.to ?? [])
              .map((recipient) => recipient.email)
              .filter((email) => email && email.trim());
            return recipients.length ? recipients : providerMailboxEmail ? [providerMailboxEmail] : [];
          })(),
          subject: emailData.subject,
          receivedAt: emailData.receivedAt,
          provider: emailData.provider,
          matchedBy: params.matchedBy,
        },
      },
      tenantId,
      ...helperExtraArgs('comment')
    ).catch((error: any) => {
      // In a co-managed workspace the writer refuses a staff comment that names no audience, before
      // it writes anything. For an owner reply that means skip, not a failed message to retry.
      if (isOwnerReply && ['COMMENT_AUDIENCE_INVALID', 'CO_MANAGED_AUDIENCE_REQUIRED'].includes(error?.code)) return null;
      throw error;
    });
    if (commentId === null) return skipOwnMailboxMessage('audience_refused');

    if (skipInlineArtifacts) {
      // Artifacts become durable `inbound_email_artifacts` manifest rows created
      // by the core orchestrator after the commit phase; nothing is uploaded
      // while the core transaction is open.
    } else {
      const artifactsResult = await processInboundEmailArtifactsBestEffort({
        tenantId,
        providerId,
        ticketId: params.ticketId,
        emailData,
        scopeLabel: 'reply',
        clientVisibleAttachments: Boolean(
          !authorIsInternal
          && senderContact?.client_id
          && policyContext?.clientId
          && senderContact?.client_id === policyContext.clientId
        ),
        clientVisibleEmbeddedImages: () => isClientVisibleComment(tenantId, commentId),
        staffOnly: ownerReplyIsInternal,
      });
      await applyEmbeddedImageUrlMappingsToStoredBodies({
        tenantId,
        html: parsedHtml,
        text: parsedText,
        mappings: artifactsResult?.embeddedImageUrlMappings ?? [],
        targets: [
          { kind: 'comment', id: commentId, originalContent: serializedBlocks },
        ],
      });
    }

    if (!isOwnerReply) await upsertWatchListBestEffort(params.ticketId, watchListRecipients);

    console.info('processInboundEmailInApp: inbound threaded reply decision', {
      tenantId,
      providerId,
      emailId: emailData.id,
      ticketId: params.ticketId,
      matchedBy: params.matchedBy,
      metadata: decisionMetadata,
    });

    if (diagnostics) {
      diagnostics.threading.matchedCommentId = commentId;
      if (ownerReplyAsInternalNote) diagnostics.ownerReply = { eligible: true, failedGate: null, internalNote: true };
    }
    return withDiagnostics({
      outcome: 'replied',
      matchedBy: params.matchedBy,
      ticketId: params.ticketId,
      commentId,
    }, diagnostics);
  };

  const token = conversationToken;
  if (token) {
    try {
      const match = await findTicketByReplyToken(String(token), tenantId);
      const tokenClass = classifyReplyToken(String(token));
      if (match?.ticketId && match.expiryValid === false && tokenClass === 'cm2') {
        // A known expired cm2 bearer credential is terminal. Do this
        // before admission fallbacks, thread-header matching, or ticket creation.
        return await quarantined({
          reason: 'co_managed_token_refused',
          ticketId: match.ticketId,
          matchedBy: 'reply_token',
        });
      }
      // CM L5 admission hook: the prefix check is a string compare, so a native (psa) token costs
      // 0 extra statements. Only cm1:/cm2: tokens consult the delivery seam, and a refusal happens
      // before any comment write.
      let tokenInert = false;
      let authorizedRequesterContactId: string | undefined;
      let authorizedRequesterClientId: string | undefined;
      if (match?.ticketId && tokenClass !== 'native') {
        // No provider registered in THIS process (as opposed to a provider that says "not served"):
        // admission cannot be evaluated, so the token must neither be treated as inert (native
        // write by thread headers) nor reach a writer that throws and is then deduped.
        // Retry rather than quarantine: a cm token can only exist on a tenant that co-managed
        // served when it was minted, so a no-provider process is a deploy-order/boot gap, not
        // evidence the reply is unauthorised. Quarantine here is only a log line plus a terminal
        // processed record, which would lose a legitimate customer reply permanently; a retry
        // lets a co-managed-capable consumer handle it, and the queue's dead-letter state bounds it.
        if (!coManagedDeliverySeam.hasProvider()) {
          throw new InboundRetryLaterError('co-managed delivery provider is not registered in this process; cannot evaluate a cm reply token, leaving the message to retry');
        }
        const provider = await coManagedDeliverySeam.resolve(tenantId);
        if (!provider) {
          // The seam answers null for every non-served verdict, but the verdicts differ. Ask the gate
          // (30s cached, no extra SQL in steady state) WHY, so an unserved cm token never reaches a
          // native writer that throws CommentAudienceError and is then deduped as already processed.
          const { serves } = await import('@alga-psa/core/capability');
          const verdict = await serves('co-managed', tenantId);
          if (!verdict.served && (verdict.reasons.served === 'resolver-unregistered' || verdict.reasons.served === 'participation-error')) {
            // Boot or transient gap, not a decision: retry like the no-provider branch.
            throw new InboundRetryLaterError(`co-managed capability gate could not decide (${verdict.reasons.served}); cannot evaluate a cm reply token, leaving the message to retry`);
          }
          if (!verdict.served && !(await cmTokenIsRequesterThread(tenantId, match.metadata))) {
            // Genuinely not served and the token points at a shared_it / organization_private thread:
            // the native writer cannot take it. Terminal, visible, no write.
            const result = await quarantined({
              reason: 'co_managed_token_unserved',
              ticketId: match.ticketId,
              matchedBy: 'reply_token',
            });
            // Keep the more specific failure reason this site has always reported.
            if (diagnostics) diagnostics.threading.failureReason = 'co_managed_token_unserved';
            return result;
          }
        }
        // Not served, requester-thread token: the token is inert and thread headers decide (native writer).
        const admission = provider
          ? await provider.admitReplyToken(tenantId, String(token), match.metadata, {
              email: senderEmail ?? null,
              internalAttributionTrusted: allowsInternalSenderAttribution(senderAuthResults),
              contactAttributionTrusted: contactSenderTrusted,
            })
          : null;
        // Only "not served" (or no provider) leaves the token inert: thread headers decide. Every other
        // refusal is terminal and quarantined; `acknowledge` only decides whether the sender is mailed.
        tokenInert = !admission || (admission.admitted === false && admission.reason === 'not_served');
        if (admission && admission.admitted === false && !tokenInert) {
          const responder = await coManagedInboundCommentSeam.resolve(tenantId);
          if (admission.acknowledge && responder && senderEmail && !detectAutomatedInboundMessage(emailData).isAutomated) {
            try {
              await responder.acknowledgeRefusal({ tenant: tenantId, token: String(token), to: senderEmail, ticketId: match.ticketId, reason: admission.reason });
            } catch (ackError) {
              console.warn('processInboundEmailInApp: co-managed refusal acknowledgement failed (continuing)', {
                tenantId, emailId: emailData.id, error: ackError instanceof Error ? ackError.message : String(ackError),
              });
            }
          }
          return await quarantined({
            reason: admission.reason === 'sender_unauthenticated' ? 'co_managed_sender_unauthenticated' : 'co_managed_token_refused',
            ticketId: match.ticketId,
            matchedBy: 'reply_token',
          });
        }
        if (admission && admission.admitted === true && admission.actor) {
          // shared_it / organization_private reply: written through L4a's writer as the verified
          // participant, never through the native writer, so the audience is stamped on the thread.
          const writer = await coManagedInboundCommentSeam.resolve(tenantId);
          if (!writer) throw new InboundRetryLaterError('co-managed inbound writer is not available in this process; leaving the message to retry');
          const commentBody = replyBodyForComment(parsedEmail, emailData.body);
          const text = (commentBody.text ?? htmlToVisibleText(commentBody.html ?? '')).trim();
          const written = await writer.write({
            tenant: tenantId,
            ticketId: admission.ticketId,
            relationshipId: admission.relationshipId,
            threadId: admission.threadId,
            parentCommentId: admission.parentCommentId,
            audience: admission.audience,
            actor: admission.actor,
            operationId: coManagedInboundOperationId(tenantId, admission.ticketId, emailData.id),
            text,
          });
          if (diagnostics) {
            diagnostics.threading.tokenLookupMatched = true;
            diagnostics.threading.matchedBy = 'reply_token';
            diagnostics.threading.matchedTicketId = admission.ticketId;
            diagnostics.threading.matchedCommentId = written.commentId;
          }
          return withDiagnostics({
            outcome: 'replied',
            matchedBy: 'reply_token',
            ticketId: admission.ticketId,
            commentId: written.commentId,
          }, diagnostics);
        }
        authorizedRequesterContactId = admission?.admitted === true && admission.audience === 'requester'
          ? admission.requesterContactId
          : undefined;
        authorizedRequesterClientId = admission?.admitted === true && admission.audience === 'requester'
          ? admission.requesterClientId
          : undefined;
        if (admission?.admitted === true && admission.audience === 'requester' && (!authorizedRequesterContactId || !authorizedRequesterClientId)) {
          return await quarantined({ reason: 'co_managed_token_refused', ticketId: admission.ticketId, matchedBy: 'reply_token' });
        }
      }
      if (match?.ticketId && !tokenInert) {
        const replyTarget = match.commentId
          ? await resolveReplyTargetFromComment({
              tenantId,
              commentId: match.commentId,
            })
          : null;
        const ticketId = replyTarget?.ticketId ?? match.ticketId;

        if (diagnostics) {
          diagnostics.threading.tokenLookupMatched = true;
          diagnostics.threading.tokenLookupMissReason = null;
          diagnostics.threading.matchedBy = 'reply_token';
          diagnostics.threading.matchedTicketId = ticketId;
          diagnostics.threading.matchedCommentId = match.commentId ?? null;
        }

        const handled = await handleThreadedReply({
          ticketId,
          matchedBy: 'reply_token',
          parentCommentId: replyTarget?.parentCommentId ?? null,
          threadId: replyTarget?.threadId ?? null,
          authorizedRequesterContactId,
          authorizedRequesterClientId,
          notificationAudience: readNotificationAudience(match.metadata),
          namedConversation: replyTarget?.namedConversation,
        });
        if (handled) {
          return handled;
        }
      } else if (diagnostics) {
        diagnostics.threading.tokenLookupMissReason = 'token_not_found';
      }
    } catch (error) {
      if (isInboundRetryLaterError(error)) throw error;
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.warn('processInboundEmailInApp: reply-token threading failed (continuing)', {
        tenantId,
        providerId,
        emailId: emailData.id,
        error: errorMessage,
      });
      if (diagnostics) {
        diagnostics.threading.tokenLookupMissReason = 'token_lookup_error';
        diagnostics.threading.tokenLookupError = errorMessage;
      }
    }
  }

  // Thread headers fallback.
  let threadedTicketId: string | null = null;
  let threadedParentCommentId: string | null = null;
  let threadedThreadId: string | null = null;
  let threadedNamedConversation = false;
  if (!rerouteToNewTicket) {
    if (diagnostics) {
      diagnostics.threading.headerLookupAttempted = true;
    }

    try {
      let threadTarget = emailData.inReplyTo
        ? await resolveReplyTargetFromOutboundMessageId({
            tenantId,
            rfcMessageId: emailData.inReplyTo,
          })
        : null;
      if (!threadTarget) {
        threadTarget = await resolveReplyTargetFromReferences({
          tenantId,
          references: emailData.references,
        });
      }
      if (!threadTarget) {
        threadTarget = await resolveReplyTargetFromProviderThreadId({
          tenantId,
          providerThreadId: emailData.threadId,
        });
      }

      if (threadTarget) {
        threadedTicketId = threadTarget.ticketId;
        threadedParentCommentId = threadTarget.parentCommentId;
        threadedThreadId = threadTarget.threadId;
        threadedNamedConversation = Boolean(threadTarget.namedConversation);
        if (diagnostics) {
          diagnostics.threading.headerLookupMatched = true;
          diagnostics.threading.headerLookupMissReason = null;
          diagnostics.threading.matchedBy = 'thread_headers';
          diagnostics.threading.matchedTicketId = threadTarget.ticketId;
        }
      } else if (emailData.inReplyTo || emailData.references?.length || emailData.threadId) {
        const ticket = await findTicketByEmailThread(
          {
            threadId: emailData.threadId,
            inReplyTo: emailData.inReplyTo,
            references: emailData.references,
            // An inbound message's Message-ID is its identity, not evidence
            // that it belongs to a pre-existing conversation.  Passing it as
            // a parent candidate lets a separately delivered MIME with a
            // forgeable duplicate Message-ID attach to another ticket.
            originalMessageId: emailData.inReplyTo ?? undefined,
          },
          tenantId
        );
        if (ticket?.ticketId) {
          threadedTicketId = ticket.ticketId;
          if (diagnostics) {
            diagnostics.threading.headerLookupMatched = true;
            diagnostics.threading.headerLookupMissReason = null;
            diagnostics.threading.matchedBy = 'thread_headers';
            diagnostics.threading.matchedTicketId = ticket.ticketId;
          }
        } else if (diagnostics) {
          diagnostics.threading.headerLookupMissReason = 'header_no_match';
        }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.warn('processInboundEmailInApp: header threading failed (continuing)', {
        tenantId,
        providerId,
        emailId: emailData.id,
        error: errorMessage,
      });
      if (diagnostics) {
        diagnostics.threading.headerLookupMissReason = 'header_lookup_error';
        diagnostics.threading.headerLookupError = errorMessage;
      }
    }
  }

  if (threadedTicketId) {
    const handled = await handleThreadedReply({
      ticketId: threadedTicketId,
      matchedBy: 'thread_headers',
      parentCommentId: threadedParentCommentId,
      threadId: threadedThreadId,
      namedConversation: threadedNamedConversation,
    });
    if (handled) {
      return handled;
    }
  }

  // The mailbox owner's reply never opens a ticket.
  if (isOwnerReply) return skipOwnMailboxMessage('no_ticket_match');

  // New ticket path.
  // Inbound email rules run only here — replies that threaded above never reach
  // this point — and before defaults resolution so skip rules work even for
  // tenants with no inbound defaults configured.
  const ruleEvaluation = await evaluateInboundEmailRules({ tenantId, providerId, emailData });
  const ruleOutcome = ruleEvaluation.outcome;
  if (ruleEvaluation.trace.length > 0 || ruleOutcome.kind !== 'none') {
    console.info('processInboundEmailInApp: inbound email rules evaluated', {
      tenantId,
      providerId,
      emailId: emailData.id,
      rulesConsidered: ruleEvaluation.trace.length,
      matchedRuleId: 'ruleId' in ruleOutcome ? ruleOutcome.ruleId : null,
      matchedRuleName: 'ruleName' in ruleOutcome ? ruleOutcome.ruleName : null,
      outcome: ruleOutcome.kind,
    });
  }

  if (ruleOutcome.kind === 'skip') {
    if (diagnostics) {
      diagnostics.threading.failureReason = 'rule_skip';
    }
    return withDiagnostics(
      {
        outcome: 'skipped',
        reason: 'rule_skip',
        rule: { ruleId: ruleOutcome.ruleId, ruleName: ruleOutcome.ruleName },
      },
      diagnostics
    );
  }

  const ruleAssignedClientId = ruleOutcome.kind === 'assign_client' ? ruleOutcome.clientId : null;
  const ruleAssignedContactIdFromMatch = ruleOutcome.kind === 'assign_client' ? ruleOutcome.contactId ?? null : null;
  const ruleAssignedAssetId = ruleOutcome.kind === 'assign_client' ? ruleOutcome.assetId ?? null : null;
  const ruleDestinationDefaults =
    ruleOutcome.kind === 'set_destination' || ruleOutcome.kind === 'fallback_destination'
      ? (ruleOutcome.defaults as any)
      : null;
  const appliedRule =
    ruleOutcome.kind !== 'none'
      ? { ruleId: ruleOutcome.ruleId, ruleName: ruleOutcome.ruleName }
      : null;

  const providerDefaults = await resolveInboundTicketDefaults(tenantId, providerId);
  if (!providerDefaults && !ruleDestinationDefaults) {
    console.warn('processInboundEmailInApp: missing inbound ticket defaults; skipping email', {
      tenantId,
      providerId,
      emailId: emailData.id,
    });
    if (diagnostics) {
      diagnostics.threading.failureReason = 'missing_defaults';
    }
    return withDiagnostics({ outcome: 'skipped', reason: 'missing_defaults' }, diagnostics);
  }

  const matchedSenderContact = await resolveSenderContact({
    defaultClientId: ruleAssignedClientId ?? providerDefaults?.client_id ?? null,
  });

  // Forwarded-sender attribution. `authorContact` is the forwarder: an authenticated internal user
  // who stays the author of the ticket's first comment. `destinationContact` is the client-side
  // contact recovered from the forwarded content; it only chooses the ticket's client/contact.
  // They must stay separate: the recovered address is unauthenticated text, so it may select a
  // destination but must never supply an identity or authorship.
  const authorContact = matchedSenderContact;
  let destinationContact: NonNullable<typeof matchedSenderContact> | null = null;
  if (authorContact?.user_type === 'internal' && isForwardedSenderResolutionEnabled()) {
    const logNotApplied = (reason: string, extra: Record<string, unknown> = {}) =>
      console.info('inbound_email_forwarded_sender_not_applied', {
        tenantId, providerId, emailId: emailData.id, reason, ...extra,
      });
    try {
      const forwarded = await analyzeForwardedSender({
        headers: emailData.headers,
        text: emailData.body?.text,
        html: emailData.body?.html,
        attachments: emailData.attachments,
      });
      if (forwarded.status === 'not-applied') {
        logNotApplied(forwarded.reason);
      } else if (forwarded.status === 'attributed') {
        if (ruleAssignedClientId) {
          logNotApplied('rule-assigned-client', { source: forwarded.source });
        } else {
          const candidate = await findContactByEmail(forwarded.sender.email, tenantId, {
            defaultClientId: providerDefaults?.client_id ?? null,
          });
          if (!candidate) {
            logNotApplied('no-contact-match', { source: forwarded.source });
          } else if (candidate.user_type === 'internal') {
            // A forward may hand the app a contact, never an identity.
            logNotApplied('internal-match', { source: forwarded.source });
          } else if (!candidate.contact_id || !candidate.client_id) {
            logNotApplied('no-contact-match', { source: forwarded.source });
          } else {
            destinationContact = candidate;
            console.info('inbound_email_forwarded_sender_attributed', {
              tenantId,
              providerId,
              emailId: emailData.id,
              source: forwarded.source,
              original_contact_id: candidate.contact_id,
              client_id: candidate.client_id,
              forwarder_user_id: authorContact.user_id ?? null,
            });
          }
        }
      }
    } catch (error) {
      // Attribution is an enhancement: failing to read the forward falls back to today's behaviour.
      console.warn('processInboundEmailInApp: forwarded sender detection failed (continuing)', {
        tenantId, providerId, emailId: emailData.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let domainMatchedClientId: string | null = null;
  let domainAutoCreateContacts = false;
  let domainMatchedContactId: string | null = null;
  if (!ruleAssignedClientId && !matchedSenderContact && senderEmail) {
    const senderDomain = extractEmailDomain(senderEmail);
    if (senderDomain) {
      const mapping = await findInboundEmailDomainMapping(senderDomain, tenantId);
      domainMatchedClientId = mapping?.clientId ?? null;
      domainAutoCreateContacts = mapping?.autoCreateContacts ?? false;
      if (domainMatchedClientId) {
        domainMatchedContactId = await findValidClientPrimaryContactId(domainMatchedClientId, tenantId);
      }
    }
  }

  const matchedSenderClientId = matchedSenderContact?.client_id || undefined;
  const matchedSenderContactId = matchedSenderContact?.contact_id || undefined;
  // Routing identity: the forwarded contact when attribution applied, else the sender's own match.
  // Authorship below keeps using matchedSenderContact (the forwarder), never these.
  const routingClientId = destinationContact?.client_id || matchedSenderClientId;
  const routingContactId = destinationContact?.contact_id || matchedSenderContactId;

  // A rule-assigned client wins over sender-based matching: the sender is a
  // service mailbox, not the client the email is about. The sender contact is
  // only kept when it belongs to the assigned client.
  const senderContactInRuleClient = Boolean(
    ruleAssignedClientId &&
      matchedSenderContact?.contact_id &&
      matchedSenderClientId === ruleAssignedClientId
  );
  let ruleAssignedContactId: string | null = null;
  if (ruleAssignedClientId) {
    ruleAssignedContactId = ruleAssignedContactIdFromMatch ?? (senderContactInRuleClient
      ? matchedSenderContactId ?? null
      : await findValidClientPrimaryContactId(ruleAssignedClientId, tenantId));
  }

  // Rule destination defaults (set_destination / non-match fallback) sit above
  // the contact/client/provider cascade.
  let defaults: any = ruleDestinationDefaults;
  let destinationSource: string | null = ruleDestinationDefaults
    ? ruleOutcome.kind === 'set_destination'
      ? 'rule_destination'
      : 'rule_fallback_destination'
    : null;
  let destinationFallbackReason: string | null = null;

  if (!defaults) {
    const destinationResolution = await resolveEffectiveInboundTicketDefaults({
      tenant: tenantId,
      providerId,
      providerDefaults,
      matchedContactId: ruleAssignedClientId
        ? ruleAssignedContactIdFromMatch ?? (senderContactInRuleClient
          ? matchedSenderContactId ?? null
          : null)
        : routingContactId ?? null,
      matchedContactClientId: ruleAssignedClientId
        ? ruleAssignedContactIdFromMatch
          ? ruleAssignedClientId
          : senderContactInRuleClient
          ? ruleAssignedClientId
          : null
        : routingClientId ?? null,
      domainMatchedClientId: ruleAssignedClientId
        ? senderContactInRuleClient
          ? null
          : ruleAssignedClientId
        : domainMatchedClientId,
    });
    defaults = destinationResolution.defaults;
    destinationSource = destinationResolution.source;
    destinationFallbackReason = destinationResolution.fallbackReason ?? null;
  }

  if (!defaults) {
    console.warn('processInboundEmailInApp: no effective inbound destination resolved; skipping email', {
      tenantId,
      providerId,
      emailId: emailData.id,
      source: destinationSource,
      fallbackReason: destinationFallbackReason,
    });
    if (diagnostics) {
      diagnostics.threading.failureReason = 'missing_defaults';
    }
    return withDiagnostics({ outcome: 'skipped', reason: 'missing_defaults' }, diagnostics);
  }

  console.debug('processInboundEmailInApp: resolved inbound destination source', {
    tenantId,
    providerId,
    emailId: emailData.id,
    source: destinationSource,
    fallbackReason: destinationFallbackReason,
  });
  let targetClientId = ruleAssignedClientId ?? routingClientId ?? defaults.client_id;
  let targetContactId = ruleAssignedClientId
    ? ruleAssignedContactId ?? undefined
    : routingContactId;

  // Domain fallback: if no exact contact match, use explicitly configured inbound-domain client mapping.
  if (!ruleAssignedClientId && !matchedSenderContact && domainMatchedClientId) {
    targetClientId = domainMatchedClientId;
    targetContactId = domainMatchedContactId ?? undefined;
  }

  // Only treat the email as authored by a contact when we have an exact sender
  // email match that is consistent with the ticket's client.
  const matchedSenderIsInternalUser = matchedSenderContact?.user_type === 'internal';
  const senderContactUsableAsAuthor = !ruleAssignedClientId || senderContactInRuleClient;
  // LEVERAGE: friction inbound-sender-resolution
  let commentAuthorContactId =
    matchedSenderIsInternalUser || !senderContactUsableAsAuthor ? undefined : matchedSenderContactId;
  const commentAuthorUserId = senderContactUsableAsAuthor
    ? matchedSenderContact?.user_id ?? null
    : null;
  let commentAuthorType = matchedSenderIsInternalUser ? 'internal' : 'contact';

  const clientMatchSource =
    ruleOutcome.kind === 'assign_client'
      ? ruleOutcome.matchSource
      : destinationContact
        ? 'forwarded_sender_match'
        : matchedSenderContact?.contact_id
        ? 'email_match'
        : domainMatchedClientId
          ? 'domain_match'
          : 'provider_default';

  // Ticket creation requires a client. If neither defaults nor sender/domain matching
  // can resolve one, skip without failing the webhook.
  if (!targetClientId) {
    console.warn('processInboundEmailInApp: no target client resolved; skipping email', {
      tenantId,
      providerId,
      emailId: emailData.id,
      senderEmail,
    });
    if (diagnostics) {
      diagnostics.threading.failureReason = 'missing_defaults';
    }
    return withDiagnostics({ outcome: 'skipped', reason: 'missing_defaults' }, diagnostics);
  }

  // New-ticket idempotency: ticket could have been created in another parallel process.
  const existingTicketAfterDefaults = await findExistingEmailTicket({
    tenantId,
    providerId,
    messageId: emailData.id,
    sourceSha256: emailData.sourceSha256,
  });
  if (existingTicketAfterDefaults) {
    if (diagnostics) {
      diagnostics.threading.matchedTicketId = existingTicketAfterDefaults.ticketId;
      diagnostics.threading.failureReason = 'deduped';
    }
    return withDiagnostics({
      outcome: 'deduped',
      dedupeKey,
      ticketId: existingTicketAfterDefaults.ticketId,
    }, diagnostics);
  }

  let autoCreatedContactId: string | undefined;
  let autoCreateSkipReason: NonNullable<ProcessInboundEmailInAppDiagnostics['senderResolution']>['autoCreateSkipReason'] = null;
  const autoCreateEligible = Boolean(!ruleAssignedClientId && !matchedSenderContact && domainMatchedClientId && domainAutoCreateContacts && senderEmail && targetClientId === domainMatchedClientId);
  if (autoCreateEligible) {
    const automated = detectAutomatedInboundMessage(emailData).isAutomated;
    if (senderIsProviderMailbox) autoCreateSkipReason = 'provider_mailbox';
    else if (automated) autoCreateSkipReason = 'automated';
    else if (!contactSenderTrusted) autoCreateSkipReason = 'auth_not_aligned';
    else {
      const created = await createContactForInboundSender({ email: senderEmail!, name: senderName, clientId: domainMatchedClientId! }, tenantId, {
        existingConnection: options.durableExecution?.trx,
        inboxId: options.durableExecution?.inboxId,
        contactEventPublisher: options.durableExecution?.eventPublishers?.contact,
        providerId,
        emailId: emailData.id,
        onSkip: (reason) => { autoCreateSkipReason = reason; },
      });
      autoCreatedContactId = created?.contactId;
      if (!created) {
        if (!autoCreateSkipReason) autoCreateSkipReason = 'error';
      } else if (created.created) {
        console.info('processInboundEmailInApp: auto-created contact for domain-matched sender', { tenantId, providerId, emailId: emailData.id, clientId: domainMatchedClientId, contactId: created.contactId });
      }
    }
  } else if (domainMatchedClientId && !domainAutoCreateContacts) autoCreateSkipReason = 'auto_create_disabled';
  if (autoCreatedContactId) {
    targetContactId = autoCreatedContactId;
    commentAuthorContactId = autoCreatedContactId;
    commentAuthorType = 'contact';
  }
  if (diagnostics) diagnostics.senderResolution = { autoCreatedContactId: autoCreatedContactId ?? null, autoCreateSkipReason };

  // The matched contact's own explicit location, read before the ticket is built so the precedence
  // in the createTicketFromEmail call below is a single readable expression. `remote` resolves to
  // null here and therefore yields to the mailbox defaults. Only an *explicit* link counts: the
  // client-default fallback is the model's job, and letting it happen there keeps the "different
  // client than the defaults" case from borrowing the wrong client's default.
  let contactExplicitLocationId: string | undefined;
  if (targetContactId) {
    try {
      const { withAdminTransaction, tenantDb } = await import('@alga-psa/db');
      const { getContactLocations } = await import('../../models/contactLocation');
      contactExplicitLocationId = await withAdminTransaction(async (trx: any) => {
        const contact = await tenantDb(trx, tenantId).table('contacts')
          .where({ contact_name_id: targetContactId })
          .first(['work_arrangement']);
        if (contact?.work_arrangement === 'remote') return undefined;
        const links = await getContactLocations(trx, tenantId, targetContactId!);
        const active = links.filter((link) => link.is_active);
        const primary = active.find((link) => link.is_primary) ?? (active.length === 1 ? active[0] : undefined);
        return primary?.location_id;
      });
    } catch (error) {
      // An unreadable link list must not drop the email; the defaults still apply.
      console.error('Failed to resolve the inbound contact location', { tenantId, emailId: emailData.id, error });
    }
  }

  // A forward is trimmed in the description (and the opening comment, which reuses these blocks)
  // only when the raw MIME will be archived as the `original_email` artifact. Durable execution
  // archives it after commit through an `original_email` manifest row that is always written, and
  // its artifact worker re-parses the same staged source, so the same payload check holds there.
  const archiveConfirmed = await canArchiveOriginalEmail(emailData);
  const { html: parsedHtml, text: parsedText } = newTicketBodyForDescription(parsedEmail, emailData.body, { archiveConfirmed });
  const blocks = await blocksFromEmailBody({
    html: parsedHtml,
    text: parsedText,
  });
  const serializedBlocks = JSON.stringify(blocks);
  const seededWatchList = mergeTicketWatchListRecipients(
    inboundWatchListRecipients,
    buildUnmatchedSenderWatchListRecipients(commentAuthorContactId ?? null)
  );
  const seededAttributes = setTicketWatchListOnAttributes(undefined, seededWatchList);

  const ticketResult = await createTicketFromEmail(
    {
      title: emailData.subject || '(no subject)',
      description: serializedBlocks,
      client_id: targetClientId,
      contact_id: targetContactId,
      source: 'email',
      board_id: defaults.board_id,
      status_id: defaults.status_id,
      priority_id: defaults.priority_id,
      category_id: defaults.category_id,
      subcategory_id: defaults.subcategory_id,
      // Location precedence (OQ1, confirmed): the matched contact's own explicit link wins, because
      // the person who emailed knows where they are better than the mailbox does; then the
      // mailbox defaults, but only when the client we inferred is the defaults' client (otherwise
      // the location would belong to someone else); then `undefined`, which lets
      // TicketModel.createTicket fall back to the client's default location. A remote contact
      // resolves to null and so skips straight on to the defaults.
      location_id: contactExplicitLocationId
        ?? (targetClientId === defaults.client_id ? (defaults.location_id ?? undefined) : undefined),
      entered_by: defaults.entered_by,
      email_metadata: {
        messageId: normalizeStoredMessageId(emailData.id),
        sourceSha256: emailData.sourceSha256,
        threadId: emailData.threadId,
        from: emailData.from,
        inReplyTo: normalizeStoredMessageId(emailData.inReplyTo),
        references: (emailData.references ?? []).map((reference) => normalizeStoredMessageId(reference)),
        providerId,
        authResults: senderAuthResults,
        clientMatchSource,
        ...(autoCreatedContactId ? { autoCreatedContactId } : {}),
        ...(appliedRule
          ? { appliedRuleId: appliedRule.ruleId, appliedRuleName: appliedRule.ruleName,
              ...(ruleOutcome.kind === 'assign_client' ? { ruleClientMatchedBy: ruleOutcome.matchedBy } : {}) }
          : {}),
      },
      attributes: seededAttributes ?? undefined,
      // A forwarded ticket belongs to the original sender's contact, but that contact did not send
      // this email: the internal forwarder did. Keep the recovered address out of the actor record.
      ...(destinationContact ? { sender_contact_id: null } : {}),
    },
    tenantId,
    ...helperExtraArgs('ticket')
  );

  if (ruleAssignedAssetId) {
    try {
      await withTenantAdminTransaction(tenantId, async (trx: any) => {
        await associateAssetWithTicket(trx, tenantId, ruleAssignedAssetId, ticketResult.ticket_id, new Date().toISOString());
      });
    } catch (error) {
      console.warn('processInboundEmailInApp: failed to associate rule-matched asset with ticket', {
        tenantId, ticketId: ticketResult.ticket_id, assetId: ruleAssignedAssetId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const commentId = await createCommentFromEmail(
    {
      ticket_id: ticketResult.ticket_id,
      content: serializedBlocks,
      source: 'email',
      // First comment on a brand-new ticket: marked as the opener. `opensTicket` implies in-app
      // only (the TICKET_CREATED email already notifies the tech with the same body).
      opensTicket: true,
      attachmentCount: countNonInlineAttachments(emailData.attachments),
      // Unmatched inbound senders are still customer-originated replies even
      // when we cannot resolve them to an existing contact record.
      author_type: commentAuthorType,
      author_id: commentAuthorUserId ?? undefined,
      contact_id: commentAuthorContactId ?? undefined,
      metadata: {
        email: buildCommentEmailMetadata({
          matchedSenderEmail: matchedSenderContact?.matched_email ?? senderEmail ?? null,
          primaryContactEmail: matchedSenderContact?.email ?? null,
        }),
        parser: {
          confidence: parsedEmail?.confidence,
          strategy: parsedEmail?.strategy,
          heuristics: parsedEmail?.appliedHeuristics,
          warnings: parsedEmail?.warnings,
        },
        unmatchedSender: !matchedSenderContact && !autoCreatedContactId,
        inboundReopenDecision: rerouteReasonMetadata ?? undefined,
      },
    },
    tenantId,
    ...helperExtraArgs('comment')
  );

  if (!skipInlineArtifacts) {
    const artifactsResult = await processInboundEmailArtifactsBestEffort({
      tenantId,
      providerId,
      ticketId: ticketResult.ticket_id,
      emailData,
      scopeLabel: 'new-ticket',
      clientVisibleAttachments: Boolean(
        !matchedSenderIsInternalUser
        && ((matchedSenderContact?.client_id && matchedSenderContact.client_id === targetClientId) || Boolean(autoCreatedContactId))
      ),
      // The description of a ticket is always readable by the client.
      clientVisibleEmbeddedImages: true,
    });
    await applyEmbeddedImageUrlMappingsToStoredBodies({
      tenantId,
      html: parsedHtml,
      text: parsedText,
      mappings: artifactsResult?.embeddedImageUrlMappings ?? [],
      targets: [
        { kind: 'comment', id: commentId, originalContent: serializedBlocks },
        { kind: 'ticket-description', id: ticketResult.ticket_id, originalContent: serializedBlocks },
      ],
    });
  }

  if (diagnostics) {
    diagnostics.threading.failureReason = 'new_ticket_created';
  }
  return withDiagnostics({
    outcome: 'created',
    ticketId: ticketResult.ticket_id,
    ticketNumber: ticketResult.ticket_number,
    commentId,
  }, diagnostics);
}
