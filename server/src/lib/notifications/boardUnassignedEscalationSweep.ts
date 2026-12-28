import type { Knex } from 'knex';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { isValidEmail } from '@alga-psa/core';
import logger from '@alga-psa/core/logger';
import { EventSchemas } from '@alga-psa/event-schemas';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { createNotificationFromTemplateInternal } from '@alga-psa/notifications/actions';
import { deliverChatTicketCard } from '@alga-psa/notifications/realtime/chatChannelDelivery';
import {
  readNotificationGate,
  type NotificationGate,
} from '@alga-psa/notifications/lib/ticketEmailNotificationGate';
import { ticketEmailRecipientVariables } from '@alga-psa/notifications/lib/templateVariables/ticketEmailAudience';
import {
  loadEnabledUnassignedEscalationRules,
  matchesBoardNotificationRuleFilters,
  resolveBoardNotificationAudienceForRules,
  type BoardNotificationAudience,
  type BoardNotificationRule,
  type BoardNotificationTicketContext,
} from '@alga-psa/shared/lib/tickets/boardNotificationRules';
import type {
  ChatTicketCardEscalationContext,
  ChatTicketCardPayload,
  ChatTicketCardTicketSummary,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import { createTenantKnex } from '../db';
import { getEventBus } from '../eventBus';
import { buildTicketSummaryEmailContext } from '../eventBus/subscribers/ticketEmailSubscriber';
import { resolveNotificationLinks } from '../utils/notificationLinkResolver';
import { filterRecipientsWhoCanReadTicket } from './boardNotificationAudience';
import { sendEventEmail } from './sendEventEmail';

const ESCALATION_TEMPLATE_NAME = 'ticket-board-unassigned-escalation';
const ESCALATION_EMAIL_SUBTYPE_NAME = 'Board Ticket Unassigned Escalation';
const UNASSIGNED_CHAT_ACKNOWLEDGMENT_HINT =
  'Unassigned — Claim or assign this ticket to acknowledge it and stop unassigned reminders.';
const TICKET_UNASSIGNED_SUBSCRIBER_ID = 'board-unassigned-escalation-reset';

export interface BoardUnassignedEscalationSweepOptions {
  tenantId: string;
  db?: Knex;
  now?: Date;
}

export interface BoardUnassignedEscalationSweepResult {
  tenantId: string;
  candidateCount: number;
  sentCount: number;
  cappedCount: number;
  skippedCount: number;
  errorCount: number;
}

interface CandidateTicketRow {
  ticket_id: string;
  ticket_number: string | null;
  title: string | null;
  attributes: unknown;
  board_id: string;
  board_name: string | null;
  status_id: string | null;
  status_name: string | null;
  is_closed: boolean | null;
  status_is_closed: boolean | null;
  priority_id: string | null;
  priority_name: string | null;
  priority_color: string | null;
  category_id: string | null;
  category_name: string | null;
  subcategory_id: string | null;
  subcategory_name: string | null;
  client_id: string | null;
  client_name: string | null;
  contact_name_id: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  assigned_to: string | null;
  assigned_team_id: string | null;
  assigned_team_name: string | null;
  ticket_origin: string | null;
  source: string | null;
  email_metadata: unknown;
  entered_by: string | null;
  created_by_name: string | null;
  location_id: string | null;
  location_name: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_province: string | null;
  postal_code: string | null;
  country_code: string | null;
  entered_at: Date | string | null;
  updated_at: Date | string | null;
}

interface ClaimedEscalationRow {
  reminder_count: number | string;
  unassigned_since: Date | string;
  last_sent_at: Date | string | null;
}

type TicketSummaryEmailContextResult = Awaited<ReturnType<typeof buildTicketSummaryEmailContext>>;

function stripHtml(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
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

  const stripped = stripHtml(raw);
  return stripped ? truncateText(stripped, 300) : null;
}

function toIsoTimestamp(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  return null;
}

function extractEmailThreadId(emailMetadata: unknown): string | undefined {
  if (!emailMetadata) return undefined;
  let parsed: unknown = emailMetadata;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return undefined;
    }
  }
  if (parsed && typeof parsed === 'object' && 'threadId' in parsed) {
    const threadId = (parsed as Record<string, unknown>).threadId;
    return typeof threadId === 'string' && threadId.trim().length > 0 ? threadId.trim() : undefined;
  }
  return undefined;
}

function buildTicketFilterContext(ticket: CandidateTicketRow): BoardNotificationTicketContext {
  return {
    assignedTo: ticket.assigned_to ?? null,
    priorityId: ticket.priority_id ?? null,
    categoryId: ticket.category_id ?? null,
    ticketOrigin: ticket.ticket_origin ?? null,
    source: ticket.source ?? null,
    emailMetadata: ticket.email_metadata ?? null,
  };
}

function buildChatTicketSummary(
  ticket: CandidateTicketRow,
  internalUrl: string
): ChatTicketCardTicketSummary {
  return {
    ticketId: ticket.ticket_id,
    ticketNumber: ticket.ticket_number || 'Ticket',
    title: ticket.title || '',
    descriptionExcerpt: extractTicketDescriptionExcerpt(ticket.attributes),
    url: internalUrl,
    boardId: ticket.board_id ?? null,
    boardName: ticket.board_name ?? null,
    statusId: ticket.status_id ?? null,
    statusName: ticket.status_name ?? null,
    isClosed: false,
    priorityId: ticket.priority_id ?? null,
    priorityName: ticket.priority_name ?? null,
    categoryId: ticket.category_id ?? null,
    categoryName: ticket.category_name ?? null,
    clientId: ticket.client_id ?? null,
    clientName: ticket.client_name ?? null,
    contactId: ticket.contact_name_id ?? null,
    contactName: ticket.contact_name ?? null,
    assignedTo: null,
    assignedToName: null,
    assignedTeamId: ticket.assigned_team_id ?? null,
    assignedTeamName: ticket.assigned_team_name ?? null,
    createdAt: toIsoTimestamp(ticket.entered_at),
    updatedAt: toIsoTimestamp(ticket.updated_at),
  };
}

async function loadOpenUnassignedCandidateTickets(
  db: Knex,
  tenantId: string,
  boardIds: string[]
): Promise<CandidateTicketRow[]> {
  const scopedDb = tenantDb(db, tenantId);
  const query = scopedDb
    .table('tickets as t')
    .select(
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
      'p.color as priority_color',
      't.category_id',
      'cat.category_name',
      't.subcategory_id',
      'subcat.category_name as subcategory_name',
      't.client_id',
      'c.client_name',
      't.contact_name_id',
      'co.full_name as contact_name',
      'co.email as contact_email',
      'cpn_default.phone_number as contact_phone',
      't.assigned_to',
      't.assigned_team_id',
      'tm.team_name as assigned_team_name',
      't.ticket_origin',
      't.source',
      't.email_metadata',
      't.entered_by',
      db.raw("TRIM(CONCAT(COALESCE(eb.first_name, ''), ' ', COALESCE(eb.last_name, ''))) as created_by_name"),
      't.location_id',
      'cl.location_name',
      'cl.address_line1',
      'cl.address_line2',
      'cl.city',
      'cl.state_province',
      'cl.postal_code',
      'cl.country_code',
      't.entered_at',
      't.updated_at'
    )
    .whereIn('t.board_id', boardIds)
    .whereNull('t.assigned_to')
    .whereRaw('COALESCE(t.is_closed, false) = false')
    .whereRaw('COALESCE(s.is_closed, false) = false')
    .orderBy('t.entered_at', 'asc')
    .orderBy('t.ticket_id', 'asc');

  scopedDb.tenantJoin(query, 'boards as b', 't.board_id', 'b.board_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'categories as cat', 't.category_id', 'cat.category_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'categories as subcat', 't.subcategory_id', 'subcat.category_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'contacts as co', 't.contact_name_id', 'co.contact_name_id', {
    type: 'left',
    on(join) {
      join.andOn('t.client_id', '=', 'co.client_id');
    },
  });
  scopedDb.tenantJoin(query, 'contact_phone_numbers as cpn_default', 'co.contact_name_id', 'cpn_default.contact_name_id', {
    type: 'left',
    on(join) {
      join.andOn('cpn_default.is_default', '=', db.raw('true'));
    },
  });
  scopedDb.tenantJoin(query, 'users as eb', 't.entered_by', 'eb.user_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'teams as tm', 't.assigned_team_id', 'tm.team_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'client_locations as cl', 't.location_id', 'cl.location_id', { type: 'left' });

  return query as Promise<CandidateTicketRow[]>;
}

/**
 * Atomically claim the next due reminder for `(tenant, rule, ticket)` in
 * `board_notification_rule_escalations`.
 *
 * Re-verifies live open/unassigned ticket state inside the single Citus
 * single-shard upsert so overlapping sweeps or concurrent assignments/closures
 * never emit duplicate or stale reminders.
 */
async function claimDueEscalationReminder(
  db: Knex,
  params: {
    tenantId: string;
    ruleId: string;
    boardId: string;
    ticketId: string;
    now: Date;
    thresholdMinutes: number;
    repeatMinutes: number | null;
    effectiveMaxReminders: number;
  }
): Promise<ClaimedEscalationRow | null> {
  const {
    tenantId,
    ruleId,
    boardId,
    ticketId,
    now,
    thresholdMinutes,
    repeatMinutes,
    effectiveMaxReminders,
  } = params;

  const thresholdCutoff = new Date(now.getTime() - thresholdMinutes * 60_000);
  const repeatCutoff =
    repeatMinutes != null ? new Date(now.getTime() - repeatMinutes * 60_000) : null;

  const result = await db.raw<{ rows: ClaimedEscalationRow[] }>(
    `
    INSERT INTO board_notification_rule_escalations (
      tenant,
      rule_id,
      ticket_id,
      reminder_count,
      last_sent_at,
      unassigned_since,
      created_at,
      updated_at
    )
    SELECT
      t.tenant,
      ?::uuid,
      t.ticket_id,
      1,
      ?::timestamptz,
      COALESCE(t.entered_at, ?::timestamptz),
      ?::timestamptz,
      ?::timestamptz
    FROM tickets t
    LEFT JOIN statuses s
      ON s.tenant = t.tenant
     AND s.status_id = t.status_id
    LEFT JOIN board_notification_rule_escalations existing
      ON existing.tenant = t.tenant
     AND existing.rule_id = ?::uuid
     AND existing.ticket_id = t.ticket_id
    WHERE t.tenant = ?::uuid
      AND t.ticket_id = ?::uuid
      AND t.board_id = ?::uuid
      AND t.assigned_to IS NULL
      AND COALESCE(t.is_closed, false) = false
      AND COALESCE(s.is_closed, false) = false
      AND (
        (
          existing.ticket_id IS NULL
          AND COALESCE(t.entered_at, ?::timestamptz) <= ?::timestamptz
        )
        OR (
          existing.ticket_id IS NOT NULL
          AND existing.reminder_count < ?::integer
          AND (
            (
              existing.reminder_count = 0
              AND existing.unassigned_since <= ?::timestamptz
            )
            OR (
              existing.reminder_count > 0
              AND ?::timestamptz IS NOT NULL
              AND existing.last_sent_at IS NOT NULL
              AND existing.last_sent_at <= ?::timestamptz
            )
          )
        )
      )
    ON CONFLICT (tenant, rule_id, ticket_id) DO UPDATE
    SET
      reminder_count = board_notification_rule_escalations.reminder_count + 1,
      last_sent_at = EXCLUDED.last_sent_at,
      updated_at = EXCLUDED.updated_at
    WHERE
      board_notification_rule_escalations.reminder_count < ?::integer
      AND (
        (
          board_notification_rule_escalations.reminder_count = 0
          AND board_notification_rule_escalations.unassigned_since <= ?::timestamptz
        )
        OR (
          board_notification_rule_escalations.reminder_count > 0
          AND ?::timestamptz IS NOT NULL
          AND board_notification_rule_escalations.last_sent_at IS NOT NULL
          AND board_notification_rule_escalations.last_sent_at <= ?::timestamptz
        )
      )
    RETURNING reminder_count, unassigned_since, last_sent_at
    `,
    [
      ruleId,
      now,
      now,
      now,
      now,
      ruleId,
      tenantId,
      ticketId,
      boardId,
      now,
      thresholdCutoff,
      effectiveMaxReminders,
      thresholdCutoff,
      repeatCutoff,
      repeatCutoff,
      effectiveMaxReminders,
      thresholdCutoff,
      repeatCutoff,
      repeatCutoff,
    ]
  );

  return result.rows[0] ?? null;
}

/**
 * Evaluate open, unassigned tickets for a tenant against enabled board
 * escalation rules, atomically claim due reminders, and dispatch across each
 * rule's configured channels (in-app/push, email, and chat channels).
 */
export async function runBoardUnassignedEscalationSweep(
  options: BoardUnassignedEscalationSweepOptions
): Promise<BoardUnassignedEscalationSweepResult> {
  const { tenantId } = options;
  if (!tenantId || !tenantId.trim()) {
    throw new Error('tenantId is required for board unassigned escalation sweep');
  }

  const now = options.now ? new Date(options.now.getTime()) : new Date();

  return runWithTenant(tenantId, async () => {
    const db = options.db ?? (await createTenantKnex(tenantId)).knex;
    const scopedDb = tenantDb(db, tenantId);

    const summary: BoardUnassignedEscalationSweepResult = {
      tenantId,
      candidateCount: 0,
      sentCount: 0,
      cappedCount: 0,
      skippedCount: 0,
      errorCount: 0,
    };

    const allEscalationRules = await loadEnabledUnassignedEscalationRules(db, tenantId);
    const rules = allEscalationRules.filter(
      (rule) =>
        rule.unassigned_escalation_minutes != null &&
        rule.unassigned_escalation_minutes > 0
    );

    if (rules.length === 0) {
      logger.info('[BoardUnassignedEscalationSweep] Completed tenant sweep', {
        tenantId,
        candidateCount: 0,
        sentCount: 0,
        cappedCount: 0,
        skippedCount: 0,
        errorCount: 0,
      });
      return summary;
    }

    const rulesByBoard = new Map<string, BoardNotificationRule[]>();
    for (const rule of rules) {
      const existing = rulesByBoard.get(rule.board_id);
      if (existing) {
        existing.push(rule);
      } else {
        rulesByBoard.set(rule.board_id, [rule]);
      }
    }

    const candidateTickets = await loadOpenUnassignedCandidateTickets(
      db,
      tenantId,
      Array.from(rulesByBoard.keys())
    );

    // Per-sweep memoized lookups (never leak recipients across rules or tickets).
    const audienceByRuleId = new Map<string, BoardNotificationAudience>();
    const internalUrlByTicketId = new Map<string, string>();
    const emailContextByTicketId = new Map<string, TicketSummaryEmailContextResult>();
    let cachedEmailGate: NotificationGate | undefined;

    const getRuleAudience = async (rule: BoardNotificationRule): Promise<BoardNotificationAudience> => {
      const cached = audienceByRuleId.get(rule.rule_id);
      if (cached) return cached;
      const resolved = await resolveBoardNotificationAudienceForRules(db, tenantId, [rule]);
      audienceByRuleId.set(rule.rule_id, resolved);
      return resolved;
    };

    const getInternalUrl = async (ticket: CandidateTicketRow): Promise<string> => {
      const cached = internalUrlByTicketId.get(ticket.ticket_id);
      if (cached) return cached;
      const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
        type: 'ticket',
        ticketId: ticket.ticket_id,
        ticketNumber: ticket.ticket_number,
      });
      internalUrlByTicketId.set(ticket.ticket_id, internalUrl);
      return internalUrl;
    };

    const getEmailGate = async (): Promise<NotificationGate> => {
      if (cachedEmailGate) return cachedEmailGate;
      cachedEmailGate = await readNotificationGate(db, tenantId, ESCALATION_EMAIL_SUBTYPE_NAME);
      return cachedEmailGate;
    };

    const getTicketEmailContext = async (
      ticket: CandidateTicketRow
    ): Promise<TicketSummaryEmailContextResult> => {
      const cached = emailContextByTicketId.get(ticket.ticket_id);
      if (cached) return cached;
      const context = await buildTicketSummaryEmailContext(
        db,
        tenantId,
        {
          ...ticket,
          assigned_to_name: '',
          assigned_to_email: '',
        },
        ticket.entered_by ?? undefined
      );
      emailContextByTicketId.set(ticket.ticket_id, context);
      return context;
    };

    for (const ticket of candidateTickets) {
      const boardRules = rulesByBoard.get(ticket.board_id) ?? [];
      if (boardRules.length === 0) continue;

      const filterContext = buildTicketFilterContext(ticket);

      for (const rule of boardRules) {
        if (!matchesBoardNotificationRuleFilters(rule, filterContext)) {
          continue;
        }

        summary.candidateCount += 1;

        const thresholdMinutes = rule.unassigned_escalation_minutes!;
        const repeatMinutes = rule.escalation_repeat_minutes;
        const effectiveMaxReminders = repeatMinutes == null ? 1 : rule.escalation_max_reminders;

        let claimed: ClaimedEscalationRow | null;
        try {
          claimed = await claimDueEscalationReminder(db, {
            tenantId,
            ruleId: rule.rule_id,
            boardId: rule.board_id,
            ticketId: ticket.ticket_id,
            now,
            thresholdMinutes,
            repeatMinutes,
            effectiveMaxReminders,
          });
        } catch (error) {
          summary.errorCount += 1;
          logger.error('[BoardUnassignedEscalationSweep] Failed to claim escalation reminder', {
            tenantId,
            ruleId: rule.rule_id,
            ticketId: ticket.ticket_id,
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }

        if (!claimed) {
          try {
            const existingRow = await scopedDb
              .table('board_notification_rule_escalations')
              .select('reminder_count')
              .where({ rule_id: rule.rule_id, ticket_id: ticket.ticket_id })
              .first();
            if (existingRow && Number(existingRow.reminder_count) >= effectiveMaxReminders) {
              summary.cappedCount += 1;
            } else {
              summary.skippedCount += 1;
            }
          } catch (error) {
            summary.skippedCount += 1;
            summary.errorCount += 1;
            logger.warn('[BoardUnassignedEscalationSweep] Failed to inspect escalation cap state', {
              tenantId,
              ruleId: rule.rule_id,
              ticketId: ticket.ticket_id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          continue;
        }

        summary.sentCount += 1;

        const reminderCount = Number(claimed.reminder_count);
        const unassignedSinceDate = new Date(claimed.unassigned_since);
        const elapsedMinutes = Number.isNaN(unassignedSinceDate.getTime())
          ? thresholdMinutes
          : Math.max(0, Math.floor((now.getTime() - unassignedSinceDate.getTime()) / 60_000));

        let audience: BoardNotificationAudience;
        let internalUrl: string;
        try {
          [audience, internalUrl] = await Promise.all([
            getRuleAudience(rule),
            getInternalUrl(ticket),
          ]);
        } catch (error) {
          summary.errorCount += 1;
          logger.error('[BoardUnassignedEscalationSweep] Failed to resolve rule audience or link', {
            tenantId,
            ruleId: rule.rule_id,
            ticketId: ticket.ticket_id,
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }

        // 1. In-app & mobile push
        if (rule.deliver_in_app && audience.inAppUsers.length > 0) {
          try {
            const visibleInAppUsers = await filterRecipientsWhoCanReadTicket(
              db,
              tenantId,
              ticket.ticket_id,
              audience.inAppUsers
            );
            for (const recipient of visibleInAppUsers) {
              try {
                await createNotificationFromTemplateInternal(db, {
                  tenant: tenantId,
                  user_id: recipient.userId,
                  template_name: ESCALATION_TEMPLATE_NAME,
                  ticketAudience: { ticketId: ticket.ticket_id, audience: 'requester' },
                  type: 'warning',
                  category: 'tickets',
                  link: internalUrl,
                  data: {
                    ticketId: ticket.ticket_number || ticket.ticket_id,
                    ticketTitle: ticket.title || '',
                    clientName: ticket.client_name || '',
                    boardName: ticket.board_name || '',
                    elapsedMinutes: String(elapsedMinutes),
                    reminderNumber: String(reminderCount),
                  },
                  metadata: {
                    ticketId: ticket.ticket_id,
                    ticketNumber: ticket.ticket_number || null,
                    boardId: ticket.board_id,
                    ruleId: rule.rule_id,
                    elapsedMinutes,
                    reminderCount,
                    thresholdMinutes,
                    maxReminders: effectiveMaxReminders,
                  },
                });
              } catch (error) {
                summary.errorCount += 1;
                logger.warn('[BoardUnassignedEscalationSweep] In-app escalation notification failed', {
                  tenantId,
                  ruleId: rule.rule_id,
                  ticketId: ticket.ticket_id,
                  userId: recipient.userId,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
          } catch (error) {
            summary.errorCount += 1;
            logger.warn('[BoardUnassignedEscalationSweep] In-app visibility check failed', {
              tenantId,
              ruleId: rule.rule_id,
              ticketId: ticket.ticket_id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        // 2. Email
        if (
          rule.deliver_email &&
          (audience.emailUsers.length > 0 || audience.emailAddresses.length > 0)
        ) {
          try {
            const gate = await getEmailGate();
            const emailAllowed = gate.kind === 'allowed' || gate.kind === 'subtype-missing';
            if (emailAllowed) {
              const subtype = gate.kind === 'allowed' ? gate.subtype : undefined;
              const visibleEmailUsers =
                audience.emailUsers.length > 0
                  ? await filterRecipientsWhoCanReadTicket(
                      db,
                      tenantId,
                      ticket.ticket_id,
                      audience.emailUsers
                    )
                  : [];

              if (visibleEmailUsers.length > 0 || audience.emailAddresses.length > 0) {
                const { baseTicketContext, boardName, descriptionAttachments } =
                  await getTicketEmailContext(ticket);
                const emailSubject = `Unassigned Ticket Escalation on ${boardName} • ${ticket.title || ''}`;
                const baseReplyContext = {
                  ticketId: ticket.ticket_id,
                  threadId: extractEmailThreadId(ticket.email_metadata),
                };
                const emailContext = {
                  ticket: {
                    ...baseTicketContext,
                    url: internalUrl,
                  },
                  escalation: {
                    elapsedMinutes,
                    reminderNumber: reminderCount,
                    thresholdMinutes,
                    maxReminders: effectiveMaxReminders,
                  },
                  ...ticketEmailRecipientVariables('msp'),
                };

                const sentAddresses = new Set<string>();

                // Internal users first (checked for per-user opt-out).
                for (const recipient of visibleEmailUsers) {
                  const trimmedEmail = recipient.email?.trim();
                  if (!trimmedEmail || !isValidEmail(trimmedEmail)) continue;
                  const normalizedEmail = trimmedEmail.toLowerCase();
                  if (sentAddresses.has(normalizedEmail)) continue;

                  try {
                    if (subtype) {
                      const preference = await scopedDb
                        .table('user_notification_preferences')
                        .where({
                          user_id: recipient.userId,
                          subtype_id: subtype.id,
                        })
                        .first();
                      if (preference && !preference.is_enabled) {
                        continue;
                      }
                    }

                    sentAddresses.add(normalizedEmail);
                    await sendEventEmail({
                      mailClass: 'ticket',
                      boardId: ticket.board_id,
                      tenantId,
                      to: trimmedEmail,
                      subject: emailSubject,
                      template: ESCALATION_TEMPLATE_NAME,
                      entityType: 'ticket',
                      entityId: ticket.ticket_id,
                      notificationSubtypeId: subtype?.id,
                      recipientUserId: recipient.userId,
                      attachments: descriptionAttachments,
                      replyContext: baseReplyContext,
                      context: emailContext,
                    });
                  } catch (error) {
                    summary.errorCount += 1;
                    logger.warn('[BoardUnassignedEscalationSweep] Escalation email failed for user', {
                      tenantId,
                      ruleId: rule.rule_id,
                      ticketId: ticket.ticket_id,
                      userId: recipient.userId,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                }

                // Non-principal plain email addresses (never visibility-filtered, no reply token).
                for (const address of audience.emailAddresses) {
                  const trimmedEmail = address.email?.trim();
                  if (!trimmedEmail || !isValidEmail(trimmedEmail)) continue;
                  const normalizedEmail = trimmedEmail.toLowerCase();
                  if (sentAddresses.has(normalizedEmail)) continue;

                  sentAddresses.add(normalizedEmail);
                  try {
                    await sendEventEmail({
                      mailClass: 'ticket',
                      boardId: ticket.board_id,
                      tenantId,
                      to: trimmedEmail,
                      subject: emailSubject,
                      template: ESCALATION_TEMPLATE_NAME,
                      entityType: 'ticket',
                      entityId: ticket.ticket_id,
                      notificationSubtypeId: subtype?.id,
                      attachments: descriptionAttachments,
                      replyContext: {
                        ...baseReplyContext,
                        issueReplyToken: false,
                      },
                      context: emailContext,
                    });
                  } catch (error) {
                    summary.errorCount += 1;
                    logger.warn('[BoardUnassignedEscalationSweep] Escalation email failed for address recipient', {
                      tenantId,
                      ruleId: rule.rule_id,
                      ticketId: ticket.ticket_id,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                }
              }
            }
          } catch (error) {
            summary.errorCount += 1;
            logger.warn('[BoardUnassignedEscalationSweep] Escalation email preparation failed', {
              tenantId,
              ruleId: rule.rule_id,
              ticketId: ticket.ticket_id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        // 3. Chat channels (CE-safe seam)
        if (audience.chatChannels.length > 0) {
          const ticketSummary = buildChatTicketSummary(ticket, internalUrl);
          const escalationContext: ChatTicketCardEscalationContext = {
            elapsedMinutes,
            thresholdMinutes,
            reminderCount,
            maxReminders: effectiveMaxReminders,
            repeatIntervalMinutes: repeatMinutes,
            unassignedSince: Number.isNaN(unassignedSinceDate.getTime())
              ? now.toISOString()
              : unassignedSinceDate.toISOString(),
          };

          const chatResults = await Promise.allSettled(
            audience.chatChannels.map(async (destination) => {
              const dedupeKey = `board-escalation:${tenantId}:${rule.rule_id}:${ticket.ticket_id}:${reminderCount}:${destination.provider}:${destination.channelId}`;
              const payload: ChatTicketCardPayload = {
                eventKind: 'unassigned_escalation',
                tenantId,
                ticket: ticketSummary,
                escalation: escalationContext,
                acknowledgmentHint: UNASSIGNED_CHAT_ACKNOWLEDGMENT_HINT,
                destination,
                dedupeKey,
                ruleId: rule.rule_id,
              };
              const delivery = await deliverChatTicketCard(payload);
              if (delivery.status === 'failed') {
                summary.errorCount += 1;
                logger.warn('[BoardUnassignedEscalationSweep] Chat channel card delivery failed', {
                  tenantId,
                  ruleId: rule.rule_id,
                  ticketId: ticket.ticket_id,
                  provider: destination.provider,
                  channelId: destination.channelId,
                  dedupeKey,
                  errorCode: delivery.errorCode,
                  retryable: delivery.retryable,
                });
              }
            })
          );

          for (const settled of chatResults) {
            if (settled.status === 'rejected') {
              summary.errorCount += 1;
              logger.warn('[BoardUnassignedEscalationSweep] Chat channel card delivery threw', {
                tenantId,
                ruleId: rule.rule_id,
                ticketId: ticket.ticket_id,
                error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason),
              });
            }
          }
        }
      }
    }

    logger.info('[BoardUnassignedEscalationSweep] Completed tenant sweep', {
      tenantId: summary.tenantId,
      candidateCount: summary.candidateCount,
      sentCount: summary.sentCount,
      cappedCount: summary.cappedCount,
      skippedCount: summary.skippedCount,
      errorCount: summary.errorCount,
    });

    return summary;
  });
}

/**
 * Reset a ticket's `board_notification_rule_escalations` tracking rows so
 * newly unassigned tickets start a fresh escalation clock from `resetAt`.
 *
 * Also seeds reset rows for enabled escalation rules on the ticket's current
 * board when the ticket is open and unassigned, ensuring tickets created
 * assigned earlier do not escalate immediately off `tickets.entered_at`.
 */
export async function resetTicketBoardEscalationTracking(
  db: Knex | Knex.Transaction,
  tenantId: string,
  ticketId: string,
  resetAt?: Date
): Promise<void> {
  const effectiveResetAt =
    resetAt && !Number.isNaN(resetAt.getTime()) ? new Date(resetAt.getTime()) : new Date();
  const now = new Date();
  const scopedDb = tenantDb(db, tenantId);

  // 1. Reset any existing tracking rows for this ticket across all rules.
  await scopedDb
    .table('board_notification_rule_escalations')
    .where({ ticket_id: ticketId })
    .update({
      reminder_count: 0,
      last_sent_at: null,
      unassigned_since: effectiveResetAt,
      updated_at: now,
    });

  // 2. Upsert baseline rows for currently enabled escalation rules on the ticket's board
  //    when the ticket is open and unassigned.
  const ticketQuery = scopedDb
    .table('tickets as t')
    .select(
      't.ticket_id',
      't.board_id',
      't.assigned_to',
      't.is_closed',
      's.is_closed as status_is_closed'
    );
  scopedDb.tenantJoin(ticketQuery, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
  const ticket = await ticketQuery.where('t.ticket_id', ticketId).first();

  if (
    !ticket?.board_id ||
    ticket.assigned_to != null ||
    Boolean(ticket.is_closed) ||
    Boolean(ticket.status_is_closed)
  ) {
    return;
  }

  const enabledRuleIds = (await scopedDb
    .table('board_notification_rules')
    .where({ board_id: ticket.board_id, is_enabled: true })
    .whereNotNull('unassigned_escalation_minutes')
    .pluck('rule_id')) as string[];

  if (enabledRuleIds.length === 0) {
    return;
  }

  const rows = enabledRuleIds.map((ruleId) => ({
    tenant: tenantId,
    rule_id: ruleId,
    ticket_id: ticketId,
    reminder_count: 0,
    last_sent_at: null,
    unassigned_since: effectiveResetAt,
    created_at: now,
    updated_at: now,
  }));

  await scopedDb
    .table('board_notification_rule_escalations')
    .insert(rows)
    .onConflict(['tenant', 'rule_id', 'ticket_id'])
    .merge({
      reminder_count: 0,
      last_sent_at: null,
      unassigned_since: effectiveResetAt,
      updated_at: now,
    });
}

export async function handleTicketUnassignedEvent(
  event: unknown,
  opts?: { db?: Knex }
): Promise<void> {
  const validated = EventSchemas.TICKET_UNASSIGNED.parse(event);
  const { tenantId, ticketId, unassignedAt } = validated.payload;

  let resetAt = new Date();
  if (typeof unassignedAt === 'string' && unassignedAt.trim().length > 0) {
    const parsed = new Date(unassignedAt);
    if (!Number.isNaN(parsed.getTime())) {
      resetAt = parsed;
    }
  }

  if (opts?.db) {
    await resetTicketBoardEscalationTracking(opts.db, tenantId, ticketId, resetAt);
    return;
  }

  await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex(tenantId);
    await resetTicketBoardEscalationTracking(knex, tenantId, ticketId, resetAt);
  });
}

let isSubscriberRegistered = false;

export async function registerBoardUnassignedEscalationSubscriber(): Promise<void> {
  if (isSubscriberRegistered) {
    return;
  }

  await getEventBus().subscribe('TICKET_UNASSIGNED', handleTicketUnassignedEvent, {
    subscriberId: TICKET_UNASSIGNED_SUBSCRIBER_ID,
  });

  isSubscriberRegistered = true;
  logger.info('[BoardUnassignedEscalationSweep] Registered TICKET_UNASSIGNED reset subscriber');
}

export async function unregisterBoardUnassignedEscalationSubscriber(): Promise<void> {
  if (!isSubscriberRegistered) {
    return;
  }

  await getEventBus().unsubscribe('TICKET_UNASSIGNED', handleTicketUnassignedEvent);

  isSubscriberRegistered = false;
  logger.info('[BoardUnassignedEscalationSweep] Unregistered TICKET_UNASSIGNED reset subscriber');
}
