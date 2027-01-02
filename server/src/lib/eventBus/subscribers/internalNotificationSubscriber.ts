import { mainStreamCommentSql } from '@alga-psa/shared/lib/commentAudience';
import { resolveCoManagedCommentStep, audienceRecipients } from '../../notifications/coManagedCommentDelivery';
import { projectCoManagedNotificationSnapshot } from '@alga-psa/co-managed/sharedWorkProjection';
import { CO_MANAGED_LEDGER } from '@shared/lib/deliveryLedger';
import { isClientUserType, isInteractiveUserType } from '@alga-psa/types';

import { readTicketNotificationActor, resolveTicketNotificationActorName } from '../../notifications/ticketNotificationContext';

import { readAssignedTeamId } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { getTenantDefaultLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { getEventBus } from '../index';
import {
  EventType, BaseEvent, EventSchemas, TicketCreatedEvent, TicketUpdatedEvent, TicketClosedEvent, TicketAssignedEvent, TicketAdditionalAgentAssignedEvent, TicketCommentAddedEvent, TicketCommentUpdatedEvent, ProjectCreatedEvent, ProjectAssignedEvent, ProjectTaskAssignedEvent, ProjectTaskAdditionalAgentAssignedEvent, TaskCommentAddedEvent, TaskCommentUpdatedEvent, InvoiceGeneratedEvent, MessageSentEvent, UserMentionedInDocumentEvent, AppointmentRequestCreatedEvent, AppointmentRequestApprovedEvent, AppointmentRequestDeclinedEvent, AppointmentRequestCancelledEvent, CalendarShareGrantedEvent, ProjectMilestoneReadyEvent, ProjectBudgetThresholdReachedEvent, ProjectBudgetExceededEvent, CheckoutDeclinedEvent, AssetCheckinDueEvent
} from '@alga-psa/event-bus/events';
import { createNotificationFromTemplateInternal } from '@alga-psa/notifications/actions';
import { getUserLocale } from '@alga-psa/notifications/actions/internal-notification-actions/createNotificationCore';
import logger from '@alga-psa/core/logger';
import { getConnection } from '../../db/db';
import { resolveEffectiveTimeZone, normalizeIanaTimeZone, registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { formatInTimeZone } from 'date-fns-tz';
import { formatDate as formatAppointmentDate, formatTime as formatAppointmentTime } from '@alga-psa/scheduling/actions';
import type { Knex } from 'knex';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { resolveNotificationLinks } from '../../utils/notificationLinkResolver';
import { resolveTicketNoticeUrl } from '../../notifications/serviceRequestNoticeLink';
import { deliverUserMentionEmail, lazyMentionRecipients } from '../../notifications/mentionEmailDelivery';
import { extractMentionUserIds, individualMentionIds, resolveEveryoneMention } from '../../notifications/mentionRecipients';
import {
  INBOUND_OUTBOX_EVENT_TYPES,
  reserveInboundOutboxEventForConsumer,
  completeInboundOutboxEventForConsumer,
  recordInboundOutboxDeliveryFailure,
  newInboundDeliveryOwner,
} from '@alga-psa/shared/services/email/inboundEmailConsumerDedupe';
import { resolveTicketSubjectLabel, usableDisplayName } from '@alga-psa/shared/lib/ticketRequesterDisplay';
import { isInboundOutboxEvent } from '@alga-psa/shared/services/email/inboundEmailDurableStore';
import {
  resolveBoardNotificationAudience,
  type BoardNotificationTicketContext,
  type ResolvedRecipient,
} from '@alga-psa/shared/lib/tickets/boardNotificationRules';
import type {
  ChatChannelDestination,
  ChatChannelEventKind,
  ChatTicketCardCommentContext,
  ChatTicketCardPayload,
  ChatTicketCardTicketSummary,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import { deliverChatTicketCard } from '@alga-psa/notifications/realtime/chatChannelDelivery';
import { getCheckoutNotificationContext } from '@alga-psa/shared/models/assetCheckoutModel';
import { evaluateFeatureFlag } from '@alga-psa/core/features';
import { ASSET_CHECKOUT_FEATURE_FLAG } from '../../feature-flags/rootFeatureFlagBootstrap';
import { getAllTicketAssignees } from '@alga-psa/shared/lib/tickets/ticketAssignees';
import { filterRecipientsWhoCanReadTicket, filterUserIdsWhoCanReadTicket } from '../../notifications/boardNotificationAudience';
import { deliverCoManagedSeatSharedNoteNotifications } from '../../notifications/coManagedSeatNotifications';
import { formatCurrencyWithSymbol } from '@alga-psa/core/formatters';
import { filterRecipientsWhoCanReadProject } from '../../notifications/projectNotificationAudience';
import { lazyAudience, readTicketCommentAudience } from '@alga-psa/shared/lib/notificationAudience';
import type { CommentAudience } from '@alga-psa/shared/lib/commentAudience';

/** Consumers of the inbound outbox events use this stable ledger consumer id. */
const INBOUND_OUTBOX_NOTIFICATION_CONSUMER = 'internal-notification';

/**
 * Handlers accept an optional shared connection/transaction. The durable
 * inbound-outbox path runs the whole handler inside ONE Postgres transaction
 * (reserve -> effect -> `delivered` mark) so a crash before commit rolls back
 * the effect AND the reservation together (true exactly-once). `propagateErrors`
 * is set only on that path so a failed effect rolls the transaction back and is
 * recorded for retry by the recovery sweeper instead of being silently swallowed.
 */
interface InternalNotificationHandlerOptions {
  db?: Knex;
  propagateErrors?: boolean;
}

/**
 * Pairs one in-app mention with its email. The in-app result is the caller's to handle, exactly
 * as without the email; the email is best-effort and its failure is only logged. A user reached
 * only through `@everyone` is not in the caller's recipient batch, so their email is skipped.
 */
async function notifyMention(
  notification: Promise<unknown>,
  sendEmail: () => Promise<unknown>,
  context: { tenantId: string; userId: string; entityType: string; entityId: string },
): Promise<void> {
  const [inApp] = await Promise.allSettled([
    notification,
    sendEmail().catch(error => {
      logger.error('[InternalNotificationSubscriber] Mention email failed', { ...context, error });
    }),
  ]);
  if (inApp.status === 'rejected') throw inApp.reason;
}

function tenantScopedTable(db: Knex, table: string, tenant: string): Knex.QueryBuilder {
  return tenantDb(db, tenant).table(table);
}

type TicketNotificationSuppression = {
  suppressContactNotifications: boolean;
  suppressInternalNotifications: boolean;
};

function resolveTicketNotificationSuppression(payload: {
  suppressContactNotifications?: boolean;
  suppressInternalNotifications?: boolean;
}): TicketNotificationSuppression {
  return {
    suppressContactNotifications: payload.suppressContactNotifications === true,
    suppressInternalNotifications: payload.suppressInternalNotifications === true,
  };
}

function shouldCreateContactPortalTicketNotification(suppression: TicketNotificationSuppression): boolean {
  return !suppression.suppressContactNotifications;
}

function shouldCreateStaffTicketNotification(suppression: TicketNotificationSuppression): boolean {
  return !suppression.suppressInternalNotifications;
}

function shouldCreateTicketCommentNotification(
  suppression: TicketNotificationSuppression,
  recipientType: 'contact' | 'internal',
): boolean {
  return recipientType === 'internal'
    ? shouldCreateStaffTicketNotification(suppression)
    : shouldCreateContactPortalTicketNotification(suppression);
}

/**
 * Display name for a users row, or `fallback` when the row is missing or has no
 * usable name (a null first/last name must not render as "null null").
 */
// LEVERAGE: pattern user-display-name — `${u.first_name} ${u.last_name}` is repeated across handlers in this file
function userDisplayName(
  user: { first_name?: string | null; last_name?: string | null } | null | undefined,
  fallback: string
): string {
  const name = user ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() : '';
  return name || fallback;
}

const UNASSIGNED_CHAT_ACKNOWLEDGMENT_HINT =
  'Unassigned — Claim or assign this ticket to acknowledge it and stop unassigned reminders.';

function buildBoardNotificationTicketContext(ticket: {
  assigned_to?: string | null;
  priority_id?: string | null;
  category_id?: string | null;
  ticket_origin?: string | null;
  source?: string | null;
  email_metadata?: unknown;
}): BoardNotificationTicketContext {
  return {
    assignedTo: ticket.assigned_to ?? null,
    priorityId: ticket.priority_id ?? null,
    categoryId: ticket.category_id ?? null,
    ticketOrigin: ticket.ticket_origin ?? null,
    source: ticket.source ?? null,
    emailMetadata: ticket.email_metadata ?? null,
  };
}

function dedupeChatChannelDestinations(
  destinations: ChatChannelDestination[]
): ChatChannelDestination[] {
  const byKey = new Map<string, ChatChannelDestination>();
  for (const channel of destinations) {
    const key = `${channel.provider}:${channel.channelId}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        provider: channel.provider,
        channelId: channel.channelId,
        containerId: channel.containerId ?? null,
        displayName: channel.displayName ?? null,
      });
    } else {
      if (!existing.containerId && channel.containerId) {
        existing.containerId = channel.containerId;
      }
      if (!existing.displayName && channel.displayName) {
        existing.displayName = channel.displayName;
      }
    }
  }
  return Array.from(byKey.values());
}

function extractTicketDescriptionExcerpt(attributes: unknown): string | null {
  let raw: unknown;
  if (typeof attributes === 'string') {
    try {
      const parsed = JSON.parse(attributes);
      if (parsed && typeof parsed === 'object') {
        raw = (parsed as Record<string, unknown>).description;
      }
    } catch {
      return null;
    }
  } else if (attributes && typeof attributes === 'object') {
    raw = (attributes as Record<string, unknown>).description;
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  try {
    const text = convertBlockNoteToMarkdown(raw).replace(/[*_~`#\[\]]/g, '').trim();
    if (text) return truncateText(text, 300);
  } catch {
    // Fall back to plain/HTML stripping for legacy content.
  }
  const stripped = stripHtml(raw).trim();
  return stripped ? truncateText(stripped, 300) : null;
}

function toIsoTimestamp(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    return value.trim() || null;
  }
  return null;
}

async function loadChatTicketCardSummary(
  db: Knex,
  tenantId: string,
  ticketId: string,
  options: {
    internalUrl: string;
    statusOverride?: { statusId: string; statusName?: string | null };
  }
): Promise<ChatTicketCardTicketSummary | null> {
  const scopedDb = tenantDb(db, tenantId);
  const query = tenantScopedTable(db, 'tickets as t', tenantId).select(
    't.ticket_id',
    't.ticket_number',
    't.title',
    't.attributes',
    't.board_id',
    'b.board_name',
    't.status_id',
    's.name as status_name',
    't.is_closed',
    's.is_closed as status_is_closed',
    't.priority_id',
    'p.priority_name',
    't.category_id',
    'cat.category_name',
    't.client_id',
    'c.client_name',
    't.contact_name_id',
    'ct.full_name as contact_name',
    't.assigned_to',
    'au.first_name as assigned_to_first_name',
    'au.last_name as assigned_to_last_name',
    'au.email as assigned_to_email',
    't.assigned_team_id',
    'tm.team_name as assigned_team_name',
    't.entered_at',
    't.updated_at'
  );
  scopedDb.tenantJoin(query, 'boards as b', 't.board_id', 'b.board_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'categories as cat', 't.category_id', 'cat.category_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'contacts as ct', 't.contact_name_id', 'ct.contact_name_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'users as au', 't.assigned_to', 'au.user_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'teams as tm', 't.assigned_team_id', 'tm.team_id', { type: 'left' });

  const row = await query.where('t.ticket_id', ticketId).first();
  if (!row) return null;

  const effectiveStatusId = options.statusOverride?.statusId ?? row.status_id ?? null;
  let effectiveStatusName: string | null =
    options.statusOverride?.statusName ?? row.status_name ?? null;
  let effectiveIsClosed = Boolean(row.is_closed ?? row.status_is_closed);
  if (
    options.statusOverride?.statusId &&
    options.statusOverride.statusId !== row.status_id
  ) {
    const enteredStatusRow = await tenantScopedTable(db, 'statuses', tenantId)
      .select('name', 'is_closed')
      .where({ status_id: options.statusOverride.statusId })
      .first();
    if (enteredStatusRow) {
      effectiveStatusName = effectiveStatusName || enteredStatusRow.name || null;
      effectiveIsClosed = Boolean(enteredStatusRow.is_closed);
    }
  }

  const assignedTo = row.assigned_to || null;
  const assignedToName = assignedTo
    ? userDisplayName(
        { first_name: row.assigned_to_first_name, last_name: row.assigned_to_last_name },
        row.assigned_to_email || ''
      ) || null
    : null;

  return {
    ticketId: row.ticket_id,
    ticketNumber: row.ticket_number || 'Ticket',
    title: row.title || '',
    descriptionExcerpt: extractTicketDescriptionExcerpt(row.attributes),
    url: options.internalUrl,
    boardId: row.board_id ?? null,
    boardName: row.board_name ?? null,
    statusId: effectiveStatusId,
    statusName: effectiveStatusName,
    isClosed: effectiveIsClosed,
    priorityId: row.priority_id ?? null,
    priorityName: row.priority_name ?? null,
    categoryId: row.category_id ?? null,
    categoryName: row.category_name ?? null,
    clientId: row.client_id ?? null,
    clientName: row.client_name ?? null,
    contactId: row.contact_name_id ?? null,
    contactName: row.contact_name ?? null,
    assignedTo,
    assignedToName,
    assignedTeamId: row.assigned_team_id ?? null,
    assignedTeamName: row.assigned_team_name ?? null,
    createdAt: toIsoTimestamp(row.entered_at),
    updatedAt: toIsoTimestamp(row.updated_at),
  };
}

async function dispatchChatTicketCardPayloads(
  payloads: ChatTicketCardPayload[]
): Promise<void> {
  await Promise.allSettled(
    payloads.map(async (payload) => {
      try {
        const result = await deliverChatTicketCard(payload);
        if (result.status === 'failed') {
          logger.warn('[InternalNotificationSubscriber] Chat channel ticket card delivery failed', {
            eventKind: payload.eventKind,
            tenantId: payload.tenantId,
            ticketId: payload.ticket.ticketId,
            provider: payload.destination.provider,
            channelId: payload.destination.channelId,
            dedupeKey: payload.dedupeKey,
            errorCode: result.errorCode,
            errorMessage: result.errorMessage,
            retryable: result.retryable,
          });
        }
      } catch (error) {
        logger.warn('[InternalNotificationSubscriber] Chat channel ticket card delivery threw', {
          eventKind: payload.eventKind,
          tenantId: payload.tenantId,
          ticketId: payload.ticket.ticketId,
          provider: payload.destination.provider,
          channelId: payload.destination.channelId,
          dedupeKey: payload.dedupeKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })
  );
}

async function scheduleBoardChatChannelDeliveries(
  db: Knex,
  params: {
    eventKind: ChatChannelEventKind;
    tenantId: string;
    ticketId: string;
    destinations: ChatChannelDestination[];
    internalUrl: string;
    statusOverride?: { statusId: string; statusName?: string | null };
    comment?: ChatTicketCardCommentContext | null;
    dedupeKeyFor: (destination: ChatChannelDestination) => string;
    label: string;
  }
): Promise<void> {
  const uniqueDestinations = dedupeChatChannelDestinations(params.destinations);
  if (uniqueDestinations.length === 0) {
    return;
  }

  const ticketSummary = await loadChatTicketCardSummary(db, params.tenantId, params.ticketId, {
    internalUrl: params.internalUrl,
    statusOverride: params.statusOverride,
  });
  if (!ticketSummary) {
    return;
  }

  const acknowledgmentHint = ticketSummary.assignedTo
    ? null
    : UNASSIGNED_CHAT_ACKNOWLEDGMENT_HINT;

  const payloads: ChatTicketCardPayload[] = uniqueDestinations.map((destination) => ({
    eventKind: params.eventKind,
    tenantId: params.tenantId,
    ticket: ticketSummary,
    ...(params.comment ? { comment: params.comment } : {}),
    acknowledgmentHint,
    destination,
    dedupeKey: params.dedupeKeyFor(destination),
  }));

  const dispatchFn = () => {
    void dispatchChatTicketCardPayloads(payloads);
  };

  if ((db as { isTransaction?: boolean }).isTransaction) {
    registerAfterCommit(db as Knex.Transaction, dispatchFn, params.label);
  } else {
    dispatchFn();
  }
}

/**
 * The assignees, agents and team members who may be told about the ticket. Being on the ticket
 * only nominates them (time entry adds `ticket_resources` rows with no access check). An
 * out-of-scope seat technician stays an external party (F083).
 */
function filterTicketParticipants(db: Knex, tenantId: string, ticketId: string, userIds: readonly string[]): Promise<string[]> {
  return filterUserIdsWhoCanReadTicket(db, tenantId, ticketId, userIds, { outOfScopeSeats: 'external' });
}

/**
 * The mentioned users who may be told of this comment. Two separate questions: a client user is
 * told only when the STORED comment is requester-visible, and anyone only about a ticket they can
 * read. A mention is not a subscription, so an out-of-scope seat technician is refused.
 */
async function filterTicketCommentMentions<T extends { user_id: string; user_type?: string | null }>(
  db: Knex,
  tenantId: string,
  ticketId: string,
  mentionedUsers: T[],
  commentAudience: () => Promise<CommentAudience>,
): Promise<T[]> {
  const hideFromClients = mentionedUsers.some((user) => user.user_type === 'client')
    && (await commentAudience()) !== 'requester';
  const candidates = hideFromClients ? mentionedUsers.filter((user) => !isClientUserType(user.user_type)) : mentionedUsers;
  const readers = new Set(await filterUserIdsWhoCanReadTicket(
    db, tenantId, ticketId, candidates.map((user) => user.user_id), { outOfScopeSeats: 'refuse' },
  ));
  return candidates.filter((user) => readers.has(user.user_id));
}

/**
 * Handle ticket created events
 */
async function handleTicketCreated(event: TicketCreatedEvent, opts?: InternalNotificationHandlerOptions): Promise<void> {
  const { payload } = event;
  const { tenantId, ticketId, userId } = payload;
  // Creators can suppress either audience (e.g. a workflow that sends its own
  // notification, or a renewal ticket that is internal MSP work).
  const suppression = resolveTicketNotificationSuppression(payload);
  const notifyStaff = shouldCreateStaffTicketNotification(suppression);
  const notifyContactPortal = shouldCreateContactPortalTicketNotification(suppression);

  if (!notifyStaff && !notifyContactPortal) {
    logger.debug('[InternalNotificationSubscriber] Skipped ticket created notifications: all audiences suppressed', {
      ticketId,
      tenantId
    });
    return;
  }

  try {
    const db = opts?.db ?? await getConnection(tenantId);

    // Get ticket details including contact and the board's default team so we
    // can notify dispatchers when the ticket lands unassigned (e.g. from an
    // inbound email hitting a board with no default agent).
    const scopedDb = tenantDb(db, tenantId);
    const ticketQuery = tenantScopedTable(db, 'tickets as t', tenantId)
      .select(
        't.ticket_id',
        't.ticket_number',
        't.title',
        't.assigned_to',
        't.assigned_team_id',
        't.board_id',
        't.contact_name_id',
        't.client_id',
        't.priority_id',
        't.category_id',
        't.ticket_origin',
        't.source',
        't.email_metadata',
        'c.client_name',
        'b.board_name',
        'ct.full_name as contact_name',
        'ct.email as contact_email',
        'b.default_assigned_team_id as board_default_team_id'
      );
    scopedDb.tenantJoin(ticketQuery, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'contacts as ct', 't.contact_name_id', 'ct.contact_name_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'boards as b', 't.board_id', 'b.board_id', { type: 'left' });

    const ticket = await ticketQuery
      .where('t.ticket_id', ticketId)
      .first();

    if (!ticket) {
      logger.warn('[InternalNotificationSubscriber] Ticket not found', {
        ticketId,
        tenantId
      });
      return;
    }

    // Resolve links for both MSP and client portal
    const { internalUrl, portalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'ticket',
      ticketId,
      ticketNumber: ticket.ticket_number
    });

    const baseData = {
      ticketId: ticket.ticket_number || 'New Ticket',
      ticketTitle: ticket.title,
      // No client (inbound email, unmatched portal contact): name the contact,
      // then the sender's email, rather than interpolating an empty or id value.
      clientName: resolveTicketSubjectLabel({
        clientName: ticket.client_name,
        contactName: ticket.contact_name ?? payload.contactName,
        senderEmail: payload.senderEmail ?? ticket.email_metadata?.from?.email ?? ticket.contact_email,
      }) || 'Unknown'
    };

    // Everyone who gets the standard ticket-created notification; board
    // notification rule recipients in this set are skipped (no duplicates).
    const notifiedUserIds = new Set<string>();

    const notifyMspUser = async (userId: string) => {
      notifiedUserIds.add(userId);
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: userId,
        template_name: 'ticket-created',
        // LEVERAGE: pattern ticket-notification-audience — every ticket notification in this file repeats tenant + ticketAudience + link; a per-handler ticket notifier would declare the audience once.
        ticketAudience: { ticketId, audience: 'requester' },
        type: 'info',
        category: 'tickets',
        link: internalUrl,
        data: baseData
      });
    };

    if (!notifyStaff) {
      logger.debug('[InternalNotificationSubscriber] Skipped staff ticket created notifications due to suppression', {
        ticketId,
        tenantId
      });
    } else if (ticket.assigned_to) {
      // Primary assignee — single, direct notification.
      const [assigneeId] = await filterTicketParticipants(db, tenantId, ticketId, [ticket.assigned_to]);
      if (assigneeId) {
        await notifyMspUser(assigneeId);

        logger.info('[InternalNotificationSubscriber] Created notification for ticket created (MSP assignee)', {
          ticketId,
          userId: assigneeId,
          tenantId
        });
      }
    } else {
      // Unassigned at creation time: notify the dispatch team so someone picks
      // it up. Without this, tickets arriving from inbound email to a board
      // with no default agent produce zero MSP-side notifications — they
      // languish until someone manually scans the board.
      const teamId = ticket.assigned_team_id || ticket.board_default_team_id;
      if (teamId) {
        const teamMembersQuery = tenantScopedTable(db, 'team_members', tenantId);
        scopedDb.tenantJoin(teamMembersQuery, 'users', 'team_members.user_id', 'users.user_id');
        const teamMembers = await teamMembersQuery
          .select('team_members.user_id as user_id')
          .where({ 'team_members.team_id': teamId, 'users.is_inactive': false });

        const memberIds = await filterTicketParticipants(
          db,
          tenantId,
          ticketId,
          teamMembers.map((row: { user_id: string }) => row.user_id).filter(Boolean),
        );
        await Promise.all(memberIds.map(notifyMspUser));

        logger.info('[InternalNotificationSubscriber] Notified team for unassigned ticket', {
          ticketId,
          teamId,
          memberCount: memberIds.length,
          tenantId
        });
      } else {
        logger.info('[InternalNotificationSubscriber] Unassigned ticket has no team — no MSP notification dispatched', {
          ticketId,
          boardId: ticket.board_id,
          tenantId
        });
      }
    }

    // Board notification rules (trigger: created). One-shot queue alert to the
    // rule's users, teams, and chat channels; never assigns and never touches the watch list.
    if (ticket.board_id && notifyStaff) {
      // In-app principals only (`inAppUsers`): plain-address recipients are email-only.
      const { inAppUsers: ruleRecipients, chatChannels } = await resolveBoardNotificationAudience(
        db,
        tenantId,
        { kind: 'created', boardId: ticket.board_id },
        {
          excludeUserIds: [...notifiedUserIds, userId],
          ticketContext: buildBoardNotificationTicketContext(ticket),
        }
      );
      if (ruleRecipients.length > 0) {
        const visibleRecipients = await filterRecipientsWhoCanReadTicket(db, tenantId, ticketId, ruleRecipients);
        for (const recipient of visibleRecipients) {
          await createNotificationFromTemplateInternal(db, {
            tenant: tenantId,
            user_id: recipient.userId,
            template_name: 'ticket-board-created',
            ticketAudience: { ticketId, audience: 'requester' },
            type: 'info',
            category: 'tickets',
            link: internalUrl,
            data: { ...baseData, boardName: ticket.board_name || '' }
          });
        }
        logger.info('[InternalNotificationSubscriber] Created board notification rule notifications for ticket created', {
          ticketId,
          boardId: ticket.board_id,
          recipientCount: visibleRecipients.length,
          tenantId
        });
      }
      if (chatChannels.length > 0) {
        await scheduleBoardChatChannelDeliveries(db, {
          eventKind: 'ticket_created',
          tenantId,
          ticketId,
          destinations: chatChannels,
          internalUrl,
          dedupeKeyFor: (destination) =>
            `board-chat:ticket_created:${tenantId}:${ticketId}:${destination.provider}:${destination.channelId}`,
          label: `board-chat:ticket_created ticket=${ticketId}`,
        });
      }
    }

    // Create notification for client contact if they have portal access
    if (notifyContactPortal && ticket.contact_name_id && portalUrl) {
      // Check if contact has a user account
      const contactUser = await tenantScopedTable(db, 'users', tenantId)
        .select('user_id', 'user_type')
        .where({
          contact_id: ticket.contact_name_id,
          user_type: 'client'
        })
        .first();

      if (contactUser) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: contactUser.user_id,
          template_name: 'ticket-created-client',
          ticketAudience: { ticketId, audience: 'requester' },
          type: 'info',
          category: 'tickets',
          link: portalUrl,
          data: {
            ticketId: ticket.ticket_number || 'New Ticket',
            ticketTitle: ticket.title
          }
        });

        logger.info('[InternalNotificationSubscriber] Created notification for ticket created (client portal)', {
          ticketId,
          userId: contactUser.user_id,
          tenantId
        });
      }
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling ticket created', {
      error,
      ticketId,
      tenantId
    });
    if (opts?.propagateErrors) throw error;
  }
}

/**
 * Handle ticket status changed events. Drives the "status entered" trigger of
 * board notification rules: one in-app alert per rule recipient. Does not fire
 * at creation, never assigns, never touches the watch list.
 */
async function handleTicketStatusChanged(
  event: { id?: string; payload: any },
  opts?: InternalNotificationHandlerOptions
): Promise<void> {
  const { payload } = event;
  const { tenantId, ticketId, newStatusId } = payload;

  try {
    if (!shouldCreateStaffTicketNotification(resolveTicketNotificationSuppression(payload))) {
      return;
    }
    const db = opts?.db ?? await getConnection(tenantId);
    const scopedDb = tenantDb(db, tenantId);
    const ticketQuery = tenantScopedTable(db, 'tickets as t', tenantId)
      .select(
        't.ticket_id',
        't.ticket_number',
        't.title',
        't.board_id',
        't.status_id',
        't.assigned_to',
        't.priority_id',
        't.category_id',
        't.ticket_origin',
        't.source',
        't.email_metadata',
        'c.client_name',
        'b.board_name',
        's.name as status_name'
      );
    scopedDb.tenantJoin(ticketQuery, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'boards as b', 't.board_id', 'b.board_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
    const ticket = await ticketQuery.where('t.ticket_id', ticketId).first();
    if (!ticket?.board_id) return;

    const statusId = newStatusId ?? ticket.status_id;
    const enteredStatusName = statusId === ticket.status_id
      ? ticket.status_name
      : (await tenantScopedTable(db, 'statuses', tenantId).select('name').where({ status_id: statusId }).first())?.name;

    const assignees = await getAllTicketAssignees(db, tenantId, ticketId);
    // In-app principals only (`inAppUsers`): plain-address recipients are email-only.
    const { inAppUsers: recipients, chatChannels } = await resolveBoardNotificationAudience(
      db,
      tenantId,
      { kind: 'status_entered', statusId },
      {
        excludeUserIds: [...assignees, payload.actorUserId, payload.userId],
        ticketContext: buildBoardNotificationTicketContext(ticket),
      }
    );
    if (recipients.length === 0 && chatChannels.length === 0) return;
    const visibleRecipients = recipients.length > 0
      ? await filterRecipientsWhoCanReadTicket(db, tenantId, ticketId, recipients)
      : [];
    if (visibleRecipients.length === 0 && chatChannels.length === 0) return;

    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'ticket',
      ticketId,
      ticketNumber: ticket.ticket_number
    });
    for (const recipient of visibleRecipients) {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: recipient.userId,
        template_name: 'ticket-board-status-entered',
        ticketAudience: { ticketId, audience: 'requester' },
        type: 'info',
        category: 'tickets',
        link: internalUrl,
        data: {
          ticketId: ticket.ticket_number || 'Ticket',
          ticketTitle: ticket.title,
          clientName: ticket.client_name || 'Unknown',
          boardName: ticket.board_name || '',
          statusName: enteredStatusName || ticket.status_name || ''
        }
      });
    }
    if (visibleRecipients.length > 0) {
      logger.info('[InternalNotificationSubscriber] Created board notification rule notifications for status entered', {
        ticketId,
        boardId: ticket.board_id,
        statusId,
        recipientCount: visibleRecipients.length,
        tenantId
      });
    }
    if (chatChannels.length > 0) {
      const transitionKey = event.id || 'transition';
      await scheduleBoardChatChannelDeliveries(db, {
        eventKind: 'status_entered',
        tenantId,
        ticketId,
        destinations: chatChannels,
        internalUrl,
        statusOverride: { statusId, statusName: enteredStatusName || ticket.status_name || null },
        dedupeKeyFor: (destination) =>
          `board-chat:status_entered:${tenantId}:${ticketId}:${statusId}:${transitionKey}:${destination.provider}:${destination.channelId}`,
        label: `board-chat:status_entered ticket=${ticketId} status=${statusId}`,
      });
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling ticket status changed', {
      error,
      ticketId,
      tenantId
    });
    if (opts?.propagateErrors) throw error;
  }
}

/**
 * Get all users assigned to a project task (primary + additional agents)
 */
async function getAllTaskAssignees(
  db: Knex,
  tenantId: string,
  taskId: string
): Promise<string[]> {
  // Get primary assignee
  const task = await tenantScopedTable(db, 'project_tasks', tenantId)
    .select('assigned_to')
    .where({ task_id: taskId })
    .first();

  const assignees: string[] = [];
  if (task?.assigned_to) {
    assignees.push(task.assigned_to);
  }

  // Get additional agents
  const additionalAgents = await tenantScopedTable(db, 'task_resources', tenantId)
    .select('additional_user_id')
    .where({ task_id: taskId })
    .whereNotNull('additional_user_id');

  for (const agent of additionalAgents) {
    if (agent.additional_user_id && !assignees.includes(agent.additional_user_id)) {
      assignees.push(agent.additional_user_id);
    }
  }

  return assignees;
}

/**
 * Handle ticket assigned events (primary assignment + team members)
 */
async function handleTicketAssigned(event: TicketAssignedEvent, opts?: InternalNotificationHandlerOptions): Promise<void> {
  const { tenantId, ticketId, userId, assignedByUserId } = event.payload;
  const suppression = resolveTicketNotificationSuppression(event.payload);

  try {
    const db = opts?.db ?? await getConnection(tenantId);

    // Get ticket details including priority + creation time + contact so we
    // can decide whether to also post a client-portal notification.
    const scopedDb = tenantDb(db, tenantId);
    const ticketQuery = tenantScopedTable(db, 'tickets as t', tenantId)
      .select(
        't.ticket_number',
        't.title',
        't.assigned_to',
        't.entered_at',
        't.contact_name_id',
        'p.priority_name as priority',
        db.raw("TRIM(CONCAT(COALESCE(au.first_name, ''), ' ', COALESCE(au.last_name, ''))) as assigned_to_name")
      );
    scopedDb.tenantJoin(ticketQuery, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'users as au', 't.assigned_to', 'au.user_id', { type: 'left' });

    const ticket = await ticketQuery
      .where({ 't.ticket_id': ticketId })
      .first();

    if (!ticket) {
      logger.warn('[InternalNotificationSubscriber] Ticket not found for assignment', {
        ticketId,
        tenantId
      });
      return;
    }

    // Get the user who performed the assignment
    const assignedByUser = assignedByUserId ? await tenantScopedTable(db, 'users', tenantId)
      .select('first_name', 'last_name')
      .where({ user_id: assignedByUserId })
      .first() : null;

    const performedByName = userDisplayName(assignedByUser, 'Someone');

    // Resolve notification link
    const { internalUrl, portalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'ticket',
      ticketId,
      ticketNumber: ticket.ticket_number
    });

    // Notify the primary assigned user
    if (!shouldCreateStaffTicketNotification(suppression)) {
      logger.debug('[InternalNotificationSubscriber] Skipped ticket assigned staff notification due to suppression', {
        ticketId,
        tenantId
      });
    } else if ((await filterTicketParticipants(db, tenantId, ticketId, [userId])).length > 0) {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: userId,
        template_name: 'ticket-assigned',
        ticketAudience: { ticketId, audience: 'requester' },
        type: 'info',
        category: 'tickets',
        link: internalUrl,
        data: {
          ticketId: ticket.ticket_number,
          ticketNumber: ticket.ticket_number,
          ticketTitle: ticket.title,
          priority: ticket.priority,
          performedByName
        }
      });

      logger.info('[InternalNotificationSubscriber] Created notification for ticket assigned', {
        ticketId,
        userId,
        tenantId
      });
    }

    // Client-portal in-app notification — mirror the email-side rules in
    // ticketEmailSubscriber.handleTicketAssigned: fire only for first
    // individual agent assignments that happen AFTER ticket creation. The
    // ticket-created-client notification already covers creation time.
    const assignedTeamIdCheck = readAssignedTeamId(event.payload);
    const previousAssigneeId = (event.payload as any).previousAssigneeId as string | undefined;
    const previousAssigneeType = (event.payload as any).previousAssigneeType as 'user' | 'team' | undefined;
    const isFirstIndividualAssignment = !previousAssigneeId || previousAssigneeType === 'team';
    const enteredAtMs = ticket.entered_at ? new Date(ticket.entered_at).getTime() : 0;
    const CREATION_WINDOW_MS = 30_000;
    const isCreationTimeAssignment = enteredAtMs > 0 && (Date.now() - enteredAtMs) <= CREATION_WINDOW_MS;

    if (!shouldCreateContactPortalTicketNotification(suppression)) {
      logger.debug('[InternalNotificationSubscriber] Skipped ticket assigned client portal notification due to suppression', {
        ticketId,
        tenantId
      });
    } else if (
      !assignedTeamIdCheck &&
      ticket.contact_name_id &&
      portalUrl &&
      isFirstIndividualAssignment &&
      !isCreationTimeAssignment
    ) {
      const contactUser = await tenantScopedTable(db, 'users', tenantId)
        .select('user_id')
        .where({
          contact_id: ticket.contact_name_id,
          user_type: 'client'
        })
        .first();

      if (contactUser) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: contactUser.user_id,
          template_name: 'ticket-agent-assigned-client',
          ticketAudience: { ticketId, audience: 'requester' },
          type: 'info',
          category: 'tickets',
          link: portalUrl,
          data: {
            ticketId: ticket.ticket_number,
            ticketNumber: ticket.ticket_number,
            ticketTitle: ticket.title,
            assignedToName: ticket.assigned_to_name || 'An agent'
          }
        });

        logger.info('[InternalNotificationSubscriber] Created client-portal notification for agent assignment', {
          ticketId,
          contactUserId: contactUser.user_id,
          tenantId
        });
      }
    }

    // If this is a team assignment, notify team members (excluding primary assignee)
    const assignedTeamId = readAssignedTeamId(event.payload);
    if (assignedTeamId && shouldCreateStaffTicketNotification(suppression)) {
      const team = await tenantScopedTable(db, 'teams', tenantId)
        .select('team_name')
        .where({ team_id: assignedTeamId })
        .first();

      if (team) {
        const teamMembersQuery = tenantScopedTable(db, 'team_members', tenantId);
        scopedDb.tenantJoin(teamMembersQuery, 'users', 'team_members.user_id', 'users.user_id');
        const teamMembers = await teamMembersQuery
          .where({ 'team_members.team_id': assignedTeamId })
          .andWhere('users.is_inactive', false)
          .select('team_members.user_id');

        const memberIds = await filterTicketParticipants(
          db,
          tenantId,
          ticketId,
          teamMembers
            .map((m: { user_id: string }) => m.user_id)
            .filter((id: string) => id !== userId), // The primary assignee is handled above
        );

        for (const memberId of memberIds) {
          await createNotificationFromTemplateInternal(db, {
            tenant: tenantId,
            user_id: memberId,
            template_name: 'ticket-team-assigned',
            ticketAudience: { ticketId, audience: 'requester' },
            type: 'info',
            category: 'tickets',
            link: internalUrl,
            data: {
              ticketId: ticket.ticket_number,
              ticketNumber: ticket.ticket_number,
              ticketTitle: ticket.title,
              teamName: team.team_name,
              performedByName
            }
          });
        }

        logger.info('[InternalNotificationSubscriber] Created team member notifications for ticket assigned', {
          ticketId,
          teamId: assignedTeamId,
          memberCount: memberIds.length,
          tenantId
        });
      }
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling ticket assigned:', error);
    if (opts?.propagateErrors) throw error;
  }
}

/**
 * Handle ticket additional agent assigned events
 */
async function handleTicketAdditionalAgentAssigned(
  event: TicketAdditionalAgentAssignedEvent
): Promise<void> {
  const { tenantId, ticketId, primaryAgentId, additionalAgentId, assignedByUserId } = event.payload;
  const suppression = resolveTicketNotificationSuppression(event.payload);

  if (!shouldCreateStaffTicketNotification(suppression)) {
    logger.debug('[InternalNotificationSubscriber] Skipped additional agent assignment notification due to suppression', {
      ticketId,
      tenantId,
      additionalAgentId,
    });
    return;
  }

  try {
    const db = await getConnection(tenantId);

    // Get ticket details including priority
    const scopedDb = tenantDb(db, tenantId);
    const ticketQuery = tenantScopedTable(db, 'tickets as t', tenantId)
      .select(
        't.ticket_number',
        't.title',
        't.contact_name_id',
        'p.priority_name as priority'
      );
    scopedDb.tenantJoin(ticketQuery, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });

    const ticket = await ticketQuery
      .where({ 't.ticket_id': ticketId })
      .first();

    if (!ticket) {
      logger.warn('[InternalNotificationSubscriber] Ticket not found for additional agent assignment', {
        ticketId,
        tenantId
      });
      return;
    }

    // Get assigner name
    const assigner = await tenantScopedTable(db, 'users', tenantId)
      .select('first_name', 'last_name')
      .where({ user_id: assignedByUserId })
      .first();

    const assignerName = assigner
      ? `${assigner.first_name} ${assigner.last_name}`
      : 'Someone';

    // Resolve notification link
    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'ticket',
      ticketId,
      ticketNumber: ticket.ticket_number
    });

    // The two agents are independent recipients: one being refused does not affect the other.
    const agentsWithAccess = new Set(await filterTicketParticipants(
      db, tenantId, ticketId, [additionalAgentId, primaryAgentId].filter((id): id is string => !!id),
    ));

    // 1. Notify the additional agent being added
    if (agentsWithAccess.has(additionalAgentId)) {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: additionalAgentId,
        template_name: 'ticket-additional-agent-assigned',
        ticketAudience: { ticketId, audience: 'requester' },
        type: 'info',
        category: 'tickets',
        link: internalUrl,
        data: {
          ticketId: ticket.ticket_number,
          ticketNumber: ticket.ticket_number,
          ticketTitle: ticket.title,
          priority: ticket.priority,
          assignedByName: assignerName
        }
      });

      logger.info('[InternalNotificationSubscriber] Notified additional agent', {
        ticketId,
        additionalAgentId,
        tenantId
      });
    }

    // 2. Notify the primary agent (if they exist and didn't perform the action)
    if (primaryAgentId && primaryAgentId !== assignedByUserId && agentsWithAccess.has(primaryAgentId)) {
      const additionalAgent = await tenantScopedTable(db, 'users', tenantId)
        .select('first_name', 'last_name')
        .where({ user_id: additionalAgentId })
        .first();

      const additionalAgentName = additionalAgent
        ? `${additionalAgent.first_name} ${additionalAgent.last_name}`
        : 'An agent';

      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: primaryAgentId,
        template_name: 'ticket-additional-agent-added',
        ticketAudience: { ticketId, audience: 'requester' },
        type: 'info',
        category: 'tickets',
        link: internalUrl,
        data: {
          ticketId: ticket.ticket_number,
          ticketNumber: ticket.ticket_number,
          ticketTitle: ticket.title,
          additionalAgentName: additionalAgentName
        }
      });

      logger.info('[InternalNotificationSubscriber] Notified primary agent about additional agent', {
        ticketId,
        primaryAgentId,
        tenantId
      });
    } else {
      logger.debug('[InternalNotificationSubscriber] Skipping primary agent notification', {
        ticketId,
        primaryAgentId,
        assignedByUserId,
        reason: !primaryAgentId ? 'No primary agent'
          : primaryAgentId === assignedByUserId ? 'Primary agent performed the action'
          : 'Primary agent cannot read the ticket'
      });
    }

    // 3. Notify client (if they have portal access)
    if (ticket.contact_name_id) {
      const contactUser = await tenantScopedTable(db, 'users', tenantId)
        .select('user_id', 'first_name', 'last_name')
        .where({ contact_id: ticket.contact_name_id })
        .first();

      if (contactUser) {
        const additionalAgent = await tenantScopedTable(db, 'users', tenantId)
          .select('first_name', 'last_name')
          .where({ user_id: additionalAgentId })
          .first();

        const additionalAgentName = additionalAgent
          ? `${additionalAgent.first_name} ${additionalAgent.last_name}`
          : 'An agent';

        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: contactUser.user_id,
          template_name: 'ticket-additional-agent-added-client',
          ticketAudience: { ticketId, audience: 'requester' },
          type: 'info',
          category: 'tickets',
          link: internalUrl,
          data: {
            ticketId: ticket.ticket_number,
            ticketNumber: ticket.ticket_number,
            ticketTitle: ticket.title,
            additionalAgentName: additionalAgentName
          }
        });

        logger.info('[InternalNotificationSubscriber] Notified client about additional agent', {
          ticketId,
          contactUserId: contactUser.user_id,
          tenantId
        });
      }
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling ticket additional agent assigned:', error);
  }
}

/**
 * Handle project task additional agent assigned events
 */
async function handleProjectTaskAdditionalAgentAssigned(
  event: ProjectTaskAdditionalAgentAssignedEvent
): Promise<void> {
  const { tenantId, projectId, taskId, primaryAgentId, additionalAgentId, assignedByUserId } = event.payload;

  try {
    const db = await getConnection(tenantId);
    const scopedDb = tenantDb(db, tenantId);

    // Get task and project details
    const taskDataQuery = tenantScopedTable(db, 'project_tasks as pt', tenantId)
      .select('pt.task_name', 'pt.phase_id', 'p.project_name');
    scopedDb.tenantJoin(taskDataQuery, 'project_phases as ph', 'pt.phase_id', 'ph.phase_id', { type: 'left' });
    scopedDb.tenantJoin(taskDataQuery, 'projects as p', 'ph.project_id', 'p.project_id', {
      type: 'left',
      rootTenantColumn: 'ph.tenant',
    });
    const taskData = await taskDataQuery
      .where({ 'pt.task_id': taskId })
      .first();

    if (!taskData) {
      logger.warn('[InternalNotificationSubscriber] Task not found for additional agent assignment', {
        taskId,
        tenantId
      });
      return;
    }

    // Get assigner name
    const assigner = await tenantScopedTable(db, 'users', tenantId)
      .select('first_name', 'last_name')
      .where({ user_id: assignedByUserId })
      .first();

    const assignerName = assigner
      ? `${assigner.first_name} ${assigner.last_name}`
      : 'Someone';

    // Resolve notification link
    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'project_task',
      taskId,
      projectId,
      phaseId: taskData.phase_id
    });

    // 1. Notify the additional agent being added
    await createNotificationFromTemplateInternal(db, {
      tenant: tenantId,
      user_id: additionalAgentId,
      template_name: 'task-additional-agent-assigned',
      type: 'info',
      category: 'projects',
      link: internalUrl,
      metadata: { taskId, projectId },
      data: {
        taskName: taskData.task_name,
        projectName: taskData.project_name,
        assignedByName: assignerName
      }
    });

    logger.info('[InternalNotificationSubscriber] Notified additional agent for task', {
      taskId,
      additionalAgentId,
      tenantId
    });

    // 2. Notify the primary agent (if they didn't perform the action)
    if (primaryAgentId !== assignedByUserId) {
      const additionalAgent = await tenantScopedTable(db, 'users', tenantId)
        .select('first_name', 'last_name')
        .where({ user_id: additionalAgentId })
        .first();

      const additionalAgentName = additionalAgent
        ? `${additionalAgent.first_name} ${additionalAgent.last_name}`
        : 'An agent';

      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: primaryAgentId,
        template_name: 'task-additional-agent-added',
        type: 'info',
        category: 'projects',
        link: internalUrl,
        metadata: { taskId, projectId },
        data: {
          taskName: taskData.task_name,
          projectName: taskData.project_name,
          additionalAgentName: additionalAgentName
        }
      });

      logger.info('[InternalNotificationSubscriber] Notified primary agent about additional agent on task', {
        taskId,
        primaryAgentId,
        tenantId
      });
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling task additional agent assigned:', error);
  }
}

/**
 * Handle ticket updated events
 */
async function handleTicketUpdated(event: TicketUpdatedEvent, opts?: InternalNotificationHandlerOptions): Promise<void> {
  const { payload } = event;
  const { tenantId, ticketId, changes } = payload;
  if (payload.contactGroupOnly) return;
  const suppression = resolveTicketNotificationSuppression(payload);

  try {
    const db = opts?.db ?? await getConnection(tenantId);

    // Get ticket details including contact
    const ticket = await tenantScopedTable(db, 'tickets', tenantId)
      .select('ticket_id', 'ticket_number', 'title', 'assigned_to', 'contact_name_id', 'tenant')
      .where('ticket_id', ticketId)
      .first();

    if (!ticket) {
      return;
    }

    // userId is absent when nobody acted (system/contact actor) or a co-managed
    // collaborator acted; the actor's snapshot then names them, never a local lookup.
    const actor = readTicketNotificationActor(payload, tenantId, payload.userId);
    const userId = actor.userId;
    const performedByName = await resolveTicketNotificationActorName(tenantId, actor, async () => {
      // userId is absent when nobody acted; an undefined .where() value throws.
      const performedByUser = userId
        ? await tenantScopedTable(db, 'users', tenantId)
            .select('user_id', 'first_name', 'last_name')
            .where('user_id', userId)
            .first()
        : null;
      return userDisplayName(performedByUser, userId ? 'Someone' : 'System');
    });

    // Build metadata with change details
    const metadata: Record<string, any> = {
      ticketId: ticket.ticket_number || 'New Ticket',
      ticketTitle: ticket.title,
      performedByName,
      ...(userId ? { performedById: userId } : {}),
      ...(actor.actorReference ? { performedByActorReference: actor.actorReference } : {})
    };

    // Process changes to get human-readable names
    if (changes && typeof changes === 'object') {
      const changeDetails: Record<string, any> = {};

      // Handle status change
      if (changes.status_id && typeof changes.status_id === 'object') {
        const oldStatus = await tenantScopedTable(db, 'statuses', tenantId)
          .select('name')
          .where('status_id', changes.status_id.old)
          .first();
        const newStatus = await tenantScopedTable(db, 'statuses', tenantId)
          .select('name')
          .where('status_id', changes.status_id.new)
          .first();

        if (oldStatus || newStatus) {
          changeDetails.status = {
            old: oldStatus?.name || 'Unknown',
            new: newStatus?.name || 'Unknown'
          };
          metadata.oldStatus = oldStatus?.name || 'Unknown';
          metadata.newStatus = newStatus?.name || 'Unknown';
        }
      }

      // Handle priority change
      if (changes.priority_id && typeof changes.priority_id === 'object') {
        const oldPriority = await tenantScopedTable(db, 'priorities', tenantId)
          .select('priority_name', 'color')
          .where('priority_id', changes.priority_id.old)
          .first();
        const newPriority = await tenantScopedTable(db, 'priorities', tenantId)
          .select('priority_name', 'color')
          .where('priority_id', changes.priority_id.new)
          .first();

        if (oldPriority || newPriority) {
          changeDetails.priority = {
            old: oldPriority?.priority_name || 'None',
            oldColor: oldPriority?.color,
            new: newPriority?.priority_name || 'None',
            newColor: newPriority?.color
          };
          metadata.oldPriority = oldPriority?.priority_name || 'None';
          metadata.oldPriorityColor = oldPriority?.color;
          metadata.newPriority = newPriority?.priority_name || 'None';
          metadata.newPriorityColor = newPriority?.color;
        }
      }

      // Handle assignment change
      if (changes.assigned_to && typeof changes.assigned_to === 'object') {
        const oldAssignee = changes.assigned_to.old ? await tenantScopedTable(db, 'users', tenantId)
          .select('first_name', 'last_name')
          .where('user_id', changes.assigned_to.old)
          .first() : null;
        const newAssignee = changes.assigned_to.new ? await tenantScopedTable(db, 'users', tenantId)
          .select('first_name', 'last_name')
          .where('user_id', changes.assigned_to.new)
          .first() : null;

        changeDetails.assigned_to = {
          old: oldAssignee ? `${oldAssignee.first_name} ${oldAssignee.last_name}` : 'Unassigned',
          new: newAssignee ? `${newAssignee.first_name} ${newAssignee.last_name}` : 'Unassigned'
        };
        metadata.oldAssignedTo = oldAssignee ? `${oldAssignee.first_name} ${oldAssignee.last_name}` : 'Unassigned';
        metadata.newAssignedTo = newAssignee ? `${newAssignee.first_name} ${newAssignee.last_name}` : 'Unassigned';
      }

      metadata.changes = changeDetails;
    }

    // Determine template name based on changes
    let templateName = 'ticket-updated';
    if (metadata.changes?.status) {
      templateName = 'ticket-status-changed';
    } else if (metadata.changes?.priority) {
      templateName = 'ticket-priority-changed';
    } else if (metadata.changes?.assigned_to) {
      templateName = 'ticket-reassigned';
    }

    // Resolve links for both MSP and client portal
    const { internalUrl, portalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'ticket',
      ticketId,
      ticketNumber: ticket.ticket_number
    });

    if (!shouldCreateStaffTicketNotification(suppression)) {
      logger.debug('[InternalNotificationSubscriber] Skipped ticket updated staff notifications due to suppression', {
        ticketId,
        tenantId,
      });
    } else {
      // Notify all assigned agents, except the person who made the change
      const allAssignees = await getAllTicketAssignees(db, tenantId, ticketId);
      const recipientIds = await filterTicketParticipants(db, tenantId, ticketId, allAssignees.filter((id) => id !== userId));

      for (const assigneeId of recipientIds) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: assigneeId,
          template_name: templateName,
          ticketAudience: { ticketId, audience: 'requester' },
          type: 'info',
          category: 'tickets',
          link: internalUrl,
          data: metadata
        });

        logger.info('[InternalNotificationSubscriber] Created notification for ticket updated (MSP user)', {
          ticketId,
          userId: assigneeId,
          tenantId,
          changes: metadata.changes
        });
      }
    }

    // Create notification for client contact if they have portal access
    if (!shouldCreateContactPortalTicketNotification(suppression)) {
      logger.debug('[InternalNotificationSubscriber] Skipped ticket updated client portal notification due to suppression', {
        ticketId,
        tenantId,
      });
    } else if (ticket.contact_name_id && portalUrl) {
      const contactUser = await tenantScopedTable(db, 'users', tenantId)
        .select('user_id', 'user_type')
        .where({
          contact_id: ticket.contact_name_id,
          user_type: 'client'
        })
        .first();

      if (contactUser) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: contactUser.user_id,
          template_name: 'ticket-updated-client',
          ticketAudience: { ticketId, audience: 'requester' },
          type: 'info',
          category: 'tickets',
          link: await resolveTicketNoticeUrl(db, tenantId, ticketId, portalUrl, [{ userId: contactUser.user_id }]),
          data: metadata
        });

        logger.info('[InternalNotificationSubscriber] Created notification for ticket updated (client portal)', {
          ticketId,
          userId: contactUser.user_id,
          tenantId
        });
      }
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling ticket updated', {
      error,
      ticketId,
      tenantId
    });
    if (opts?.propagateErrors) throw error;
  }
}

/**
 * Handle ticket closed events
 */
async function handleTicketClosed(event: TicketClosedEvent, opts?: InternalNotificationHandlerOptions): Promise<void> {
  const { payload } = event;
  const { tenantId, ticketId } = payload;
  const suppression = resolveTicketNotificationSuppression(payload);

  try {
    const db = opts?.db ?? await getConnection(tenantId);

    // Get ticket details including contact
    const ticket = await tenantScopedTable(db, 'tickets', tenantId)
      .select('ticket_id', 'ticket_number', 'title', 'assigned_to', 'contact_name_id', 'tenant')
      .where('ticket_id', ticketId)
      .first();

    if (!ticket) {
      return;
    }

    const actor = readTicketNotificationActor(payload, tenantId, payload.userId);
    const userId = actor.userId;
    const performedByName = await resolveTicketNotificationActorName(tenantId, actor, async () => {
      const performedByUser = userId ? await tenantScopedTable(db, 'users', tenantId)
        .select('first_name', 'last_name')
        .where('user_id', userId)
        .first() : null;
      return userDisplayName(performedByUser, 'Someone');
    });

    // Resolve links for both MSP and client portal
    const { internalUrl, portalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'ticket',
      ticketId,
      ticketNumber: ticket.ticket_number
    });

    if (!shouldCreateStaffTicketNotification(suppression)) {
      logger.debug('[InternalNotificationSubscriber] Skipped ticket closed staff notifications due to suppression', {
        ticketId,
        tenantId,
      });
    } else {
      // Notify all assigned agents
      const allAssignees = await getAllTicketAssignees(db, tenantId, ticketId);
      const recipientIds = await filterTicketParticipants(db, tenantId, ticketId, allAssignees.filter((id) => id !== userId));

      for (const assigneeId of recipientIds) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: assigneeId,
          template_name: 'ticket-closed',
          ticketAudience: { ticketId, audience: 'requester' },
          type: 'success',
          category: 'tickets',
          link: internalUrl,
          data: {
            ticketId: ticket.ticket_number || 'New Ticket',
            ticketTitle: ticket.title,
            closedByName: performedByName,
            ...(actor.actorReference ? { closedByActorReference: actor.actorReference } : {})
          }
        });

        logger.info('[InternalNotificationSubscriber] Created notification for ticket closed (MSP user)', {
          ticketId,
          userId: assigneeId,
          tenantId
        });
      }
    }

    // Create notification for client contact if they have portal access
    if (!shouldCreateContactPortalTicketNotification(suppression)) {
      logger.debug('[InternalNotificationSubscriber] Skipped ticket closed client portal notification due to suppression', {
        ticketId,
        tenantId,
      });
    } else if (ticket.contact_name_id && portalUrl) {
      const contactUser = await tenantScopedTable(db, 'users', tenantId)
        .select('user_id', 'user_type')
        .where({
          contact_id: ticket.contact_name_id,
          user_type: 'client'
        })
        .first();

      if (contactUser) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: contactUser.user_id,
          template_name: 'ticket-closed-client',
          ticketAudience: { ticketId, audience: 'requester' },
          type: 'success',
          category: 'tickets',
          link: await resolveTicketNoticeUrl(db, tenantId, ticketId, portalUrl, [{ userId: contactUser.user_id }]),
          data: {
            ticketId: ticket.ticket_number || 'New Ticket',
            ticketTitle: ticket.title
          }
        });

        logger.info('[InternalNotificationSubscriber] Created notification for ticket closed (client portal)', {
          ticketId,
          userId: contactUser.user_id,
          tenantId
        });
      }
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling ticket closed', {
      error,
      ticketId,
      tenantId
    });
    if (opts?.propagateErrors) throw error;
  }
}

/**
 * Truncate text to a maximum length, breaking at word boundaries
 */
function truncateText(text: string, maxLength: number = 100): string {
  if (!text || text.length <= maxLength) {
    return text;
  }

  // Truncate to maxLength
  let truncated = text.substring(0, maxLength);

  // Find the last space to avoid breaking mid-word
  const lastSpace = truncated.lastIndexOf(' ');
  if (lastSpace > maxLength * 0.8) { // Only break at word if we're not losing too much
    truncated = truncated.substring(0, lastSpace);
  }

  return truncated.trim() + '...';
}

/**
 * Strip HTML tags and decode HTML entities from text
 */
function stripHtml(html: string): string {
  if (!html) return '';

  // Remove HTML tags
  let text = html.replace(/<[^>]*>/g, '');

  // Decode common HTML entities
  text = text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");

  // Replace multiple spaces/newlines with single space
  text = text.replace(/\s+/g, ' ').trim();

  return text;
}

/**
 * Parse comment text for @mentions (legacy fallback)
 * Supports both @username and @[Display Name] formats
 */
function extractMentions(text: string): string[] {
  if (!text) return [];

  const mentions: string[] = [];

  // Pattern 1: @username (alphanumeric and underscores, must start with letter)
  const usernamePattern = /@([a-zA-Z][a-zA-Z0-9_]*)/g;
  let match;
  while ((match = usernamePattern.exec(text)) !== null) {
    mentions.push(match[1]);
  }

  // Pattern 2: @[Display Name] (any characters between brackets)
  const displayNamePattern = /@\[([^\]]+)\]/g;
  while ((match = displayNamePattern.exec(text)) !== null) {
    mentions.push(match[1]);
  }

  // Remove duplicates and return
  return Array.from(new Set(mentions));
}

/**
 * Look up users by username or display name
 */
async function findMentionedUsers(db: Knex, tenantId: string, mentions: string[]): Promise<Array<{user_id: string, username: string, display_name: string}>> {
  if (mentions.length === 0) return [];

  // Query users by username or display name
  const users = await tenantScopedTable(db, 'users', tenantId)
    .select('user_id', 'username', db.raw("CONCAT(first_name, ' ', last_name) as display_name"))
    .andWhere(function() {
      this.whereIn('username', mentions)
        .orWhereRaw("CONCAT(first_name, ' ', last_name) IN (?)", [mentions]);
    });

  return users;
}

/**
 * Handle task comment added events
 */
async function handleTaskCommentAdded(event: TaskCommentAddedEvent): Promise<void> {
  const { payload } = event;
  const { tenantId, taskId, projectId, userId, taskCommentId, taskName, commentContent } = payload;

  console.log('[InternalNotificationSubscriber] handleTaskCommentAdded START', {
    taskId,
    userId,
    taskCommentId,
    hasContent: !!commentContent
  });

  try {
    const db = await getConnection(tenantId);
    const scopedDb = tenantDb(db, tenantId);

    // Get task details
    const taskQuery = tenantScopedTable(db, 'project_tasks as pt', tenantId)
      .select(
        'pt.task_id',
        'pt.task_name',
        'pt.assigned_to',
        'pt.phase_id',
        'p.project_id',
        'p.project_name'
      );
    scopedDb.tenantJoin(taskQuery, 'project_phases as ph', 'pt.phase_id', 'ph.phase_id', { type: 'left' });
    scopedDb.tenantJoin(taskQuery, 'projects as p', 'ph.project_id', 'p.project_id', {
      type: 'left',
      rootTenantColumn: 'ph.tenant',
    });
    const task = await taskQuery
      .where('pt.task_id', taskId)
      .first();

    if (!task) {
      console.log('[InternalNotificationSubscriber] Task not found:', taskId);
      return;
    }

    // Get author name
    const author = await tenantScopedTable(db, 'users', tenantId)
      .select('first_name', 'last_name')
      .where('user_id', userId)
      .first();

    const authorName = author ? `${author.first_name} ${author.last_name}` : 'Someone';

    // Extract comment text preview from BlockNote content
    let commentPreview = '';
    let commentText = '';
    if (commentContent) {
      try {
        commentText = convertBlockNoteToMarkdown(commentContent);
        // Remove markdown formatting for preview
        commentPreview = truncateText(commentText.replace(/[*_~`#\[\]]/g, ''), 100);
      } catch (error) {
        console.error('[InternalNotificationSubscriber] Failed to parse BlockNote content:', error);
        // Fallback to stripHtml for older content
        commentText = stripHtml(commentContent);
        commentPreview = truncateText(commentText, 100);
      }
    }

    console.log('[InternalNotificationSubscriber] About to extract mentions from task comment:', {
      contentType: typeof commentContent,
      contentLength: commentContent?.length
    });

    // Extract user IDs from BlockNote mention inline content
    const mentionedUserIds = extractMentionUserIds(commentContent);

    // Track users who have been notified to avoid duplicates with assignee notifications
    const notifiedUserIds = new Set<string>();

    // Resolve @everyone mentions and exclude the comment author
    const resolvedMentionedUserIds = mentionedUserIds.length > 0
      ? (await resolveEveryoneMention(db, tenantId, mentionedUserIds)).filter(id => id !== userId)
      : [];
    const admittedMentionedUserIds = await filterRecipientsWhoCanReadProject(
      db, tenantId, task.project_id, resolvedMentionedUserIds,
    );

    // Get user details and create notifications for mentioned users
    if (admittedMentionedUserIds.length > 0) {
      const mentionedUsers = await tenantScopedTable(db, 'users', tenantId)
        .select('user_id', 'username', db.raw("CONCAT(first_name, ' ', last_name) as display_name"))
        .whereIn('user_id', admittedMentionedUserIds);

      if (mentionedUsers.length > 0) {
        const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
          type: 'project_task',
          projectId,
          taskId,
          phaseId: task.phase_id,
          taskCommentId
        });

        await Promise.all(mentionedUsers.map(mentionedUser => {
          notifiedUserIds.add(mentionedUser.user_id);
          return createNotificationFromTemplateInternal(db, {
            tenant: tenantId,
            user_id: mentionedUser.user_id,
            template_name: 'user-mentioned',
            type: 'info',
            category: 'messages',
            link: internalUrl,
            data: {
              authorName,
              entityType: 'task comment',
              entityName: task.task_name
            },
            metadata: {
              taskId: task.task_id,
              projectId: task.project_id,
              taskName: task.task_name,
              projectName: task.project_name,
              taskCommentId: taskCommentId,
              commentText: commentText,
              commentPreview: commentPreview,
              commentAuthor: authorName,
              commentAuthorId: userId,
              contextType: 'task',
              contextId: taskId
            }
          });
        }));

        logger.info('[InternalNotificationSubscriber] Created mention notifications for task comment', {
          taskId,
          notifiedCount: mentionedUsers.length,
          tenantId
        });
      }
    }

    // Resolve link without comment anchor for general notifications
    const { internalUrl: taskUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'project_task',
      projectId,
      taskId,
      phaseId: task.phase_id
    });

    // Notify all assigned agents
    const allAssignees = await getAllTaskAssignees(db, tenantId, taskId);
    const admittedAssigneeIds = await filterRecipientsWhoCanReadProject(
      db, tenantId, task.project_id, allAssignees,
    );

    for (const assigneeId of admittedAssigneeIds) {
      if (assigneeId !== userId && !notifiedUserIds.has(assigneeId)) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: assigneeId,
          template_name: 'task-comment-added',
          type: 'info',
          category: 'projects',
          link: taskUrl,
          data: {
            authorName,
            taskName: task.task_name,
            projectName: task.project_name,
            commentPreview
          },
          metadata: {
            taskId: task.task_id,
            projectId: task.project_id,
            taskName: task.task_name,
            projectName: task.project_name,
            comment: {
              id: taskCommentId,
              text: commentPreview,
              author: authorName,
              authorId: userId
            }
          }
        });
        notifiedUserIds.add(assigneeId);

        logger.info('[InternalNotificationSubscriber] Created notification for task comment (assigned user)', {
          taskId,
          userId: assigneeId,
          tenantId
        });
      }
    }
  } catch (error) {
    console.error('[InternalNotificationSubscriber] Error handling task comment added (full error):', error);
    logger.error('[InternalNotificationSubscriber] Error handling task comment added', {
      error: error instanceof Error ? {
        message: error.message,
        stack: error.stack,
        name: error.name
      } : error,
      taskId,
      tenantId
    });
  }
}

/**
 * Handle task comment updated events
 */
async function handleTaskCommentUpdated(event: TaskCommentUpdatedEvent): Promise<void> {
  const { payload } = event;
  const { tenantId, taskId, projectId, userId, taskCommentId, taskName, oldCommentContent, newCommentContent } = payload;

  console.log('[InternalNotificationSubscriber] handleTaskCommentUpdated START', {
    taskId,
    userId,
    taskCommentId,
    hasOldContent: !!oldCommentContent,
    hasNewContent: !!newCommentContent
  });

  try {
    const db = await getConnection(tenantId);
    const scopedDb = tenantDb(db, tenantId);

    // Get task details
    const taskQuery = tenantScopedTable(db, 'project_tasks as pt', tenantId)
      .select(
        'pt.task_id',
        'pt.task_name',
        'pt.assigned_to',
        'pt.phase_id',
        'p.project_id',
        'p.project_name'
      );
    scopedDb.tenantJoin(taskQuery, 'project_phases as ph', 'pt.phase_id', 'ph.phase_id', { type: 'left' });
    scopedDb.tenantJoin(taskQuery, 'projects as p', 'ph.project_id', 'p.project_id', {
      type: 'left',
      rootTenantColumn: 'ph.tenant',
    });
    const task = await taskQuery
      .where('pt.task_id', taskId)
      .first();

    if (!task) {
      console.log('[InternalNotificationSubscriber] Task not found:', taskId);
      return;
    }

    // Get author name
    const author = await tenantScopedTable(db, 'users', tenantId)
      .select('first_name', 'last_name')
      .where('user_id', userId)
      .first();

    const authorName = author ? `${author.first_name} ${author.last_name}` : 'Someone';

    // Extract comment text preview from BlockNote content
    let commentPreview = '';
    let commentText = '';
    if (newCommentContent) {
      try {
        commentText = convertBlockNoteToMarkdown(newCommentContent);
        // Remove markdown formatting for preview
        commentPreview = truncateText(commentText.replace(/[*_~`#\[\]]/g, ''), 100);
      } catch (error) {
        console.error('[InternalNotificationSubscriber] Failed to parse BlockNote content:', error);
        // Fallback to stripHtml for older content
        commentText = stripHtml(newCommentContent);
        commentPreview = truncateText(commentText, 100);
      }
    }

    // Extract user IDs from old and new content
    const oldMentionedUserIds = extractMentionUserIds(oldCommentContent);
    const newMentionedUserIds = extractMentionUserIds(newCommentContent);

    console.log('[InternalNotificationSubscriber] Mentions comparison:', {
      oldMentions: oldMentionedUserIds,
      newMentions: newMentionedUserIds
    });

    // Find only NEW mentions (not in old content)
    const newlyMentionedUserIds = newMentionedUserIds.filter(
      id => !oldMentionedUserIds.includes(id)
    );

    if (newlyMentionedUserIds.length > 0) {
      const resolvedNewlyMentionedUserIds = (await resolveEveryoneMention(db, tenantId, newlyMentionedUserIds))
        .filter(id => id !== userId);
      const admittedNewlyMentionedUserIds = await filterRecipientsWhoCanReadProject(
        db, tenantId, task.project_id, resolvedNewlyMentionedUserIds,
      );

      if (admittedNewlyMentionedUserIds.length > 0) {
        const newlyMentionedUsers = await tenantScopedTable(db, 'users', tenantId)
          .select('user_id', 'username', db.raw("CONCAT(first_name, ' ', last_name) as display_name"))
          .whereIn('user_id', admittedNewlyMentionedUserIds);

        if (newlyMentionedUsers.length > 0) {
          const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
            type: 'project_task',
            projectId,
            taskId,
            phaseId: task.phase_id,
            taskCommentId
          });

          const mentionRecipients = lazyMentionRecipients(db, tenantId, individualMentionIds(newlyMentionedUserIds));
          await Promise.all(newlyMentionedUsers.map(mentionedUser =>
            notifyMention(createNotificationFromTemplateInternal(db, {
              tenant: tenantId,
              user_id: mentionedUser.user_id,
              template_name: 'user-mentioned',
              type: 'info',
              category: 'messages',
              link: internalUrl,
              data: {
                authorName,
                entityType: 'task comment',
                entityName: task.task_name
              },
              metadata: {
                taskId: task.task_id,
                projectId: task.project_id,
                taskName: task.task_name,
                projectName: task.project_name,
                taskCommentId: taskCommentId,
                commentText: commentText,
                commentPreview: commentPreview,
                commentAuthor: authorName,
                commentAuthorId: userId,
                contextType: 'task',
                contextId: taskId
              }
            }), async () => deliverUserMentionEmail(db, tenantId, mentionedUser.user_id, {
              authorName,
              entityType: 'task comment',
              entityName: task.task_name,
              contextName: task.project_name,
              commentContent: newCommentContent,
              url: internalUrl,
              mailClass: 'project',
              entityId: task.task_id,
            }, await mentionRecipients()), { tenantId, userId: mentionedUser.user_id, entityType: 'task_comment', entityId: taskId })
          ));

          logger.info('[InternalNotificationSubscriber] Created mention notifications for updated task comment', {
            taskId,
            notifiedCount: newlyMentionedUsers.length,
            tenantId
          });
        }
      }
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling task comment updated', {
      error,
      taskId,
      tenantId
    });
  }
}

/**
 * Handle ticket comment added events
 */
async function handleTicketCommentAdded(event: TicketCommentAddedEvent, opts?: InternalNotificationHandlerOptions): Promise<void> {
  const { payload } = event;
  const { tenantId, ticketId, comment } = payload;
  const actor = readTicketNotificationActor(payload, tenantId, payload.userId);
  const userId = actor.userId;
  const suppression = resolveTicketNotificationSuppression(payload);

  console.log('[InternalNotificationSubscriber] handleTicketCommentAdded START', {
    ticketId,
    userId,
    hasComment: !!comment,
    commentContent: comment?.content ? 'present' : 'missing'
  });

  try {
    const db = opts?.db ?? await getConnection(tenantId);
    // The notification previews the comment, so the comment's stored audience is the notification's.
    // Read from the rows, and only if a seat technician is among the recipients.
    const commentAudience = lazyAudience(() => readTicketCommentAudience(db, tenantId, comment?.id));

    // Get ticket details including contact. assigned_team_id, board_id, is_closed and client_id
    // are read for the unassigned customer-reply fallback and board notification rule steps below.
    const ticket = await tenantScopedTable(db, 'tickets', tenantId)
      .select(
        'ticket_id',
        'ticket_number',
        'title',
        'assigned_to',
        'assigned_team_id',
        'contact_name_id',
        'tenant',
        'board_id',
        'is_closed',
        'client_id',
        'priority_id',
        'category_id',
        'ticket_origin',
        'source',
        'email_metadata'
      )
      .where('ticket_id', ticketId)
      .first();

    if (!ticket) {
      console.log('[InternalNotificationSubscriber] Ticket not found:', ticketId);
      return;
    }

    let authorUserType: string | null | undefined;
    // No user row means a system/contact actor (inbound email); the payload
    // already carries the real sender identity, so prefer it over 'Someone'.
    const authorName = await resolveTicketNotificationActorName(tenantId, actor, async () => {
      // userId is absent for inbound-email/system comments.
      const author = userId
        ? await tenantScopedTable(db, 'users', tenantId)
            .select('first_name', 'last_name', 'user_type')
            .where('user_id', userId)
            .first()
        : null;
      authorUserType = author?.user_type;
      return userDisplayName(author, usableDisplayName(comment?.author) || (userId ? 'Someone' : 'System'));
    });

    // The comment row is the single source of author classification (the same
    // `author_type` the email handler reads): 'client' is a portal user or an
    // inbound email from a contact. Resolved lazily so paths that never emit
    // ticket-comment-added or evaluate unassigned fallback do not touch comments.
    let resolvedAuthorType: 'client' | 'internal' | undefined;
    const resolveCommentAuthorType = async (): Promise<'client' | 'internal'> => {
      if (resolvedAuthorType) return resolvedAuthorType;
      const commentAuthorRow = comment?.id
        ? await tenantScopedTable(db, 'comments', tenantId)
            .select('author_type')
            .where({ comment_id: comment.id })
            .whereRaw('?', [mainStreamCommentSql(db, 'comments')])
            .first()
        : null;
      resolvedAuthorType = commentAuthorRow?.author_type
        ? (commentAuthorRow.author_type === 'client' ? 'client' : 'internal')
        : (isClientUserType(authorUserType) ? 'client' : 'internal');
      return resolvedAuthorType;
    };

    // Extract comment text preview from BlockNote content
    let commentPreview = '';
    let commentText = '';
    if (comment?.content) {
      // Parse BlockNote JSON to plain text
      try {
        commentText = convertBlockNoteToMarkdown(comment.content);
        // Remove markdown formatting for preview
        commentPreview = truncateText(commentText.replace(/[*_~`#\[\]]/g, ''), 100);
      } catch (error) {
        console.error('[InternalNotificationSubscriber] Failed to parse BlockNote content:', error);
        // Fallback to stripHtml for older content
        commentText = stripHtml(comment.content);
        commentPreview = truncateText(commentText, 100);
      }
    }

    // Extract user IDs from BlockNote mention inline content
    const mentionedUserIds = extractMentionUserIds(comment?.content);

    // Track users who have been notified to avoid duplicates
    const notifiedUserIds = new Set<string>();

    // Resolve @everyone and create mention notifications
    if (mentionedUserIds.length > 0) {
      const resolvedMentionedUserIds = (await resolveEveryoneMention(db, tenantId, mentionedUserIds))
        .filter(id => id !== userId);

      if (resolvedMentionedUserIds.length > 0) {
        const mentionedUsers = await tenantScopedTable(db, 'users', tenantId)
          .select(
            'user_id',
            'username',
            'user_type',
            db.raw("CONCAT(first_name, ' ', last_name) as display_name"),
          )
          .whereIn('user_id', resolvedMentionedUserIds);
        // Non-interactive (service) users have no UI inbox, so a mention never notifies them.
        const eligibleMentionedUsers = mentionedUsers
          .filter((mentionedUser) => isInteractiveUserType(mentionedUser.user_type) || !mentionedUser.user_type)
          // An internal note must never reach (or be previewed to) a client/portal user.
          .filter((mentionedUser) => !comment?.isInternal || mentionedUser.user_type === 'internal')
          .filter((mentionedUser) =>
          shouldCreateTicketCommentNotification(
            suppression,
            mentionedUser.user_type === 'client' ? 'contact' : 'internal',
          ));
        const mentionedUsersToNotify = await filterTicketCommentMentions(
          db, tenantId, ticketId, eligibleMentionedUsers, commentAudience);

        if (mentionedUsersToNotify.length > 0) {
          const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
            type: 'ticket',
            ticketId,
            ticketNumber: ticket.ticket_number,
            commentId: comment?.id
          });

          await Promise.all(mentionedUsersToNotify.map(mentionedUser => {
            notifiedUserIds.add(mentionedUser.user_id);
            return createNotificationFromTemplateInternal(db, {
              tenant: tenantId,
              user_id: mentionedUser.user_id,
              template_name: 'user-mentioned-in-comment',
              ticketAudience: { ticketId, audience: commentAudience },
              type: 'info',
              category: 'messages',
              link: internalUrl,
              data: {
                commentAuthor: authorName,
                ticketNumber: ticket.ticket_number || 'New Ticket',
                commentPreview
              },
              metadata: {
                ticketId: ticket.ticket_id,
                ticketNumber: ticket.ticket_number || 'New Ticket',
                ticketTitle: ticket.title,
                commentId: comment?.id || '',
                commentText: commentText,
                commentPreview: commentPreview,
                commentAuthor: authorName,
                ...(userId ? { commentAuthorId: userId } : {}),
                ...(actor.actorReference ? { commentActorReference: actor.actorReference } : {}),
                contextType: 'ticket',
                contextId: ticketId
              }
            });
          }));

          logger.info('[InternalNotificationSubscriber] Created mention notifications for ticket comment', {
            ticketId,
            notifiedCount: mentionedUsersToNotify.length,
            tenantId
          });
        }
      }
    }

    // Resolve link without comment anchor for general notifications
    const { internalUrl: ticketUrl, portalUrl: ticketPortalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'ticket',
      ticketId,
      ticketNumber: ticket.ticket_number
    });

    // CM L5: on a shared ticket the audience-aware co-managed step replaces the native assignee/contact
    // steps below. Each in-app notification is claimed, created and marked sent in ONE transaction. The
    // served decision is made once; an unserved tenant gets null at zero SQL and runs the native steps.
    const coManagedStep = await resolveCoManagedCommentStep(tenantId, ticketId, comment?.id);
    if (coManagedStep) {
      // Sponsor recipients belong to another tenant and keep the co-managed plan's own authority.
      const assigneeIds = await filterTicketParticipants(
        db, tenantId, ticketId, await getAllTicketAssignees(db, tenantId, ticketId));
      const customerUsers = assigneeIds.map((id) => ({ kind: 'customer_user' as const, principalId: id }));
      let requester: { kind: 'requester_contact'; principalId: string } | null = null;
      let requesterUserId: string | null = null;
      if (ticket.contact_name_id) {
        const contactUser = await tenantScopedTable(db, 'users', tenantId)
          .select('user_id').where({ contact_id: ticket.contact_name_id, user_type: 'client' }).first();
        if (contactUser) { requester = { kind: 'requester_contact', principalId: contactUser.user_id }; requesterUserId = contactUser.user_id; }
      }
      for (const recipient of audienceRecipients(coManagedStep, { customerUsers, requester })) {
        const isSponsor = recipient.kind === 'msp_user' || recipient.kind === 'team';
        const sponsorProjection = isSponsor ? projectCoManagedNotificationSnapshot(recipient.redactedFields ?? [], { commentPreview, authorName, ticketNumber: ticket.ticket_number }) : null;
        const projectedTicketNumber = sponsorProjection
          ? (sponsorProjection.ticketNumber ?? 'Shared ticket')
          : (ticket.ticket_number || 'New Ticket');
        const projectedAuthorName = sponsorProjection?.authorName ?? (isSponsor ? 'A team member' : authorName);
        // Sponsor users have their inbox in the MSP tenant, so their row (and its ledger claim) live there.
        const targetTenant = isSponsor ? coManagedStep.plan.sponsorTenant : tenantId;
        if (recipient.principalId === userId || (!isSponsor && notifiedUserIds.has(recipient.principalId))) continue;
        const isRequester = recipient.principalId === requesterUserId;
        if (!shouldCreateTicketCommentNotification(suppression, isRequester ? 'contact' : 'internal')) continue;
        const link = isSponsor ? '/msp/co-managed' : isRequester
          ? ticketPortalUrl && await resolveTicketNoticeUrl(db, tenantId, ticketId, ticketPortalUrl, [{ userId: recipient.principalId }])
          : ticketUrl;
        if (!link) continue;
        const coManagedAuthorType = !isRequester ? await resolveCommentAuthorType() : undefined;
        await createNotificationFromTemplateInternal(isSponsor ? await getConnection(targetTenant) : db, {
          tenant: targetTenant,
          user_id: recipient.principalId,
          template_name: isRequester ? 'ticket-comment-added-client' : 'ticket-comment-added',
          ticketAudience: { ticketId, audience: commentAudience },
          type: 'info',
          category: 'tickets',
          link,
          data: { authorName: projectedAuthorName, ticketId: projectedTicketNumber, commentPreview: sponsorProjection?.conversationSuppressed ? '' : commentPreview },
          metadata: {
            ticketId: ticket.ticket_id,
            ticketNumber: projectedTicketNumber,
            ...(coManagedAuthorType ? { authorType: coManagedAuthorType } : {}),
            comment: { id: comment?.id, text: sponsorProjection?.conversationSuppressed ? '' : commentPreview, author: projectedAuthorName,
              ...(userId && sponsorProjection?.authorName !== null ? { authorId: userId } : {}), isInternal: false },
          },
        }, { delivery: { ledger: CO_MANAGED_LEDGER, key: { delivery_kind: 'ticket_comment_in_app', source_id: comment!.id!, recipient: recipient.principalId }, extra: { recipient_kind: recipient.kind } } });
        if (!isSponsor) notifiedUserIds.add(recipient.principalId);
      }
      return;
    }

    // Co-managed seat: a shared IT note tells the other organization's participants on the ticket
    // (MSP staff and the client's technicians share this tenant). Internal comments only, so a
    // public comment costs nothing here; for a tenant the seat gate does not serve, a client with
    // no seat arrangement, or a private note, this resolves no one.
    if (comment?.id && comment.isInternal && shouldCreateTicketCommentNotification(suppression, 'internal')) {
      const told = await deliverCoManagedSeatSharedNoteNotifications(db, {
        tenantId, ticketId, commentId: comment.id, authorUserId: userId, ticketNumber: ticket.ticket_number,
        authorName, commentPreview, link: ticketUrl, alreadyNotified: notifiedUserIds,
      });
      told.forEach((id) => notifiedUserIds.add(id));
    }

    // Notify all assigned agents (if not internal comment)
    if (
      !comment?.isInternal &&
      shouldCreateTicketCommentNotification(suppression, 'internal')
    ) {
      const allAssignees = await getAllTicketAssignees(db, tenantId, ticketId);
      const recipientIds = await filterTicketParticipants(
        db, tenantId, ticketId, allAssignees.filter((id) => id !== userId && !notifiedUserIds.has(id)));

      for (const assigneeId of recipientIds) {
        const authorType = await resolveCommentAuthorType();
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: assigneeId,
          template_name: 'ticket-comment-added',
          ticketAudience: { ticketId, audience: commentAudience },
          type: 'info',
          category: 'tickets',
          link: ticketUrl,
          data: {
            authorName,
            ticketId: ticket.ticket_number || 'New Ticket',
            commentPreview
          },
          metadata: {
            ticketId: ticket.ticket_id,
            ticketNumber: ticket.ticket_number || 'New Ticket',
            authorType,
            comment: {
              id: comment?.id,
              text: commentPreview,
              author: authorName,
              ...(userId ? { authorId: userId } : {}),
              ...(actor.actorReference ? { actorReference: actor.actorReference } : {}),
              isInternal: false
            }
          }
        });
        notifiedUserIds.add(assigneeId);

        logger.info('[InternalNotificationSubscriber] Created notification for ticket comment (MSP user)', {
          ticketId,
          userId: assigneeId,
          tenantId
        });
      }
    }

    // Create notification for client contact if they have portal access (and are not the comment author)
    // Skip if comment is internal - internal comments are not visible to client portal users
    if (
      ticket.contact_name_id &&
      !comment?.isInternal &&
      ticketPortalUrl &&
      shouldCreateTicketCommentNotification(suppression, 'contact')
    ) {
      const contactUser = await tenantScopedTable(db, 'users', tenantId)
        .select('user_id', 'user_type')
        .where({
          contact_id: ticket.contact_name_id,
          user_type: 'client'
        })
        .first();

      if (contactUser && contactUser.user_id !== userId && !notifiedUserIds.has(contactUser.user_id)) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: contactUser.user_id,
          template_name: 'ticket-comment-added-client',
          ticketAudience: { ticketId, audience: commentAudience },
          type: 'info',
          category: 'tickets',
          link: await resolveTicketNoticeUrl(db, tenantId, ticketId, ticketPortalUrl, [{ userId: contactUser.user_id }]),
          data: {
            authorName,
            ticketId: ticket.ticket_number || 'New Ticket',
            commentPreview
          },
          metadata: {
            ticketId: ticket.ticket_id,
            ticketNumber: ticket.ticket_number || 'New Ticket',
            comment: {
              id: comment?.id,
              text: commentPreview,
              author: authorName,
              ...(userId ? { authorId: userId } : {}),
              isInternal: false
            }
          }
        });

        logger.info('[InternalNotificationSubscriber] Created notification for ticket comment (client portal)', {
          ticketId,
          userId: contactUser.user_id,
          tenantId
        });
      }
    }

    // Customer reply on an unassigned open ticket: fall back to active internal members of the
    // ticket's assigned team (or, when unset, the board's default assigned team) who can read the
    // ticket. Runs before board notification rules and records notifiedUserIds to prevent duplicates.
    const mayBeCustomerReply = Boolean(
      !comment?.isInternal &&
      shouldCreateTicketCommentNotification(suppression, 'internal') &&
      (ticket.board_id || (!ticket.assigned_to && !ticket.is_closed && ticket.assigned_team_id))
    );
    const isCustomerReply = mayBeCustomerReply
      ? (await resolveCommentAuthorType()) === 'client'
      : false;
    const isUnassignedOpenClientReply = Boolean(
      isCustomerReply &&
      !ticket.assigned_to &&
      !ticket.is_closed &&
      (ticket.assigned_team_id || ticket.board_id)
    );

    if (isUnassignedOpenClientReply) {
      let fallbackTeamId: string | null = ticket.assigned_team_id || null;
      if (!fallbackTeamId && ticket.board_id) {
        const board = await tenantScopedTable(db, 'boards', tenantId)
          .select('default_assigned_team_id')
          .where({ board_id: ticket.board_id })
          .first();
        fallbackTeamId = board?.default_assigned_team_id || null;
      }

      if (fallbackTeamId) {
        const scopedDb = tenantDb(db, tenantId);
        const teamMembersQuery = tenantScopedTable(db, 'team_members', tenantId);
        scopedDb.tenantJoin(teamMembersQuery, 'users', 'team_members.user_id', 'users.user_id');
        const teamMembers = await teamMembersQuery
          .select(
            'team_members.user_id as user_id',
            'users.email as email',
            'users.first_name as first_name',
            'users.last_name as last_name'
          )
          .where({
            'team_members.team_id': fallbackTeamId,
            'users.is_inactive': false,
            'users.user_type': 'internal',
          });

        const seenCandidateIds = new Set<string>();
        const candidates: ResolvedRecipient[] = [];
        for (const member of teamMembers as Array<{
          user_id?: string | null;
          email?: string | null;
          first_name?: string | null;
          last_name?: string | null;
        }>) {
          if (!member.user_id) continue;
          if (member.user_id === userId || notifiedUserIds.has(member.user_id)) continue;
          if (seenCandidateIds.has(member.user_id)) continue;
          seenCandidateIds.add(member.user_id);
          candidates.push({
            userId: member.user_id,
            email: member.email || '',
            displayName: userDisplayName(member, member.email || ''),
          });
        }

        const visibleFallbackRecipients = candidates.length > 0
          ? await filterRecipientsWhoCanReadTicket(db, tenantId, ticketId, candidates)
          : [];

        for (const recipient of visibleFallbackRecipients) {
          await createNotificationFromTemplateInternal(db, {
            tenant: tenantId,
            user_id: recipient.userId,
            template_name: 'ticket-comment-added',
            ticketAudience: { ticketId, audience: commentAudience },
            type: 'info',
            category: 'tickets',
            link: ticketUrl,
            data: {
              authorName,
              ticketId: ticket.ticket_number || 'New Ticket',
              commentPreview
            },
            metadata: {
              ticketId: ticket.ticket_id,
              ticketNumber: ticket.ticket_number || 'New Ticket',
              authorType: 'client',
              comment: {
                id: comment?.id,
                text: commentPreview,
                author: authorName,
                ...(userId ? { authorId: userId } : {}),
                ...(actor.actorReference ? { actorReference: actor.actorReference } : {}),
                isInternal: false
              }
            }
          });
          notifiedUserIds.add(recipient.userId);
        }

        if (visibleFallbackRecipients.length > 0) {
          logger.info('[InternalNotificationSubscriber] Created unassigned team fallback notifications for customer ticket reply', {
            ticketId,
            teamId: fallbackTeamId,
            recipientCount: visibleFallbackRecipients.length,
            tenantId
          });
        }
      }
    }

    // Board notification rules on customer replies:
    // 1. Legacy `client_reply_unassigned` fires on unassigned open tickets.
    // 2. `customer_reply` fires on both assigned and unassigned tickets (rules can opt into
    //    `only_when_unassigned` via ticketContext filters).
    // Recipients are deduped across assignees, mentions, S4 team fallback, legacy rules, and
    // `customer_reply` rules; chat channels are merged and deduped once per comment.
    const ticketContext = buildBoardNotificationTicketContext(ticket);
    const matchedReplyChatChannels: ChatChannelDestination[] = [];
    let boardAndClientNamesPromise: Promise<{ boardName: string; clientName: string }> | null = null;
    const getBoardAndClientNames = () => {
      if (!boardAndClientNamesPromise) {
        boardAndClientNamesPromise = Promise.all([
          tenantScopedTable(db, 'boards', tenantId).select('board_name').where({ board_id: ticket.board_id }).first(),
          ticket.client_id
            ? tenantScopedTable(db, 'clients', tenantId).select('client_name').where({ client_id: ticket.client_id }).first()
            : null,
        ]).then(([board, client]) => ({
          boardName: board?.board_name || '',
          clientName: client?.client_name || 'Unknown',
        }));
      }
      return boardAndClientNamesPromise;
    };

    if (isUnassignedOpenClientReply && comment?.id && ticket.board_id) {
      // In-app principals only (`inAppUsers`): plain-address recipients are email-only.
      const { inAppUsers: ruleRecipients, chatChannels } = await resolveBoardNotificationAudience(
        db,
        tenantId,
        { kind: 'client_reply_unassigned', boardId: ticket.board_id },
        {
          excludeUserIds: [...notifiedUserIds, userId],
          ticketContext,
        }
      );
      matchedReplyChatChannels.push(...chatChannels);
      const visibleRecipients = ruleRecipients.length > 0
        ? await filterRecipientsWhoCanReadTicket(db, tenantId, ticketId, ruleRecipients)
        : [];
      if (visibleRecipients.length > 0) {
        const { boardName, clientName } = await getBoardAndClientNames();
        for (const recipient of visibleRecipients) {
          await createNotificationFromTemplateInternal(db, {
            tenant: tenantId,
            user_id: recipient.userId,
            template_name: 'ticket-board-client-reply-unassigned',
            ticketAudience: { ticketId, audience: commentAudience },
            type: 'info',
            category: 'tickets',
            link: ticketUrl,
            data: {
              ticketId: ticket.ticket_number || 'Ticket',
              ticketTitle: ticket.title,
              clientName,
              // The contact who replied, which is the fact the queue needs.
              contactName: authorName,
              boardName,
              commentPreview
            },
            metadata: {
              ticketId: ticket.ticket_id,
              ticketNumber: ticket.ticket_number || 'Ticket',
              authorType: 'client',
              comment: {
                id: comment?.id,
                text: commentPreview,
                author: authorName,
                ...(userId ? { authorId: userId } : {}),
                isInternal: false
              }
            }
          });
          notifiedUserIds.add(recipient.userId);
        }
        logger.info('[InternalNotificationSubscriber] Created board notification rule notifications for client reply on unassigned ticket', {
          ticketId,
          boardId: ticket.board_id,
          recipientCount: visibleRecipients.length,
          tenantId
        });
      }
    }

    if (isCustomerReply && ticket.board_id) {
      const { inAppUsers: ruleRecipients, chatChannels } = await resolveBoardNotificationAudience(
        db,
        tenantId,
        { kind: 'customer_reply', boardId: ticket.board_id },
        {
          excludeUserIds: [...notifiedUserIds, userId],
          ticketContext,
        }
      );
      matchedReplyChatChannels.push(...chatChannels);
      const visibleRecipients = ruleRecipients.length > 0
        ? await filterRecipientsWhoCanReadTicket(db, tenantId, ticketId, ruleRecipients)
        : [];
      if (visibleRecipients.length > 0) {
        const { boardName, clientName } = await getBoardAndClientNames();
        for (const recipient of visibleRecipients) {
          await createNotificationFromTemplateInternal(db, {
            tenant: tenantId,
            user_id: recipient.userId,
            template_name: 'ticket-board-customer-reply',
            ticketAudience: { ticketId, audience: commentAudience },
            type: 'info',
            category: 'tickets',
            link: ticketUrl,
            data: {
              ticketId: ticket.ticket_number || 'Ticket',
              ticketTitle: ticket.title,
              clientName,
              contactName: authorName,
              boardName,
              commentPreview
            },
            metadata: {
              ticketId: ticket.ticket_id,
              ticketNumber: ticket.ticket_number || 'Ticket',
              authorType: 'client',
              comment: {
                id: comment?.id,
                text: commentPreview,
                author: authorName,
                ...(userId ? { authorId: userId } : {}),
                isInternal: false
              }
            }
          });
          notifiedUserIds.add(recipient.userId);
        }
        logger.info('[InternalNotificationSubscriber] Created board notification rule notifications for customer reply', {
          ticketId,
          boardId: ticket.board_id,
          recipientCount: visibleRecipients.length,
          tenantId
        });
      }
    }

    if (matchedReplyChatChannels.length > 0) {
      const commentKey = comment?.id || event.id || 'comment';
      const commentCreatedAt = (comment as { createdAt?: string | Date | null } | undefined)?.createdAt;
      await scheduleBoardChatChannelDeliveries(db, {
        eventKind: 'customer_reply',
        tenantId,
        ticketId,
        destinations: matchedReplyChatChannels,
        internalUrl: ticketUrl,
        comment: {
          commentId: comment?.id ?? null,
          authorDisplayName: authorName,
          authorType: 'client',
          body: commentText,
          excerpt: commentPreview || null,
          isInternal: false,
          createdAt: toIsoTimestamp(commentCreatedAt),
        },
        dedupeKeyFor: (destination) =>
          `board-chat:customer_reply:${tenantId}:${ticketId}:${commentKey}:${destination.provider}:${destination.channelId}`,
        label: `board-chat:customer_reply ticket=${ticketId} comment=${commentKey}`,
      });
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling ticket comment added', {
      error,
      ticketId,
      tenantId
    });
    if (opts?.propagateErrors) throw error;
  }
}

/**
 * Handle ticket comment updated events
 */
async function handleTicketCommentUpdated(event: TicketCommentUpdatedEvent, opts?: InternalNotificationHandlerOptions): Promise<void> {
  const { payload } = event;
  const { tenantId, ticketId, userId, oldComment, newComment } = payload;

  console.log('[InternalNotificationSubscriber] handleTicketCommentUpdated START', {
    ticketId,
    userId,
    hasOldComment: !!oldComment,
    hasNewComment: !!newComment
  });

  try {
    const db = opts?.db ?? await getConnection(tenantId);
    // The notification previews the comment, so the comment's stored audience is the notification's.
    // Read from the rows, and only if a seat technician is among the recipients.
    const commentAudience = lazyAudience(() => readTicketCommentAudience(db, tenantId, newComment?.id));

    // Get ticket details including contact
    const ticket = await tenantScopedTable(db, 'tickets', tenantId)
      .select('ticket_id', 'ticket_number', 'title', 'assigned_to', 'contact_name_id', 'board_id', 'tenant')
      .where('ticket_id', ticketId)
      .first();

    if (!ticket) {
      console.log('[InternalNotificationSubscriber] Ticket not found:', ticketId);
      return;
    }

    // Get author name. userId is absent when no user edited the comment.
    const author = userId
      ? await tenantScopedTable(db, 'users', tenantId)
          .select('first_name', 'last_name')
          .where('user_id', userId)
          .first()
      : null;

    const authorName = userDisplayName(author, usableDisplayName(newComment?.author) || (userId ? 'Someone' : 'System'));

    // Extract comment text preview from BlockNote content
    let commentPreview = '';
    let commentText = '';
    if (newComment?.content) {
      try {
        commentText = convertBlockNoteToMarkdown(newComment.content);
        // Remove markdown formatting for preview
        commentPreview = truncateText(commentText.replace(/[*_~`#\[\]]/g, ''), 100);
      } catch (error) {
        console.error('[InternalNotificationSubscriber] Failed to parse BlockNote content:', error);
        // Fallback to stripHtml for older content
        commentText = stripHtml(newComment.content);
        commentPreview = truncateText(commentText, 100);
      }
    }

    // Extract user IDs from old and new content
    const oldMentionedUserIds = extractMentionUserIds(oldComment?.content);
    const newMentionedUserIds = extractMentionUserIds(newComment?.content);

    console.log('[InternalNotificationSubscriber] Mentions comparison:', {
      oldMentions: oldMentionedUserIds,
      newMentions: newMentionedUserIds
    });

    // Find only NEW mentions (not in old content)
    const newlyMentionedUserIds = newMentionedUserIds.filter(
      id => !oldMentionedUserIds.includes(id)
    );

    if (newlyMentionedUserIds.length > 0) {
      const resolvedNewlyMentionedUserIds = (await resolveEveryoneMention(db, tenantId, newlyMentionedUserIds))
        .filter(id => id !== userId);

      if (resolvedNewlyMentionedUserIds.length > 0) {
        let newlyMentionedUsersQuery = tenantScopedTable(db, 'users', tenantId)
          .select('user_id', 'username', 'user_type', db.raw("CONCAT(first_name, ' ', last_name) as display_name"))
          .whereIn('user_id', resolvedNewlyMentionedUserIds);
        // An internal note must never reach (or be previewed to) a client/portal user.
        if (newComment?.isInternal) newlyMentionedUsersQuery = newlyMentionedUsersQuery.where('user_type', 'internal');
        // Non-interactive (service) users have no UI inbox, so a mention never notifies them.
        const eligibleUsers = (await newlyMentionedUsersQuery)
          .filter((mentionedUser) => isInteractiveUserType(mentionedUser.user_type) || !mentionedUser.user_type);
        const newlyMentionedUsers = await filterTicketCommentMentions(
          db, tenantId, ticketId, eligibleUsers, commentAudience);

        if (newlyMentionedUsers.length > 0) {
          const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
            type: 'ticket',
            ticketId,
            ticketNumber: ticket.ticket_number,
            commentId: newComment?.id
          });

          const mentionRecipients = lazyMentionRecipients(db, tenantId, individualMentionIds(newlyMentionedUserIds), ticketId);
          await Promise.all(newlyMentionedUsers.map(mentionedUser =>
            notifyMention(createNotificationFromTemplateInternal(db, {
              tenant: tenantId,
              user_id: mentionedUser.user_id,
              template_name: 'user-mentioned-in-comment',
              ticketAudience: { ticketId, audience: commentAudience },
              type: 'info',
              category: 'messages',
              link: internalUrl,
              data: {
                commentAuthor: authorName,
                ticketNumber: ticket.ticket_number || 'New Ticket',
                commentPreview
              },
              metadata: {
                ticketId: ticket.ticket_id,
                ticketNumber: ticket.ticket_number || 'New Ticket',
                ticketTitle: ticket.title,
                commentId: newComment?.id || '',
                commentText: commentText,
                commentPreview: commentPreview,
                commentAuthor: authorName,
                ...(userId ? { commentAuthorId: userId } : {}),
                contextType: 'ticket',
                contextId: ticketId
              }
            }), async () => deliverUserMentionEmail(db, tenantId, mentionedUser.user_id, {
              authorName,
              entityType: 'ticket',
              entityName: `#${ticket.ticket_number || 'New Ticket'}`,
              contextName: ticket.title,
              commentContent: newComment?.content,
              url: internalUrl,
              mailClass: 'ticket',
              entityId: ticket.ticket_id,
              boardId: ticket.board_id,
              ticketAudience: { ticketId, audience: commentAudience },
            }, await mentionRecipients()), { tenantId, userId: mentionedUser.user_id, entityType: 'ticket', entityId: ticketId })
          ));

          logger.info('[InternalNotificationSubscriber] Created mention notifications for updated ticket comment', {
            ticketId,
            notifiedCount: newlyMentionedUsers.length,
            tenantId
          });
        }
      }
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling ticket comment updated', {
      error,
      ticketId,
      tenantId
    });
    if (opts?.propagateErrors) throw error;
  }
}

/**
 * Handle user mentioned in document events
 */
async function handleUserMentionedInDocument(event: UserMentionedInDocumentEvent): Promise<void> {
  const { payload } = event;
  const { tenantId, documentId, documentName, userId, content, oldContent, newContent, isUpdate } = payload;

  console.log('[InternalNotificationSubscriber] handleUserMentionedInDocument START', {
    documentId,
    userId,
    hasContent: !!content,
    hasOldContent: !!oldContent,
    hasNewContent: !!newContent,
    isUpdate
  });

  try {
    const db = await getConnection(tenantId);

    // Get document details
    const document = await tenantScopedTable(db, 'documents', tenantId)
      .select('document_id', 'document_name', 'tenant')
      .where('document_id', documentId)
      .first();

    if (!document) {
      console.log('[InternalNotificationSubscriber] Document not found:', documentId);
      return;
    }

    // Get author name
    const author = await tenantScopedTable(db, 'users', tenantId)
      .select('first_name', 'last_name')
      .where('user_id', userId)
      .first();

    const authorName = author ? `${author.first_name} ${author.last_name}` : 'Someone';

    // Determine which content to use based on payload structure
    let mentionedUserIds: string[] = [];

    if (isUpdate && oldContent && newContent) {
      // Smart mention detection: compare old vs new
      const oldMentionedUserIds = extractMentionUserIds(oldContent);
      const newMentionedUserIds = extractMentionUserIds(newContent);

      // Find only NEW mentions (not in old content)
      mentionedUserIds = newMentionedUserIds.filter(
        id => !oldMentionedUserIds.includes(id)
      );
    } else {
      // New document or no old/new content provided - use all mentions from content
      mentionedUserIds = extractMentionUserIds(content || newContent);
    }

    // Early exit: skip all DB queries if no new mentions
    if (mentionedUserIds.length === 0) {
      return;
    }

    console.log('[InternalNotificationSubscriber] New mentions in document:', mentionedUserIds);

    // Resolve @everyone mentions (single query instead of per-user loop)
    const resolvedMentionedUserIds = await resolveEveryoneMention(db, tenantId, mentionedUserIds);

    // Exclude the document author
    const usersToNotify = resolvedMentionedUserIds.filter(id => id !== userId);
    if (usersToNotify.length === 0) {
      return;
    }

    // Get user details for mentioned users (single batch query)
    const mentionedUsers = await tenantScopedTable(db, 'users', tenantId)
      .select('user_id', 'username', db.raw("CONCAT(first_name, ' ', last_name) as display_name"))
      .whereIn('user_id', usersToNotify);

    if (mentionedUsers.length === 0) {
      return;
    }

    // Resolve links for MSP portal
    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'document',
      documentId
    });

    // Create notifications for all mentioned users
    const mentionRecipients = lazyMentionRecipients(db, tenantId, individualMentionIds(mentionedUserIds));
    const notificationPromises = mentionedUsers.map(mentionedUser =>
      notifyMention(createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: mentionedUser.user_id,
        template_name: 'user-mentioned-in-document',
        type: 'info',
        category: 'messages',
        link: internalUrl,
        data: {
          authorName,
          documentName: document.document_name || 'Untitled Document'
        },
        metadata: {
          documentId: document.document_id,
          documentName: document.document_name || 'Untitled Document',
          authorName: authorName,
          authorId: userId
        }
      }), async () => deliverUserMentionEmail(db, tenantId, mentionedUser.user_id, {
        authorName,
        entityType: 'document',
        entityName: document.document_name || 'Untitled Document',
        url: internalUrl,
        mailClass: 'general',
        entityId: document.document_id,
      }, await mentionRecipients()), { tenantId, userId: mentionedUser.user_id, entityType: 'document', entityId: document.document_id })
    );

    await Promise.all(notificationPromises);

    logger.info('[InternalNotificationSubscriber] Created mention notifications for document', {
      documentId,
      notifiedCount: mentionedUsers.length,
      tenantId
    });
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling user mentioned in document', {
      error,
      documentId,
      tenantId
    });
  }
}

/**
 * Handle project created events
 */
async function handleProjectCreated(event: ProjectCreatedEvent): Promise<void> {
  const { payload } = event;
  const { tenantId, projectId, userId } = payload;

  try {
    const db = await getConnection(tenantId);
    const scopedDb = tenantDb(db, tenantId);

    // Get project details including assigned_to
    const projectQuery = tenantScopedTable(db, 'projects as p', tenantId)
      .select(
        'p.project_id',
        'p.project_name',
        'p.wbs_code',
        'p.assigned_to',
        'c.client_name'
      );
    scopedDb.tenantJoin(projectQuery, 'clients as c', 'p.client_id', 'c.client_id', { type: 'left' });
    const project = await projectQuery
      .where('p.project_id', projectId)
      .first();

    if (!project) {
      logger.warn('[InternalNotificationSubscriber] Project not found', {
        projectId,
        tenantId
      });
      return;
    }

    // Resolve links for MSP portal
    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'project',
      projectId
    });

    // Notify the assigned user (if assigned and not the creator)
    if (project.assigned_to && project.assigned_to !== userId) {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: project.assigned_to,
        template_name: 'project-created',
        type: 'info',
        category: 'projects',
        link: internalUrl,
        data: {
          projectName: project.project_name,
          clientName: project.client_name || 'Unknown'
        },
        metadata: {
          projectId: project.project_id,
          projectName: project.project_name,
          wbsCode: project.wbs_code
        }
      });

      logger.info('[InternalNotificationSubscriber] Created notification for project created', {
        projectId,
        userId: project.assigned_to,
        tenantId
      });
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling project created', {
      error,
      projectId,
      tenantId
    });
  }
}

/**
 * Handle project assigned events
 */
async function handleProjectAssigned(event: ProjectAssignedEvent): Promise<void> {
  const { payload } = event;
  const { tenantId, projectId, assignedTo } = payload;

  try {
    const db = await getConnection(tenantId);

    // Get project details
    const project = await tenantScopedTable(db, 'projects', tenantId)
      .select('project_id', 'project_name', 'tenant')
      .where('project_id', projectId)
      .first();

    if (!project || !assignedTo) {
      logger.warn('[InternalNotificationSubscriber] Project not found or not assigned', {
        projectId,
        tenantId
      });
      return;
    }

    // Resolve links for MSP portal
    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'project',
      projectId
    });

    // Create notification for assigned user
    await createNotificationFromTemplateInternal(db, {
      tenant: tenantId,
      user_id: assignedTo,
      template_name: 'project-assigned',
      type: 'info',
      category: 'projects',
      link: internalUrl,
      data: {
        projectName: project.project_name
      }
    });

    logger.info('[InternalNotificationSubscriber] Created notification for project assigned', {
      projectId,
      userId: assignedTo,
      tenantId
    });
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling project assigned', {
      error,
      projectId,
      tenantId
    });
  }
}

function formatInternalProjectBillingAmount(
  amountCents: number,
  currency: string | null,
  locale: string,
): string {
  const currencyCode = currency?.trim() || 'USD';
  try {
    return formatCurrencyWithSymbol(amountCents / 100, locale, currencyCode);
  } catch {
    return `${currencyCode} ${(amountCents / 100).toFixed(2)}`;
  }
}

async function handleProjectBillingInternalNotification(
  event: ProjectMilestoneReadyEvent | ProjectBudgetThresholdReachedEvent | ProjectBudgetExceededEvent,
): Promise<void> {
  const { tenantId, projectId } = event.payload;
  const notificationLocale = await getTenantDefaultLocale(tenantId, 'internal');
  const db = await getConnection(tenantId);
  const scopedDb = tenantDb(db, tenantId);
  const projectQuery = scopedDb.table('projects as p')
    .select(
      'p.project_id',
      'p.project_name',
      'p.project_number',
      'p.assigned_to',
      'c.account_manager_id',
      'pbc.currency'
    );
  scopedDb.tenantJoin(projectQuery, 'clients as c', 'p.client_id', 'c.client_id', { type: 'left' });
  scopedDb.tenantJoin(projectQuery, 'project_billing_configs as pbc', 'p.project_id', 'pbc.project_id', { type: 'left' });
  const project = await projectQuery.where('p.project_id', projectId).first();
  if (!project) {
    logger.warn('[InternalNotificationSubscriber] Project billing event project not found', {
      eventId: event.id,
      projectId,
      tenantId,
    });
    return;
  }

  const recipients = Array.from(new Set<string>([
    project.assigned_to,
    project.account_manager_id,
  ].filter(Boolean)));
  const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
    type: 'project',
    projectId,
  });

  for (const userId of recipients) {
    if (event.eventType === 'PROJECT_MILESTONE_READY') {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: userId,
        template_name: 'project-milestone-ready',
        type: 'info',
        category: 'projects',
        link: internalUrl,
        data: {
          projectName: project.project_name,
          entryDescription: event.payload.description,
          amount: formatInternalProjectBillingAmount(event.payload.computedAmount, project.currency, notificationLocale),
        },
        metadata: {
          projectId,
          projectNumber: project.project_number,
          scheduleEntryId: event.payload.entryId,
          trigger: event.payload.trigger,
        },
      });
      continue;
    }

    if (event.eventType === 'PROJECT_BUDGET_EXCEEDED') {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: userId,
        template_name: 'project-budget-exceeded',
        type: 'warning',
        category: 'projects',
        link: internalUrl,
        data: {
          projectName: project.project_name,
          billed: formatInternalProjectBillingAmount(event.payload.billed, project.currency, notificationLocale),
          cap: formatInternalProjectBillingAmount(event.payload.cap, project.currency, notificationLocale),
          writtenDown: formatInternalProjectBillingAmount(event.payload.writtenDown, project.currency, notificationLocale),
        },
        metadata: {
          projectId,
          projectNumber: project.project_number,
        },
      });
      continue;
    }

    await createNotificationFromTemplateInternal(db, {
      tenant: tenantId,
      user_id: userId,
      template_name: 'project-budget-threshold-reached',
      type: 'warning',
      category: 'projects',
      link: internalUrl,
      data: {
        projectName: project.project_name,
        threshold: `${event.payload.threshold}%`,
        billed: formatInternalProjectBillingAmount(event.payload.billed, project.currency, notificationLocale),
        cap: formatInternalProjectBillingAmount(event.payload.cap, project.currency, notificationLocale),
      },
      metadata: {
        projectId,
        projectNumber: project.project_number,
        threshold: event.payload.threshold,
      },
    });
  }
}

/**
 * Handle task assigned events (user or team assignment)
 */
async function handleTaskAssigned(event: ProjectTaskAssignedEvent): Promise<void> {
  const { payload } = event;
  const { tenantId, projectId, taskId, assignedToId, assignedByUserId } = payload;
  const assignedToType = (payload as any).assignedToType as string | undefined;

  try {
    const db = await getConnection(tenantId);
    const scopedDb = tenantDb(db, tenantId);

    // Get task and project details
    const taskQuery = tenantScopedTable(db, 'project_tasks as pt', tenantId)
      .select(
        'pt.task_name',
        'pt.phase_id',
        'p.project_name'
      );
    scopedDb.tenantJoin(taskQuery, 'project_phases as ph', 'pt.phase_id', 'ph.phase_id', { type: 'left' });
    scopedDb.tenantJoin(taskQuery, 'projects as p', 'ph.project_id', 'p.project_id', {
      type: 'left',
      rootTenantColumn: 'ph.tenant',
    });
    const task = await taskQuery
      .where('pt.task_id', taskId)
      .first();

    if (!task || !assignedToId) {
      logger.warn('[InternalNotificationSubscriber] Task not found or not assigned', {
        taskId,
        projectId,
        tenantId
      });
      return;
    }

    // Look up who performed the assignment
    const assignedByUser = assignedByUserId ? await tenantScopedTable(db, 'users', tenantId)
      .select('first_name', 'last_name')
      .where('user_id', assignedByUserId)
      .first() : null;

    const performedByName = assignedByUser
      ? `${assignedByUser.first_name} ${assignedByUser.last_name}`
      : 'Someone';

    // Resolve links for MSP portal
    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'project_task',
      projectId,
      taskId,
      phaseId: task.phase_id
    });

    if (assignedToType === 'team') {
      // Team assignment: assignedToId is the team ID
      const team = await tenantScopedTable(db, 'teams', tenantId)
        .select('team_name', 'manager_id')
        .where('team_id', assignedToId)
        .first();

      if (!team) {
        logger.warn('[InternalNotificationSubscriber] Team not found for task assignment', {
          taskId,
          teamId: assignedToId,
          tenantId
        });
        return;
      }

      // Get all active team members
      const teamMembersQuery = tenantScopedTable(db, 'team_members', tenantId);
      scopedDb.tenantJoin(teamMembersQuery, 'users', 'team_members.user_id', 'users.user_id');
      const teamMembers = await teamMembersQuery
        .where('team_members.team_id', assignedToId)
        .andWhere('users.is_inactive', false)
        .select('team_members.user_id');

      const memberIds = teamMembers.map((m: { user_id: string }) => m.user_id);

      // Notify team manager with task-assigned (primary assignee)
      if (team.manager_id && memberIds.includes(team.manager_id)) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: team.manager_id,
          template_name: 'task-assigned',
          type: 'info',
          category: 'projects',
          link: internalUrl,
          metadata: { taskId, projectId },
          data: {
            taskName: task.task_name,
            projectName: task.project_name,
            performedByName
          }
        });
      }

      // Notify other team members with task-team-assigned
      const otherMembers = memberIds.filter((id: string) => id !== team.manager_id);
      for (const memberId of otherMembers) {
        await createNotificationFromTemplateInternal(db, {
          tenant: tenantId,
          user_id: memberId,
          template_name: 'task-team-assigned',
          type: 'info',
          category: 'projects',
          link: internalUrl,
          metadata: { taskId, projectId },
          data: {
            taskName: task.task_name,
            projectName: task.project_name,
            teamName: team.team_name,
            performedByName
          }
        });
      }

      logger.info('[InternalNotificationSubscriber] Created team notifications for task assigned', {
        taskId,
        projectId,
        teamId: assignedToId,
        managerNotified: !!team.manager_id,
        memberCount: otherMembers.length,
        tenantId
      });
    } else {
      // User assignment (existing behavior)
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: assignedToId,
        template_name: 'task-assigned',
        type: 'info',
        category: 'projects',
        link: internalUrl,
        metadata: { taskId, projectId },
        data: {
          taskName: task.task_name,
          projectName: task.project_name,
          performedByName
        }
      });

      logger.info('[InternalNotificationSubscriber] Created notification for task assigned', {
        taskId,
        projectId,
        assignedToId,
        tenantId
      });
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling task assigned', {
      error,
      taskId,
      projectId,
      tenantId
    });
  }
}

/**
 * Handle invoice generated events
 */
async function handleInvoiceGenerated(event: InvoiceGeneratedEvent): Promise<void> {
  const { payload } = event;
  const { tenantId, invoiceId, clientId, userId } = payload;

  try {
    const db = await getConnection(tenantId);
    const scopedDb = tenantDb(db, tenantId);

    // Get invoice and client details
    const invoiceQuery = tenantScopedTable(db, 'invoices as i', tenantId)
      .select(
        'i.invoice_number',
        'c.client_name'
      );
    scopedDb.tenantJoin(invoiceQuery, 'clients as c', 'i.client_id', 'c.client_id', { type: 'left' });
    const invoice = await invoiceQuery
      .where('i.invoice_id', invoiceId)
      .first();

    if (!invoice) {
      logger.warn('[InternalNotificationSubscriber] Invoice not found', {
        invoiceId,
        tenantId
      });
      return;
    }

    // Resolve links for MSP portal
    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'invoice',
      invoiceId
    });

    // Get users who should be notified about invoices (e.g., accounting team)
    // For now, notify the user who created the invoice
    if (userId) {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: userId,
        template_name: 'invoice-generated',
        type: 'success',
        category: 'invoices',
        link: internalUrl,
        data: {
          invoiceNumber: invoice.invoice_number || invoiceId,
          clientName: invoice.client_name || 'Unknown'
        }
      });

      logger.info('[InternalNotificationSubscriber] Created notification for invoice generated', {
        invoiceId,
        userId,
        tenantId
      });
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling invoice generated', {
      error,
      invoiceId,
      tenantId
    });
  }
}

/**
 * Handle message sent events
 */
async function handleMessageSent(event: MessageSentEvent): Promise<void> {
  const { payload } = event;
  const { tenantId, recipientId, senderName, messagePreview, conversationId } = payload;

  try {
    const db = await getConnection(tenantId);

    // Resolve links for MSP portal
    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'message',
      conversationId
    });

    // Create notification for the recipient
    await createNotificationFromTemplateInternal(db, {
      tenant: tenantId,
      user_id: recipientId,
      template_name: 'message-sent',
      type: 'info',
      category: 'messages',
      link: internalUrl,
      data: {
        senderName,
        messagePreview
      }
    });

    logger.info('[InternalNotificationSubscriber] Created notification for message sent', {
      recipientId,
      tenantId
    });
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling message sent', {
      error,
      recipientId,
      tenantId
    });
  }
}

/**
 * Handle appointment request created events
 */
async function handleAppointmentRequestCreated(event: AppointmentRequestCreatedEvent): Promise<void> {
  const { payload } = event;
  const {
    tenantId,
    appointmentRequestId,
    clientId,
    clientUserId,
    serviceName,
    requestedDate,
    requestedTime,
    requesterName,
    isAuthenticated
  } = payload;

  try {
    const db = await getConnection(tenantId);

    // Send notification to CLIENT who created the request (if authenticated)
    if (isAuthenticated && clientUserId) {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: clientUserId,
        template_name: 'appointment-request-created-client',
        type: 'info',
        category: 'appointments',
        link: `/client-portal/appointments/${appointmentRequestId}`,
        data: {
          serviceName,
          requestedDate,
          requestedTime,
          referenceNumber: appointmentRequestId.slice(0, 8).toUpperCase()
        }
      });

      logger.info('[InternalNotificationSubscriber] Created notification for appointment request (client)', {
        appointmentRequestId,
        clientUserId,
        tenantId
      });
    }

    // Send notification to MSP STAFF
    // Get users with 'schedule' 'update' permission
    const scopedDb = tenantDb(db, tenantId);
    const staffUsersQuery = tenantScopedTable(db, 'users as u', tenantId);
    scopedDb.tenantJoin(staffUsersQuery, 'user_roles as ur', 'u.user_id', 'ur.user_id');
    scopedDb.tenantJoin(staffUsersQuery, 'roles as r', 'ur.role_id', 'r.role_id', {
      rootTenantColumn: 'ur.tenant',
    });
    scopedDb.tenantJoin(staffUsersQuery, 'role_permissions as rp', 'r.role_id', 'rp.role_id', {
      rootTenantColumn: 'r.tenant',
    });
    scopedDb.tenantJoin(staffUsersQuery, 'permissions as p', 'rp.permission_id', 'p.permission_id', {
      rootTenantColumn: 'rp.tenant',
    });
    const staffUsers = await staffUsersQuery
      .where({
        'u.user_type': 'internal',
        'p.resource': 'schedule',
        'p.action': 'update'
      })
      .distinct('u.user_id');

    // Get client name if available
    let clientName = 'Unknown';
    if (clientId) {
      const client = await tenantScopedTable(db, 'companies', tenantId)
        .select('company_name')
        .where('company_id', clientId)
        .first();
      clientName = client?.company_name || 'Unknown';
    }

    for (const staffUser of staffUsers) {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: staffUser.user_id,
        template_name: 'appointment-request-created-staff',
        type: 'info',
        category: 'appointments',
        link: `/msp/appointments/requests/${appointmentRequestId}`,
        data: {
          requesterName: requesterName || 'Unknown',
          clientName,
          serviceName,
          requestedDate,
          requestedTime
        },
        metadata: {
          appointment_request_id: appointmentRequestId,
          requires_action: true
        }
      });
    }

    logger.info('[InternalNotificationSubscriber] Created notifications for appointment request (staff)', {
      appointmentRequestId,
      staffCount: staffUsers.length,
      tenantId
    });
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling appointment request created', {
      error,
      appointmentRequestId,
      tenantId
    });
  }
}

/**
 * Handle appointment request approved events
 */
async function handleAppointmentRequestApproved(event: AppointmentRequestApprovedEvent): Promise<void> {
  const { payload } = event;
  const {
    tenantId,
    appointmentRequestId,
    clientId,
    clientUserId,
    serviceName,
    requestedDate,
    requestedTime,
    assignedUserId,
    requesterName
  } = payload;

  try {
    const db = await getConnection(tenantId);

    // requestedDate/requestedTime are the requester's wall-clock. Render the
    // schedule entry's UTC instant per recipient, labeled with their timezone.
    const scheduleEntryId = (payload as any).scheduleEntryId as string | undefined;
    const request = await tenantScopedTable(db, 'appointment_requests', tenantId)
      .where('appointment_request_id', appointmentRequestId)
      .select('requester_timezone', 'schedule_entry_id')
      .first();
    const entryId = scheduleEntryId || request?.schedule_entry_id;
    const entry = entryId
      ? await tenantScopedTable(db, 'schedule_entries', tenantId)
          .where('entry_id', entryId)
          .select('scheduled_start')
          .first()
      : null;
    const startInstant = entry?.scheduled_start ? new Date(entry.scheduled_start) : null;
    const formatFor = async (timeZone: string) => startInstant
      ? {
          date: await formatAppointmentDate(formatInTimeZone(startInstant, timeZone, 'yyyy-MM-dd'), 'en'),
          time: `${await formatAppointmentTime(formatInTimeZone(startInstant, timeZone, 'HH:mm'), 'en')} (${formatInTimeZone(startInstant, timeZone, 'zzz')})`,
        }
      : { date: requestedDate, time: requestedTime };

    // Get technician name for client notification
    let technicianName = 'Your technician';
    if (assignedUserId) {
      const technician = await tenantScopedTable(db, 'users', tenantId)
        .select('first_name', 'last_name')
        .where('user_id', assignedUserId)
        .first();

      if (technician) {
        technicianName = `${technician.first_name} ${technician.last_name}`;
      }
    }

    // 1. Send notification to CLIENT
    if (clientUserId) {
      const clientFormatted = await formatFor(normalizeIanaTimeZone(request?.requester_timezone ?? null));
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: clientUserId,
        template_name: 'appointment-request-approved',
        type: 'success',
        category: 'appointments',
        link: `/client-portal/appointments/${appointmentRequestId}`,
        data: {
          serviceName,
          appointmentDate: clientFormatted.date,
          appointmentTime: clientFormatted.time,
          technicianName
        }
      });

      logger.info('[InternalNotificationSubscriber] Created notification for appointment approved', {
        appointmentRequestId,
        clientUserId,
        tenantId
      });
    }

    // 2. Send notification to TECHNICIAN
    if (assignedUserId) {
      let clientName = requesterName || '';
      if (clientId) {
        const client = await tenantScopedTable(db, 'clients', tenantId)
          .select('client_name')
          .where('client_id', clientId)
          .first();
        if (client?.client_name) {
          clientName = client.client_name;
        }
      }

      const technicianFormatted = await formatFor(await resolveEffectiveTimeZone(db, tenantId, assignedUserId));
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: assignedUserId,
        template_name: 'appointment-assigned-technician',
        type: 'info',
        category: 'appointments',
        link: `/msp/schedule`,
        data: {
          serviceName,
          appointmentDate: technicianFormatted.date,
          appointmentTime: technicianFormatted.time,
          clientName
        }
      });

      logger.info('[InternalNotificationSubscriber] Created notification for appointment assigned to technician', {
        appointmentRequestId,
        assignedUserId,
        tenantId
      });
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling appointment request approved', {
      error,
      appointmentRequestId,
      tenantId
    });
  }
}

/**
 * Handle appointment request declined events
 */
async function handleAppointmentRequestDeclined(event: AppointmentRequestDeclinedEvent): Promise<void> {
  const { payload } = event;
  const {
    tenantId,
    appointmentRequestId,
    clientUserId,
    serviceName,
    declineReason
  } = payload;

  try {
    const db = await getConnection(tenantId);

    // Send notification to CLIENT
    if (clientUserId) {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: clientUserId,
        template_name: 'appointment-request-declined',
        type: 'warning',
        category: 'appointments',
        link: `/client-portal/appointments/${appointmentRequestId}`,
        data: {
          serviceName,
          declineReason: declineReason || 'No reason provided'
        }
      });

      logger.info('[InternalNotificationSubscriber] Created notification for appointment declined', {
        appointmentRequestId,
        clientUserId,
        tenantId
      });
    }
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling appointment request declined', {
      error,
      appointmentRequestId,
      tenantId
    });
  }
}

/**
 * Handle appointment request cancelled events
 */
async function handleAppointmentRequestCancelled(event: AppointmentRequestCancelledEvent): Promise<void> {
  const { payload } = event;
  const {
    tenantId,
    appointmentRequestId,
    serviceName,
    requestedDate,
    requesterName
  } = payload;

  try {
    const db = await getConnection(tenantId);
    const scopedDb = tenantDb(db, tenantId);

    // Send notification to MSP STAFF (who had been notified about this request)
    const staffUsersQuery = tenantScopedTable(db, 'users as u', tenantId);
    scopedDb.tenantJoin(staffUsersQuery, 'user_roles as ur', 'u.user_id', 'ur.user_id');
    scopedDb.tenantJoin(staffUsersQuery, 'roles as r', 'ur.role_id', 'r.role_id', {
      rootTenantColumn: 'ur.tenant',
    });
    scopedDb.tenantJoin(staffUsersQuery, 'role_permissions as rp', 'r.role_id', 'rp.role_id', {
      rootTenantColumn: 'r.tenant',
    });
    scopedDb.tenantJoin(staffUsersQuery, 'permissions as p', 'rp.permission_id', 'p.permission_id', {
      rootTenantColumn: 'rp.tenant',
    });
    const staffUsers = await staffUsersQuery
      .where({
        'u.user_type': 'internal',
        'p.resource': 'schedule',
        'p.action': 'update'
      })
      .distinct('u.user_id');

    for (const staffUser of staffUsers) {
      await createNotificationFromTemplateInternal(db, {
        tenant: tenantId,
        user_id: staffUser.user_id,
        template_name: 'appointment-request-cancelled-staff',
        type: 'info',
        category: 'appointments',
        link: `/msp/appointments/requests/${appointmentRequestId}`,
        data: {
          requesterName: requesterName || 'A client',
          serviceName,
          requestedDate
        }
      });
    }

    logger.info('[InternalNotificationSubscriber] Created notifications for appointment cancelled', {
      appointmentRequestId,
      staffCount: staffUsers.length,
      tenantId
    });
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling appointment request cancelled', {
      error,
      appointmentRequestId,
      tenantId
    });
  }
}

/**
 * Handle all internal notification events
 */
const CALENDAR_ACCESS_LEVEL_LABELS: Record<string, Record<string, string>> = {
  en: { free_busy: 'free/busy', read: 'view details', edit: 'edit', manage: 'manage' },
  fr: { free_busy: 'disponibilité', read: 'voir les détails', edit: 'modification', manage: 'gestion' },
  es: { free_busy: 'libre/ocupado', read: 'ver detalles', edit: 'edición', manage: 'administración' },
  de: { free_busy: 'frei/gebucht', read: 'Details anzeigen', edit: 'bearbeiten', manage: 'verwalten' },
  nl: { free_busy: 'vrij/bezet', read: 'details bekijken', edit: 'bewerken', manage: 'beheren' },
  it: { free_busy: 'libero/occupato', read: 'visualizza dettagli', edit: 'modifica', manage: 'gestione' },
  pl: { free_busy: 'wolny/zajęty', read: 'wyświetlanie szczegółów', edit: 'edycja', manage: 'zarządzanie' },
  pt: { free_busy: 'livre/ocupado', read: 'ver detalhes', edit: 'edição', manage: 'gestão' },
  sv: { free_busy: 'ledig/upptagen', read: 'visa detaljer', edit: 'redigera', manage: 'hantera' },
  af: { free_busy: 'beskikbaar/besig', read: 'bekyk besonderhede', edit: 'wysig', manage: 'bestuur' },
};

/**
 * Handle calendar share granted events: notify a user grantee that a
 * colleague shared their personal calendar. Team grants are not notified.
 */
async function handleCalendarShareGranted(event: CalendarShareGrantedEvent): Promise<void> {
  const { tenantId, calendarType, ownerUserId, granteeType, granteeId, accessLevel } = event.payload;
  if (granteeType !== 'user' || calendarType !== 'personal' || !ownerUserId) {
    return;
  }

  try {
    const db = await getConnection(tenantId);
    const owner = await tenantDb(db, tenantId).table('users')
      .where({ user_id: ownerUserId })
      .first('first_name', 'last_name', 'username');
    const ownerName = owner
      ? `${owner.first_name ?? ''} ${owner.last_name ?? ''}`.trim() || owner.username
      : 'A colleague';
    // Same resolver as the template, so the label and its sentence share the grantee's language.
    const locale = await withTransaction(db, (trx: Knex.Transaction) => getUserLocale(trx, tenantId, granteeId));
    const labels = CALENDAR_ACCESS_LEVEL_LABELS[locale] ?? CALENDAR_ACCESS_LEVEL_LABELS.en;

    await createNotificationFromTemplateInternal(db, {
      tenant: tenantId,
      user_id: granteeId,
      template_name: 'calendar-share-granted',
      type: 'info',
      category: 'appointments',
      link: '/msp/schedule',
      data: {
        ownerName,
        accessLevelLabel: labels[accessLevel] ?? accessLevel,
      },
      metadata: {
        calendarId: event.payload.calendarId,
        ownerUserId,
        accessLevel,
      },
    });
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling calendar share granted', {
      error,
      calendarId: event.payload.calendarId,
      tenantId,
    });
  }
}

/**
 * In-app notification to the MSP user who did the checkout (`checked_out_by`) when the holder declines.
 * The checkout stays open; this only tells the technician. No recipient (API/system checkout) means no notification.
 */
async function handleCheckoutDeclined(event: CheckoutDeclinedEvent, opts?: InternalNotificationHandlerOptions): Promise<void> {
  const { tenantId, checkoutId, assetId, comment } = event.payload;
  try {
    const db = opts?.db ?? await getConnection(tenantId);
    const context = await getCheckoutNotificationContext(db, tenantId, checkoutId);
    if (!context?.checkedOutBy) return;
    await createNotificationFromTemplateInternal(db, {
      tenant: tenantId,
      user_id: context.checkedOutBy,
      template_name: 'asset-checkout-declined',
      type: 'warning',
      category: 'assets',
      link: assetId ? `/msp/assets/${assetId}` : '/msp/assets',
      data: {
        assetName: context.itemName ?? 'Item',
        holderName: context.holderName ?? 'The holder',
        comment: comment ?? '',
      },
      metadata: { checkoutId, acceptanceRequestId: event.payload.acceptanceRequestId },
    });
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling checkout declined', { error, checkoutId, tenantId });
    if (opts?.propagateErrors) throw error;
  }
}

/**
 * In-app notification to the MSP user who did the checkout when it goes overdue. Only the `overdue` phase
 * notifies; `reminder` and `due` are ignored. Skips a checkout that has since closed. The date trigger
 * dedupes emissions per checkout and due date, so a re-scan does not repeat the notification.
 *
 * Gated on the `asset-checkout` flag for the tenant: due-dated loaners (S28) already emit
 * `ASSET_CHECKIN_DUE`, so with the flag off (or when evaluation is unavailable or throws) this
 * creates no notification and flag-off behaviour is unchanged.
 */
async function handleCheckinDueOverdue(event: AssetCheckinDueEvent, opts?: InternalNotificationHandlerOptions): Promise<void> {
  const { tenantId, checkoutId, assetId, holderName, expectedCheckinAt, phase } = event.payload;
  if (phase !== 'overdue') return;
  try {
    const flag = await evaluateFeatureFlag(ASSET_CHECKOUT_FEATURE_FLAG, { tenantId });
    if (flag.status !== 'evaluated' || !flag.enabled) return;
    const db = opts?.db ?? await getConnection(tenantId);
    const context = await getCheckoutNotificationContext(db, tenantId, checkoutId);
    if (!context?.checkedOutBy || context.state !== 'open') return;
    await createNotificationFromTemplateInternal(db, {
      tenant: tenantId,
      user_id: context.checkedOutBy,
      template_name: 'asset-checkout-overdue',
      type: 'warning',
      category: 'assets',
      link: assetId ? `/msp/assets/${assetId}` : '/msp/assets',
      data: {
        assetName: context.itemName ?? 'Item',
        holderName: holderName ?? context.holderName ?? 'the holder',
        dueDate: expectedCheckinAt.slice(0, 10),
      },
      metadata: { checkoutId, phase },
    });
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Error handling checkout overdue', { error, checkoutId, tenantId });
    if (opts?.propagateErrors) throw error;
  }
}

async function handleInternalNotificationEvent(event: BaseEvent): Promise<void> {
  const eventSchema = EventSchemas[event.eventType];
  if (!eventSchema) {
    logger.warn('[InternalNotificationSubscriber] Unknown event type:', {
      eventType: event.eventType,
      eventId: event.id
    });
    return;
  }

  const validatedEvent = eventSchema.parse(event);

  // Durable inbound outbox events carry a stable event id (the outbox row id).
  // The delivery ledger is a recoverable reservation, and internal notifications
  // are a transactional consumer: reserve + effect + `delivered` mark happen in
  // ONE Postgres transaction (true exactly-once). Non-outbox events pass
  // straight through with zero extra cost beyond the `isInboundOutboxEvent`
  // check.
  const tenantId = (validatedEvent.payload as { tenantId?: unknown } | null)?.tenantId;
  const isCandidate = typeof tenantId === 'string' && tenantId
    && INBOUND_OUTBOX_EVENT_TYPES.has(event.eventType);
  if (isCandidate) {
    const handled = await handleTransactionalOutboxDelivery(validatedEvent as any, event);
    if (handled) return;
    // No inbound_email_outbox row for this event id: not an outbox event, so
    // fall through to the normal dispatch path unchanged.
  }

  await dispatchInternalNotificationHandlers(validatedEvent as any, {});
}

/**
 * Transactional delivery for durable inbound outbox events.
 *
 * Returns true when the event was fully handled (delivered, skipped, or a
 * ledger/effect failure was recorded for the recovery sweeper); false when the
 * event is NOT an outbox event and the caller must fall through to the normal
 * dispatch path.
 *
 * The whole reserve -> effect -> mark runs inside one transaction, so a crash
 * before commit rolls back the effect AND the reservation together — nothing is
 * acknowledged on the strength of a reservation that never completed.
 */
async function handleTransactionalOutboxDelivery(
  validatedEvent: { eventType: string; payload?: Record<string, unknown> },
  event: BaseEvent
): Promise<boolean> {
  const tenantId = (validatedEvent.payload as { tenantId?: unknown } | null)?.tenantId;
  if (typeof tenantId !== 'string' || !tenantId) return false;

  let db: Knex;
  try {
    db = await getConnection(tenantId);
  } catch (error) {
    logger.warn('[InternalNotificationSubscriber] Tenant connection unavailable; delivering normally', {
      eventId: event.id,
      eventType: event.eventType,
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }

  // The "existing check": only events backed by an inbound_email_outbox row go
  // through the transactional protocol. Everything else costs exactly this one
  // query.
  let isOutbox = false;
  try {
    isOutbox = await isInboundOutboxEvent(db, { tenant: tenantId, eventId: event.id });
  } catch (error) {
    // Ledger outage fails open: run the handlers the normal way.
    logger.warn('[InternalNotificationSubscriber] Outbox delivery gate unavailable; delivering normally', {
      eventId: event.id,
      eventType: event.eventType,
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  if (!isOutbox) return false;

  const eventLike = { id: event.id, eventType: event.eventType, payload: validatedEvent.payload };
  const owner = newInboundDeliveryOwner();

  try {
    const outcome = await withTransaction(db, async (trx: Knex.Transaction) => {
      const reservation = await reserveInboundOutboxEventForConsumer({
        event: eventLike,
        consumer: INBOUND_OUTBOX_NOTIFICATION_CONSUMER,
        db: trx,
        owner,
        // This consumer's effect runs in the same transaction as the
        // reservation; a ledger error here must reject so the transaction
        // rolls back and the event retries. Fail-open would commit the effect
        // with no durable ledger row and no recovery path.
        failOpenOnLedgerError: false,
      });
      if (reservation.decision === 'skip') {
        logger.info('[InternalNotificationSubscriber] Skipping already-delivered inbound outbox event', {
          eventId: event.id,
          eventType: event.eventType,
          tenantId,
          consumer: INBOUND_OUTBOX_NOTIFICATION_CONSUMER,
          reason: reservation.reason,
        });
        return true;
      }
      if (!reservation.token || reservation.version === undefined) {
        // Fail-open (ledger outage): run the effect without marking.
        await dispatchInternalNotificationHandlers(validatedEvent as any, { db: trx, propagateErrors: true });
        return true;
      }
      await dispatchInternalNotificationHandlers(validatedEvent as any, { db: trx, propagateErrors: true });
      await completeInboundOutboxEventForConsumer({
        event: eventLike,
        consumer: INBOUND_OUTBOX_NOTIFICATION_CONSUMER,
        db: trx,
        owner,
        token: reservation.token,
        version: reservation.version,
      });
      return true;
    });
    return outcome;
  } catch (error) {
    // The effect failed; withTransaction rolled everything back (reservation AND
    // effect, so the notification write is atomic). Record a retryable/terminal
    // failure so the recovery sweeper re-drives the delivery after backoff; a
    // poisoned effect dead-letters at the attempt cap instead of looping. If
    // the failure-ledger write itself fails there is NO committed reservation
    // left (it rolled back with the effect) and no failure record — rethrow so
    // the subscriber invocation errors out to the event bus and the message is
    // redelivered rather than ACKed into permanent loss.
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('[InternalNotificationSubscriber] Transactional outbox delivery failed; recording for retry', {
      eventId: event.id,
      eventType: event.eventType,
      tenantId,
      consumer: INBOUND_OUTBOX_NOTIFICATION_CONSUMER,
      error: errorMessage,
    });
    const recordDb = await getConnection(tenantId);
    await recordInboundOutboxDeliveryFailure({
      event: eventLike,
      consumer: INBOUND_OUTBOX_NOTIFICATION_CONSUMER,
      db: recordDb,
      error: errorMessage,
    });
    return true;
  }
}

async function dispatchInternalNotificationHandlers(
  validatedEvent: any,
  opts: InternalNotificationHandlerOptions
): Promise<void> {
  switch (validatedEvent.eventType) {
    case 'TICKET_CREATED':
      await handleTicketCreated(validatedEvent as TicketCreatedEvent, opts);
      break;
    case 'TICKET_STATUS_CHANGED':
      await handleTicketStatusChanged(validatedEvent, opts);
      break;
    case 'TICKET_ASSIGNED':
      await handleTicketAssigned(validatedEvent as TicketAssignedEvent, opts);
      break;
    case 'TICKET_ADDITIONAL_AGENT_ASSIGNED':
      await handleTicketAdditionalAgentAssigned(validatedEvent as TicketAdditionalAgentAssignedEvent);
      break;
    case 'TICKET_UPDATED':
      await handleTicketUpdated(validatedEvent as TicketUpdatedEvent, opts);
      break;
    case 'TICKET_CLOSED':
      await handleTicketClosed(validatedEvent as TicketClosedEvent, opts);
      break;
    case 'TICKET_COMMENT_ADDED':
      await handleTicketCommentAdded(validatedEvent as TicketCommentAddedEvent, opts);
      break;
    case 'TICKET_COMMENT_UPDATED':
      await handleTicketCommentUpdated(validatedEvent as TicketCommentUpdatedEvent);
      break;
    case 'TASK_COMMENT_ADDED':
      await handleTaskCommentAdded(validatedEvent as TaskCommentAddedEvent);
      break;
    case 'TASK_COMMENT_UPDATED':
      await handleTaskCommentUpdated(validatedEvent as TaskCommentUpdatedEvent);
      break;
    case 'PROJECT_CREATED':
      await handleProjectCreated(validatedEvent as ProjectCreatedEvent);
      break;
    case 'PROJECT_ASSIGNED':
      await handleProjectAssigned(validatedEvent as ProjectAssignedEvent);
      break;
    case 'PROJECT_TASK_ASSIGNED':
      await handleTaskAssigned(validatedEvent as ProjectTaskAssignedEvent);
      break;
    case 'PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED':
      await handleProjectTaskAdditionalAgentAssigned(validatedEvent as ProjectTaskAdditionalAgentAssignedEvent);
      break;
    case 'PROJECT_MILESTONE_READY':
      await handleProjectBillingInternalNotification(validatedEvent as ProjectMilestoneReadyEvent);
      break;
    case 'PROJECT_BUDGET_THRESHOLD_REACHED':
      await handleProjectBillingInternalNotification(validatedEvent as ProjectBudgetThresholdReachedEvent);
      break;
    case 'PROJECT_BUDGET_EXCEEDED':
      await handleProjectBillingInternalNotification(validatedEvent as ProjectBudgetExceededEvent);
      break;
    case 'INVOICE_GENERATED':
      await handleInvoiceGenerated(validatedEvent as InvoiceGeneratedEvent);
      break;
    case 'MESSAGE_SENT':
      await handleMessageSent(validatedEvent as MessageSentEvent);
      break;
    case 'USER_MENTIONED_IN_DOCUMENT':
      await handleUserMentionedInDocument(validatedEvent as UserMentionedInDocumentEvent);
      break;
    case 'APPOINTMENT_REQUEST_CREATED':
      await handleAppointmentRequestCreated(validatedEvent as AppointmentRequestCreatedEvent);
      break;
    case 'APPOINTMENT_REQUEST_APPROVED':
      await handleAppointmentRequestApproved(validatedEvent as AppointmentRequestApprovedEvent);
      break;
    case 'APPOINTMENT_REQUEST_DECLINED':
      await handleAppointmentRequestDeclined(validatedEvent as AppointmentRequestDeclinedEvent);
      break;
    case 'APPOINTMENT_REQUEST_CANCELLED':
      await handleAppointmentRequestCancelled(validatedEvent as AppointmentRequestCancelledEvent);
      break;
    case 'CALENDAR_SHARE_GRANTED':
      await handleCalendarShareGranted(validatedEvent as CalendarShareGrantedEvent);
      break;
    case 'CHECKOUT_DECLINED':
      await handleCheckoutDeclined(validatedEvent as CheckoutDeclinedEvent, opts);
      break;
    case 'ASSET_CHECKIN_DUE':
      await handleCheckinDueOverdue(validatedEvent as AssetCheckinDueEvent, opts);
      break;
    default:
      // Silently ignore other events
      break;
  }
}

export const internalNotificationSubscriberTestHarness = {
  resolveTicketNotificationSuppression,
  shouldCreateContactPortalTicketNotification,
  shouldCreateStaffTicketNotification,
  shouldCreateTicketCommentNotification,
  handleTicketCreated,
  handleTicketStatusChanged,
  handleTicketAssigned,
  handleTicketAdditionalAgentAssigned,
  handleTicketUpdated,
  handleTicketClosed,
  handleTicketCommentAdded,
  handleTicketCommentUpdated,
  handleTaskCommentAdded,
  handleTaskCommentUpdated,
  handleTransactionalOutboxDelivery,
  handleInternalNotificationEvent,
  handleCalendarShareGranted,
  handleCheckoutDeclined,
  handleCheckinDueOverdue,
};

/**
 * Register internal notification subscriber
 */
export async function registerInternalNotificationSubscriber(): Promise<void> {
  try {
    logger.info('[InternalNotificationSubscriber] Starting registration');

    const eventTypes: EventType[] = [
      'TICKET_CREATED',
      'TICKET_STATUS_CHANGED',
      'TICKET_ASSIGNED',
      'TICKET_ADDITIONAL_AGENT_ASSIGNED',
      'TICKET_UPDATED',
      'TICKET_CLOSED',
      'TICKET_COMMENT_ADDED',
      'TICKET_COMMENT_UPDATED',
      'TASK_COMMENT_ADDED',
      'TASK_COMMENT_UPDATED',
      'PROJECT_CREATED',
      'PROJECT_ASSIGNED',
      'PROJECT_TASK_ASSIGNED',
      'PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED',
      'PROJECT_MILESTONE_READY',
      'PROJECT_BUDGET_THRESHOLD_REACHED',
      'PROJECT_BUDGET_EXCEEDED',
      'INVOICE_GENERATED',
      'MESSAGE_SENT',
      'USER_MENTIONED_IN_DOCUMENT',
      'APPOINTMENT_REQUEST_CREATED',
      'APPOINTMENT_REQUEST_APPROVED',
      'APPOINTMENT_REQUEST_DECLINED',
      'APPOINTMENT_REQUEST_CANCELLED',
      'CALENDAR_SHARE_GRANTED',
      'CHECKOUT_DECLINED',
      'ASSET_CHECKIN_DUE'
    ];

    // Use a dedicated channel for internal notifications
    const channel = 'internal-notifications';

    for (const eventType of eventTypes) {
      await getEventBus().subscribe(eventType as any, handleInternalNotificationEvent, { channel });
      logger.info(`[InternalNotificationSubscriber] Subscribed to ${eventType} on channel "${channel}"`);
    }

    logger.info('[InternalNotificationSubscriber] Successfully registered for all internal notification events');
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Failed to register:', error);
    throw error;
  }
}

/**
 * Unregister internal notification subscriber
 */
export async function unregisterInternalNotificationSubscriber(): Promise<void> {
  try {
    const eventTypes: EventType[] = [
      'TICKET_CREATED',
      'TICKET_STATUS_CHANGED',
      'TICKET_ASSIGNED',
      'TICKET_ADDITIONAL_AGENT_ASSIGNED',
      'TICKET_UPDATED',
      'TICKET_CLOSED',
      'TICKET_COMMENT_ADDED',
      'TICKET_COMMENT_UPDATED',
      'TASK_COMMENT_ADDED',
      'TASK_COMMENT_UPDATED',
      'PROJECT_CREATED',
      'PROJECT_ASSIGNED',
      'PROJECT_TASK_ASSIGNED',
      'PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED',
      'PROJECT_MILESTONE_READY',
      'PROJECT_BUDGET_THRESHOLD_REACHED',
      'PROJECT_BUDGET_EXCEEDED',
      'INVOICE_GENERATED',
      'MESSAGE_SENT',
      'USER_MENTIONED_IN_DOCUMENT',
      'APPOINTMENT_REQUEST_CREATED',
      'APPOINTMENT_REQUEST_APPROVED',
      'APPOINTMENT_REQUEST_DECLINED',
      'APPOINTMENT_REQUEST_CANCELLED',
      'CALENDAR_SHARE_GRANTED',
      'CHECKOUT_DECLINED',
      'ASSET_CHECKIN_DUE'
    ];

    const channel = 'internal-notifications';

    for (const eventType of eventTypes) {
      await getEventBus().unsubscribe(eventType as any, handleInternalNotificationEvent, { channel });
    }

    logger.info('[InternalNotificationSubscriber] Successfully unregistered');
  } catch (error) {
    logger.error('[InternalNotificationSubscriber] Failed to unregister:', error);
    throw error;
  }
}
