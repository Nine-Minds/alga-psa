import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { isValidEmail } from '@alga-psa/core';
import { normalizeEmailAddress } from '../email/addressUtils';
import type { ChatChannelDestination } from '../notifications/chatChannelProvider';
import { isAutomatedOrMonitoringTicket } from './ticketSourceClassification';

/**
 * Board notification rules: matching, filtering, recipient expansion, delivery
 * channel partitioning, and exclusion.
 *
 * A rule fires on ticket creation (`notify_on_create`), when a ticket enters one
 * of the rule's statuses, when a client replies to an unassigned ticket
 * (`notify_on_unassigned_client_reply`), when a customer replies
 * (`notify_on_customer_reply`), or when a ticket remains unassigned past an
 * escalation threshold (`unassigned_escalation_minutes`). Recipients may be
 * internal users, teams (expanded from `team_members` at send time), plain email
 * addresses, or provider-agnostic chat channels. Rule recipients are never
 * written to the ticket watch list.
 *
 * See docs/plans/2026-10-06-board-notification-rules-plan.md and
 * ee/docs/plans/2026-12-07-board-notifications-teams-channel-routing/PRD.md.
 */

type Conn = Knex | Knex.Transaction;

export type BoardNotificationTrigger =
  | { kind: 'created'; boardId: string }
  | { kind: 'status_entered'; statusId: string }
  | { kind: 'client_reply_unassigned'; boardId: string }
  | { kind: 'customer_reply'; boardId: string }
  | { kind: 'unassigned_escalation'; boardId: string };

export interface BoardNotificationTicketContext {
  assignedTo?: string | null;
  priorityId?: string | null;
  categoryId?: string | null;
  ticketOrigin?: string | null;
  source?: string | null;
  emailMetadata?: unknown;
}

export interface BoardNotificationRule {
  rule_id: string;
  board_id: string;
  notify_on_create: boolean;
  notify_on_unassigned_client_reply: boolean;
  notify_on_customer_reply: boolean;
  only_when_unassigned: boolean;
  exclude_automated_alerts: boolean;
  filter_priority_ids: string[];
  filter_category_ids: string[];
  filter_ticket_origins: string[];
  deliver_email: boolean;
  deliver_in_app: boolean;
  unassigned_escalation_minutes: number | null;
  escalation_repeat_minutes: number | null;
  escalation_max_reminders: number;
  is_enabled: boolean;
  status_ids: string[];
  user_ids: string[];
  team_ids: string[];
  /** Normalized plain-address recipients (e.g. a distribution list). */
  email_addresses: string[];
  /** Provider-agnostic chat channel recipients. */
  chat_channels: ChatChannelDestination[];
}

export type BoardNotificationRuleFilterFields = Pick<
  BoardNotificationRule,
  | 'only_when_unassigned'
  | 'exclude_automated_alerts'
  | 'filter_priority_ids'
  | 'filter_category_ids'
  | 'filter_ticket_origins'
>;

/** Maximum length of a stored recipient address (RFC 5321 path limit). */
export const BOARD_NOTIFICATION_EMAIL_MAX_LENGTH = 254;

/** Default maximum number of unassigned escalation reminders per rule. */
const DEFAULT_ESCALATION_MAX_REMINDERS = 3;

/**
 * Normalize a board-notification recipient address: display names, `mailto:`,
 * case and whitespace are stripped (`normalizeEmailAddress`), then the result
 * must be within the length cap and pass `isValidEmail`, the same validator the
 * ticket email send path filters with, so a saved address is never silently
 * dropped at send time. Returns null otherwise.
 * Shared by the save action and the send-time resolver so they cannot disagree.
 */
export function normalizeBoardNotificationEmail(value: string | null | undefined): string | null {
  const normalized = normalizeEmailAddress(value);
  if (!normalized || normalized.length > BOARD_NOTIFICATION_EMAIL_MAX_LENGTH) {
    return null;
  }
  return isValidEmail(normalized) ? normalized : null;
}

/**
 * Evaluate a rule's ticket filter predicates against optional ticket context.
 *
 * - Rules with no active filters match unconditionally (even without context).
 * - `only_when_unassigned`: requires `ticketContext != null` and an empty/null `assignedTo`.
 * - `exclude_automated_alerts`: rejects tickets classified as automated/monitoring.
 * - `filter_priority_ids`: requires `ticketContext.priorityId` in the rule's list.
 * - `filter_category_ids`: requires `ticketContext.categoryId` in the rule's list.
 * - `filter_ticket_origins`: requires `ticketContext.ticketOrigin` to match (case-insensitive).
 */
export function matchesBoardNotificationRuleFilters(
  rule: BoardNotificationRuleFilterFields,
  ticketContext?: BoardNotificationTicketContext | null
): boolean {
  const hasActiveFilters =
    Boolean(rule.only_when_unassigned) ||
    Boolean(rule.exclude_automated_alerts) ||
    rule.filter_priority_ids.length > 0 ||
    rule.filter_category_ids.length > 0 ||
    rule.filter_ticket_origins.length > 0;

  if (!hasActiveFilters) {
    return true;
  }

  if (rule.only_when_unassigned) {
    if (ticketContext == null) {
      return false;
    }
    const assigned = typeof ticketContext.assignedTo === 'string' ? ticketContext.assignedTo.trim() : '';
    if (assigned.length > 0) {
      return false;
    }
  }

  if (rule.exclude_automated_alerts) {
    if (
      isAutomatedOrMonitoringTicket({
        source: ticketContext?.source,
        ticketOrigin: ticketContext?.ticketOrigin,
        emailMetadata: ticketContext?.emailMetadata,
      })
    ) {
      return false;
    }
  }

  if (rule.filter_priority_ids.length > 0) {
    if (!ticketContext?.priorityId || !rule.filter_priority_ids.includes(ticketContext.priorityId)) {
      return false;
    }
  }

  if (rule.filter_category_ids.length > 0) {
    if (!ticketContext?.categoryId || !rule.filter_category_ids.includes(ticketContext.categoryId)) {
      return false;
    }
  }

  if (rule.filter_ticket_origins.length > 0) {
    const normalizedOrigin =
      typeof ticketContext?.ticketOrigin === 'string' ? ticketContext.ticketOrigin.trim().toLowerCase() : '';
    if (!normalizedOrigin) {
      return false;
    }
    const allowedOrigins = rule.filter_ticket_origins.map((origin) => origin.trim().toLowerCase());
    if (!allowedOrigins.includes(normalizedOrigin)) {
      return false;
    }
  }

  return true;
}

export interface ResolvedRecipient {
  userId: string;
  email: string;
  displayName: string;
}

/**
 * A plain address that is not an Alga principal (not an active internal user,
 * contact or client location). It has no principal, so the ticket-read check
 * cannot be applied; it must never be passed to the visibility filter.
 */
export interface AddressRecipient {
  email: string;
}

export interface BoardNotificationAudience {
  /** Principals (union of emailUsers and inAppUsers): pass through `filterRecipientsWhoCanReadTicket` before sending. */
  users: ResolvedRecipient[];
  /** Non-principals (alias of emailAddresses): email only, never visibility-filtered, never in-app. */
  addresses: AddressRecipient[];
  /** Principals from matching rules with `deliver_email = true`. */
  emailUsers: ResolvedRecipient[];
  /** Principals from matching rules with `deliver_in_app = true`. */
  inAppUsers: ResolvedRecipient[];
  /** Non-principal addresses from matching rules with `deliver_email = true`. */
  emailAddresses: AddressRecipient[];
  /** Provider-agnostic chat channels from all matching rules, deduped by provider + channelId. */
  chatChannels: ChatChannelDestination[];
}

/** Columns every rule-row read selects; hydrateRules expects all of them. */
const RULE_COLUMNS = [
  'rule_id',
  'board_id',
  'notify_on_create',
  'notify_on_unassigned_client_reply',
  'notify_on_customer_reply',
  'only_when_unassigned',
  'exclude_automated_alerts',
  'filter_priority_ids',
  'filter_category_ids',
  'filter_ticket_origins',
  'deliver_email',
  'deliver_in_app',
  'unassigned_escalation_minutes',
  'escalation_repeat_minutes',
  'escalation_max_reminders',
  'is_enabled',
] as const;

interface RawRuleRow {
  rule_id: string;
  board_id: string;
  notify_on_create: boolean;
  notify_on_unassigned_client_reply: boolean;
  notify_on_customer_reply?: boolean;
  only_when_unassigned?: boolean;
  exclude_automated_alerts?: boolean;
  filter_priority_ids?: unknown;
  filter_category_ids?: unknown;
  filter_ticket_origins?: unknown;
  deliver_email?: boolean | null;
  deliver_in_app?: boolean | null;
  unassigned_escalation_minutes?: number | string | null;
  escalation_repeat_minutes?: number | string | null;
  escalation_max_reminders?: number | string | null;
  is_enabled: boolean;
}

function parseStringArrayJsonb(value: unknown): string[] {
  let candidate: unknown = value;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed) {
      return [];
    }
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(candidate)) {
    return [];
  }
  return candidate.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function toNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

async function hydrateRules(
  conn: Conn,
  tenant: string,
  ruleRows: RawRuleRow[]
): Promise<BoardNotificationRule[]> {
  if (ruleRows.length === 0) {
    return [];
  }
  const db = tenantDb(conn, tenant);
  const ruleIds = ruleRows.map((row) => row.rule_id);
  const [statusRows, recipientRows] = await Promise.all([
    db.table('board_notification_rule_statuses').select('rule_id', 'status_id').whereIn('rule_id', ruleIds),
    db
      .table('board_notification_rule_recipients')
      .select(
        'rule_id',
        'recipient_type',
        'user_id',
        'team_id',
        'email',
        'channel_provider',
        'channel_external_id',
        'channel_container_id',
        'channel_display_name'
      )
      .whereIn('rule_id', ruleIds),
  ]);

  return ruleRows.map((row) => ({
    rule_id: row.rule_id,
    board_id: row.board_id,
    notify_on_create: Boolean(row.notify_on_create),
    notify_on_unassigned_client_reply: Boolean(row.notify_on_unassigned_client_reply),
    notify_on_customer_reply: Boolean(row.notify_on_customer_reply),
    only_when_unassigned: Boolean(row.only_when_unassigned),
    exclude_automated_alerts: Boolean(row.exclude_automated_alerts),
    filter_priority_ids: parseStringArrayJsonb(row.filter_priority_ids),
    filter_category_ids: parseStringArrayJsonb(row.filter_category_ids),
    filter_ticket_origins: parseStringArrayJsonb(row.filter_ticket_origins),
    deliver_email: row.deliver_email === undefined || row.deliver_email === null ? true : Boolean(row.deliver_email),
    deliver_in_app: row.deliver_in_app === undefined || row.deliver_in_app === null ? true : Boolean(row.deliver_in_app),
    unassigned_escalation_minutes: toNullableInt(row.unassigned_escalation_minutes),
    escalation_repeat_minutes: toNullableInt(row.escalation_repeat_minutes),
    escalation_max_reminders: toNullableInt(row.escalation_max_reminders) ?? DEFAULT_ESCALATION_MAX_REMINDERS,
    is_enabled: Boolean(row.is_enabled),
    status_ids: statusRows.filter((s: any) => s.rule_id === row.rule_id).map((s: any) => s.status_id as string),
    user_ids: recipientRows
      .filter((r: any) => r.rule_id === row.rule_id && r.recipient_type === 'user' && r.user_id)
      .map((r: any) => r.user_id as string),
    team_ids: recipientRows
      .filter((r: any) => r.rule_id === row.rule_id && r.recipient_type === 'team' && r.team_id)
      .map((r: any) => r.team_id as string),
    email_addresses: recipientRows
      .filter((r: any) => r.rule_id === row.rule_id && r.recipient_type === 'email' && r.email)
      .map((r: any) => r.email as string),
    chat_channels: recipientRows
      .filter(
        (r: any) =>
          r.rule_id === row.rule_id &&
          r.recipient_type === 'chat_channel' &&
          r.channel_provider &&
          r.channel_external_id
      )
      .map((r: any): ChatChannelDestination => ({
        provider: String(r.channel_provider),
        channelId: String(r.channel_external_id),
        containerId: r.channel_container_id ? String(r.channel_container_id) : null,
        displayName: r.channel_display_name ? String(r.channel_display_name) : null,
      })),
  }));
}

/** All rules (enabled or not) for a board, for the settings editor. */
export async function loadBoardNotificationRules(
  conn: Conn,
  tenant: string,
  boardId: string
): Promise<BoardNotificationRule[]> {
  const rows = await tenantDb(conn, tenant)
    .table('board_notification_rules')
    .select(...RULE_COLUMNS)
    .where({ board_id: boardId })
    .orderBy('created_at', 'asc')
    .orderBy('rule_id', 'asc');
  return hydrateRules(conn, tenant, rows);
}

/**
 * All enabled rules for a tenant that configure an unassigned escalation threshold,
 * hydrated in a single batched pass.
 */
export async function loadEnabledUnassignedEscalationRules(
  conn: Conn,
  tenant: string
): Promise<BoardNotificationRule[]> {
  const rows = await tenantDb(conn, tenant)
    .table('board_notification_rules')
    .select(...RULE_COLUMNS)
    .where({ is_enabled: true })
    .whereNotNull('unassigned_escalation_minutes')
    .orderBy('board_id', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('rule_id', 'asc');
  return hydrateRules(conn, tenant, rows);
}

/**
 * Enabled rules that fire for the trigger and pass the optional ticket context filters.
 * - created: rules on the board with `notify_on_create`.
 * - status_entered: rules naming the status, whose board is the status's board
 *   (statuses are board-owned, so the status alone identifies the board).
 * - client_reply_unassigned: rules on the board with
 *   `notify_on_unassigned_client_reply`. Whether the reply is a client one and
 *   the ticket is unassigned is decided by the caller, not here.
 * - customer_reply: rules on the board with `notify_on_customer_reply`.
 * - unassigned_escalation: rules on the board with `unassigned_escalation_minutes IS NOT NULL`.
 */
export async function loadMatchingRules(
  conn: Conn,
  tenant: string,
  trigger: BoardNotificationTrigger,
  ticketContext?: BoardNotificationTicketContext
): Promise<BoardNotificationRule[]> {
  const db = tenantDb(conn, tenant);
  let rows: RawRuleRow[] = [];

  if (trigger.kind === 'created') {
    rows = await db
      .table('board_notification_rules')
      .select(...RULE_COLUMNS)
      .where({ board_id: trigger.boardId, notify_on_create: true, is_enabled: true })
      .orderBy('created_at', 'asc')
      .orderBy('rule_id', 'asc');
  } else if (trigger.kind === 'client_reply_unassigned') {
    rows = await db
      .table('board_notification_rules')
      .select(...RULE_COLUMNS)
      .where({ board_id: trigger.boardId, notify_on_unassigned_client_reply: true, is_enabled: true })
      .orderBy('created_at', 'asc')
      .orderBy('rule_id', 'asc');
  } else if (trigger.kind === 'customer_reply') {
    rows = await db
      .table('board_notification_rules')
      .select(...RULE_COLUMNS)
      .where({ board_id: trigger.boardId, notify_on_customer_reply: true, is_enabled: true })
      .orderBy('created_at', 'asc')
      .orderBy('rule_id', 'asc');
  } else if (trigger.kind === 'unassigned_escalation') {
    rows = await db
      .table('board_notification_rules')
      .select(...RULE_COLUMNS)
      .where({ board_id: trigger.boardId, is_enabled: true })
      .whereNotNull('unassigned_escalation_minutes')
      .orderBy('created_at', 'asc')
      .orderBy('rule_id', 'asc');
  } else {
    const status = await db.table('statuses').select('board_id').where({ status_id: trigger.statusId }).first();
    if (!status?.board_id) {
      return [];
    }
    const ruleIds = await db
      .table('board_notification_rule_statuses')
      .where({ status_id: trigger.statusId })
      .pluck('rule_id');
    if (ruleIds.length === 0) {
      return [];
    }
    rows = await db
      .table('board_notification_rules')
      .select(...RULE_COLUMNS)
      .whereIn('rule_id', ruleIds)
      .where({ board_id: status.board_id, is_enabled: true })
      .orderBy('created_at', 'asc')
      .orderBy('rule_id', 'asc');
  }

  const hydrated = await hydrateRules(conn, tenant, rows);
  return hydrated.filter((rule) => matchesBoardNotificationRuleFilters(rule, ticketContext));
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1);
}

function toDisplayName(row: { first_name?: string | null; last_name?: string | null; email: string }): string {
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
  return name || row.email;
}

/**
 * Union of directly named users and the live members of named teams. Keeps
 * active internal users with an email, deduped by user id.
 */
export async function expandRuleRecipients(
  conn: Conn,
  tenant: string,
  rules: BoardNotificationRule[]
): Promise<ResolvedRecipient[]> {
  const db = tenantDb(conn, tenant);
  const userIds = new Set<string>();
  const teamIds = new Set<string>();
  for (const rule of rules) {
    rule.user_ids.forEach((id) => userIds.add(id));
    rule.team_ids.forEach((id) => teamIds.add(id));
  }

  if (teamIds.size > 0) {
    const memberIds = await db
      .table('team_members')
      .whereIn('team_id', Array.from(teamIds))
      .pluck('user_id');
    memberIds.forEach((id: string) => userIds.add(id));
  }

  if (userIds.size === 0) {
    return [];
  }

  const users = await db
    .table('users')
    .select('user_id', 'email', 'first_name', 'last_name')
    .whereIn('user_id', Array.from(userIds))
    .where({ is_inactive: false, user_type: 'internal' })
    .whereNotNull('email')
    .where('email', '<>', '');

  const seen = new Set<string>();
  const recipients: ResolvedRecipient[] = [];
  for (const user of users) {
    if (seen.has(user.user_id)) continue;
    seen.add(user.user_id);
    recipients.push({ userId: user.user_id, email: user.email, displayName: toDisplayName(user) });
  }
  return recipients;
}

function collectDedupedChatChannels(rules: BoardNotificationRule[]): ChatChannelDestination[] {
  const byKey = new Map<string, ChatChannelDestination>();
  for (const rule of rules) {
    for (const channel of rule.chat_channels) {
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
  }
  return Array.from(byKey.values());
}

/**
 * Filter plain non-principal email addresses against contacts, client locations,
 * client-mapped email domains, and connected inbound mailboxes (plan D4).
 */
async function filterSafeNonPrincipalAddresses(
  conn: Conn,
  tenant: string,
  remaining: string[],
  boardsByAddress: Map<string, Set<string>>
): Promise<AddressRecipient[]> {
  if (remaining.length === 0) {
    return [];
  }

  const db = tenantDb(conn, tenant);
  const contactAddresses = new Set<string>();
  const clientDomains = new Set<string>();
  const inboundMailboxes = new Set<string>();

  const remainingDomains = Array.from(new Set(remaining.map(domainOf)));
  // LEVERAGE: pattern principal-address-classification — contact / location lookup.
  const [contactRows, additionalRows, locationRows, domainRows, mailboxRows] = await Promise.all([
    db.table('contacts').select('email').whereRaw('lower(email) = ANY(?)', [remaining]),
    db.table('contact_additional_email_addresses').select('email_address').whereRaw('lower(email_address) = ANY(?)', [remaining]),
    db.table('client_locations').select('email').whereRaw('lower(email) = ANY(?)', [remaining]),
    db.table('client_inbound_email_domains').select('domain').whereRaw('lower(domain) = ANY(?)', [remainingDomains]),
    db.table('email_providers').select('mailbox').whereRaw('lower(mailbox) = ANY(?)', [remaining]),
  ]);
  for (const row of contactRows) contactAddresses.add(String(row.email).toLowerCase());
  for (const row of additionalRows) contactAddresses.add(String(row.email_address).toLowerCase());
  for (const row of locationRows) contactAddresses.add(String(row.email).toLowerCase());
  for (const row of domainRows) clientDomains.add(String(row.domain).toLowerCase());
  for (const row of mailboxRows) inboundMailboxes.add(String(row.mailbox).toLowerCase());

  const addresses: AddressRecipient[] = [];
  for (const address of remaining) {
    const boardIds = () => Array.from(boardsByAddress.get(address) ?? []);
    // The address itself is deliberately not logged; the board is enough to find the rule.
    if (contactAddresses.has(address)) {
      logger.warn('[BoardNotificationRules] Dropped rule address that matches a client contact or location', {
        tenant,
        boardIds: boardIds(),
      });
      continue;
    }
    if (clientDomains.has(domainOf(address))) {
      logger.warn('[BoardNotificationRules] Dropped rule address on a client-mapped email domain', {
        tenant,
        boardIds: boardIds(),
      });
      continue;
    }
    if (inboundMailboxes.has(address)) {
      logger.warn('[BoardNotificationRules] Dropped rule address that is a connected inbound mailbox', {
        tenant,
        boardIds: boardIds(),
      });
      continue;
    }
    addresses.push({ email: address });
  }
  return addresses;
}

/**
 * Resolve the audience for a specific set of hydrated board notification rules,
 * partitioned by delivery channel and deduped across the supplied rules,
 * minus `excludeUserIds`.
 *
 * Callers that evaluate rules individually (such as the unassigned escalation
 * sweep, where each rule has its own threshold and repeat schedule) pass `[rule]`
 * so recipients are never leaked across rules that are not due.
 */
export async function resolveBoardNotificationAudienceForRules(
  conn: Conn,
  tenant: string,
  rules: BoardNotificationRule[],
  options: {
    excludeUserIds?: Iterable<string | null | undefined>;
  } = {}
): Promise<BoardNotificationAudience> {
  if (rules.length === 0) {
    return {
      users: [],
      addresses: [],
      emailUsers: [],
      inAppUsers: [],
      emailAddresses: [],
      chatChannels: [],
    };
  }

  const excluded = new Set<string>();
  for (const id of options.excludeUserIds ?? []) {
    if (id) excluded.add(id);
  }

  const chatChannels = collectDedupedChatChannels(rules);

  const emailRules = rules.filter((rule) => rule.deliver_email);
  const inAppRules = rules.filter((rule) => rule.deliver_in_app);

  // Batch team membership expansion across all email and in-app rules.
  const allTeamIds = new Set<string>();
  for (const rule of emailRules) {
    for (const teamId of rule.team_ids) allTeamIds.add(teamId);
  }
  for (const rule of inAppRules) {
    for (const teamId of rule.team_ids) allTeamIds.add(teamId);
  }

  const db = tenantDb(conn, tenant);
  const membersByTeam = new Map<string, string[]>();
  if (allTeamIds.size > 0) {
    const teamMemberRows = await db
      .table('team_members')
      .select('team_id', 'user_id')
      .whereIn('team_id', Array.from(allTeamIds));
    for (const row of teamMemberRows as Array<{ team_id: string; user_id: string }>) {
      const members = membersByTeam.get(row.team_id);
      if (members) {
        members.push(row.user_id);
      } else {
        membersByTeam.set(row.team_id, [row.user_id]);
      }
    }
  }

  const collectCandidateUserIds = (subset: BoardNotificationRule[]): Set<string> => {
    const ids = new Set<string>();
    for (const rule of subset) {
      for (const userId of rule.user_ids) ids.add(userId);
      for (const teamId of rule.team_ids) {
        for (const memberId of membersByTeam.get(teamId) ?? []) {
          ids.add(memberId);
        }
      }
    }
    return ids;
  };

  const emailCandidateUserIds = collectCandidateUserIds(emailRules);
  const inAppCandidateUserIds = collectCandidateUserIds(inAppRules);
  const allCandidateUserIds = new Set<string>([...emailCandidateUserIds, ...inAppCandidateUserIds]);

  // Collect normalized email addresses per delivery bucket.
  const emailBoardsByAddress = new Map<string, Set<string>>();
  for (const rule of emailRules) {
    for (const raw of rule.email_addresses) {
      const address = normalizeBoardNotificationEmail(raw);
      if (!address) continue;
      if (!emailBoardsByAddress.has(address)) emailBoardsByAddress.set(address, new Set());
      emailBoardsByAddress.get(address)!.add(rule.board_id);
    }
  }

  const inAppAddressCandidates = new Set<string>();
  for (const rule of inAppRules) {
    for (const raw of rule.email_addresses) {
      const address = normalizeBoardNotificationEmail(raw);
      if (!address) continue;
      inAppAddressCandidates.add(address);
    }
  }

  const allAddressCandidates = Array.from(
    new Set<string>([...emailBoardsByAddress.keys(), ...inAppAddressCandidates])
  );

  // Batch active-internal-user lookups by user_id and by lower(email) in parallel.
  const [userRowsById, userRowsByEmail] = await Promise.all([
    allCandidateUserIds.size > 0
      ? db
          .table('users')
          .select('user_id', 'email', 'first_name', 'last_name')
          .whereIn('user_id', Array.from(allCandidateUserIds))
          .where({ is_inactive: false, user_type: 'internal' })
          .whereNotNull('email')
          .where('email', '<>', '')
      : Promise.resolve([]),
    allAddressCandidates.length > 0
      ? // LEVERAGE: pattern principal-address-classification — classifies an address as
        // internal user, contact or unknown; the inbound sender resolution in
        // processInboundEmailInApp.ts does the same. Not extracted here.
        db
          .table('users')
          .select('user_id', 'email', 'first_name', 'last_name')
          .whereRaw('lower(email) = ANY(?)', [allAddressCandidates])
          .where({ is_inactive: false, user_type: 'internal' })
      : Promise.resolve([]),
  ]);

  const userById = new Map<string, ResolvedRecipient>();
  for (const user of userRowsById as Array<{ user_id: string; email: string; first_name?: string | null; last_name?: string | null }>) {
    if (!userById.has(user.user_id)) {
      userById.set(user.user_id, {
        userId: user.user_id,
        email: user.email,
        displayName: toDisplayName(user),
      });
    }
  }

  const userByLowerEmail = new Map<string, ResolvedRecipient>();
  for (const user of userRowsByEmail as Array<{ user_id: string; email: string; first_name?: string | null; last_name?: string | null }>) {
    const key = String(user.email).toLowerCase();
    if (!userByLowerEmail.has(key)) {
      userByLowerEmail.set(key, {
        userId: user.user_id,
        email: user.email,
        displayName: toDisplayName(user),
      });
    }
  }

  const buildUsersForBucket = (candidateIds: Set<string>, addressCandidates: Iterable<string>): ResolvedRecipient[] => {
    const seen = new Set<string>();
    const list: ResolvedRecipient[] = [];
    for (const userId of candidateIds) {
      const recipient = userById.get(userId);
      if (!recipient || excluded.has(recipient.userId) || seen.has(recipient.userId)) continue;
      seen.add(recipient.userId);
      list.push(recipient);
    }
    for (const address of addressCandidates) {
      const recipient = userByLowerEmail.get(address);
      if (!recipient || excluded.has(recipient.userId) || seen.has(recipient.userId)) continue;
      seen.add(recipient.userId);
      list.push(recipient);
    }
    return list;
  };

  const emailUsers = buildUsersForBucket(emailCandidateUserIds, emailBoardsByAddress.keys());
  const inAppUsers = buildUsersForBucket(inAppCandidateUserIds, inAppAddressCandidates);

  // Non-principal addresses come only from rules with deliver_email = true.
  // Any address matching an active internal user (even if excluded) is not a plain address.
  const remainingEmailAddresses = Array.from(emailBoardsByAddress.keys()).filter(
    (address) => !userByLowerEmail.has(address)
  );
  const emailAddresses = await filterSafeNonPrincipalAddresses(
    conn,
    tenant,
    remainingEmailAddresses,
    emailBoardsByAddress
  );

  // Backward-compatible union of all resolved principals.
  const seenUnion = new Set<string>();
  const users: ResolvedRecipient[] = [];
  for (const recipient of [...emailUsers, ...inAppUsers]) {
    if (seenUnion.has(recipient.userId)) continue;
    seenUnion.add(recipient.userId);
    users.push(recipient);
  }

  return {
    users,
    addresses: emailAddresses,
    emailUsers,
    inAppUsers,
    emailAddresses,
    chatChannels,
  };
}

/**
 * Resolve the audience of every rule matching the trigger (and optional ticket
 * context filters), partitioned by delivery channel and deduped across rules,
 * minus `excludeUserIds`.
 *
 * - `emailUsers` / `emailAddresses`: resolved from rules with `deliver_email = true`.
 * - `inAppUsers`: resolved from rules with `deliver_in_app = true`.
 * - `chatChannels`: collected from all matching rules regardless of email/in-app toggles.
 * - `users`: backward-compatible deduped union of `emailUsers` and `inAppUsers`.
 * - `addresses`: backward-compatible alias of `emailAddresses`.
 */
export async function resolveBoardNotificationAudience(
  conn: Conn,
  tenant: string,
  trigger: BoardNotificationTrigger,
  options: {
    excludeUserIds?: Iterable<string | null | undefined>;
    ticketContext?: BoardNotificationTicketContext;
  } = {}
): Promise<BoardNotificationAudience> {
  const rules = await loadMatchingRules(conn, tenant, trigger, options.ticketContext);
  return resolveBoardNotificationAudienceForRules(conn, tenant, rules, {
    excludeUserIds: options.excludeUserIds,
  });
}
