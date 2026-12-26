'use server'

import { auditLog, createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { isEnterprise } from '@alga-psa/core/features';
import logger from '@alga-psa/core/logger';
import { TICKET_ORIGINS } from '@alga-psa/types';
import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import {
  getChatChannelProvider,
  listChatChannelProviders,
  type ChatChannelDestination,
  type ChatChannelProviderListResult,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import {
  listCategoriesForBoard,
  listPrioritiesForBoard,
} from '@alga-psa/shared/lib/tickets/boardFieldRules';
import {
  BOARD_NOTIFICATION_EMAIL_MAX_LENGTH,
  loadBoardNotificationRules,
  normalizeBoardNotificationEmail,
  type BoardNotificationRule,
} from '@alga-psa/shared/lib/tickets/boardNotificationRules';
import { loadBoardDefaultWatcherUserIds } from '@alga-psa/shared/lib/tickets/boardDefaultWatchers';
import { BoardActionMessageError, boardActionErrorFrom, type BoardActionError } from './boardActionErrors';

/**
 * Per-board notification rules and default watchers.
 * See docs/plans/2026-10-06-board-notification-rules-plan.md §5.7 and
 * ee/docs/plans/2026-12-07-board-notifications-teams-channel-routing/PRD.md.
 */

export interface BoardNotificationRuleSettings {
  rule_id: string;
  notify_on_create: boolean;
  /** Fires when a client replies on a ticket this board owns that has no assignee. */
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
  status_ids: string[];
  user_ids: string[];
  team_ids: string[];
  /** Plain addresses (e.g. a distribution list); normalized, unique per rule. */
  email_addresses: string[];
  /** Provider-agnostic chat channel recipients. */
  chat_channels: ChatChannelDestination[];
  is_enabled: boolean;
}

export interface BoardNotificationSettings {
  rules: BoardNotificationRuleSettings[];
  default_watcher_user_ids: string[];
}

export interface BoardNotificationRuleInput {
  /** Reused when provided so rule identities stay stable across saves. */
  rule_id?: string;
  notify_on_create?: boolean;
  notify_on_unassigned_client_reply?: boolean;
  notify_on_customer_reply?: boolean;
  only_when_unassigned?: boolean;
  exclude_automated_alerts?: boolean;
  filter_priority_ids?: string[];
  filter_category_ids?: string[];
  filter_ticket_origins?: string[];
  deliver_email?: boolean;
  deliver_in_app?: boolean;
  unassigned_escalation_minutes?: number | null;
  escalation_repeat_minutes?: number | null;
  escalation_max_reminders?: number;
  status_ids?: string[];
  user_ids?: string[];
  team_ids?: string[];
  email_addresses?: string[];
  chat_channels?: ChatChannelDestination[];
  is_enabled?: boolean;
}

export interface SaveBoardNotificationSettingsInput {
  rules?: BoardNotificationRuleInput[];
  default_watcher_user_ids?: string[];
}

/** At most this many plain addresses per rule (plan D15). */
const MAX_EMAIL_ADDRESSES_PER_RULE = 25;
/** At most this many chat channel destinations per rule. */
const MAX_CHAT_CHANNELS_PER_RULE = 10;

const MIN_ESCALATION_MINUTES = 5;
const MAX_ESCALATION_MINUTES = 10080;
const MIN_ESCALATION_MAX_REMINDERS = 1;
const MAX_ESCALATION_MAX_REMINDERS = 20;
const DEFAULT_ESCALATION_MAX_REMINDERS = 3;

const VALID_TICKET_ORIGINS = new Set<string>(Object.values(TICKET_ORIGINS));

const AUDIT_OPERATION_EMAIL_RECIPIENTS = 'board_notification_email_recipients_changed';
const AUDIT_OPERATION_CHAT_CHANNELS = 'board_notification_chat_channels_changed';
const AUDIT_OPERATION_RULES_CHANGED = 'board_notification_rules_changed';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function dedupe(ids: string[] | undefined): string[] {
  return Array.from(new Set((ids ?? []).filter((id) => typeof id === 'string' && id.length > 0)));
}

function normalizeUuidFilterList(values: string[] | undefined, ruleNumber: number, label: string): string[] {
  const seen = new Set<string>();
  for (const raw of values ?? []) {
    if (typeof raw !== 'string' || !UUID_PATTERN.test(raw)) {
      throw new Error(`Notification rule ${ruleNumber} has an invalid ${label} filter`);
    }
    seen.add(raw);
  }
  return Array.from(seen);
}

function normalizeTicketOriginsFilter(values: string[] | undefined, ruleNumber: number): string[] {
  const seen = new Set<string>();
  for (const raw of values ?? []) {
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!normalized || !VALID_TICKET_ORIGINS.has(normalized)) {
      throw new Error(`Notification rule ${ruleNumber} has an invalid ticket origin filter`);
    }
    seen.add(normalized);
  }
  return Array.from(seen);
}

function normalizeOptionalEscalationMinutes(
  value: number | null | undefined,
  ruleNumber: number,
  fieldLabel: string
): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_ESCALATION_MINUTES ||
    value > MAX_ESCALATION_MINUTES
  ) {
    throw new Error(
      `Notification rule ${ruleNumber} ${fieldLabel} must be a whole number between ${MIN_ESCALATION_MINUTES} and ${MAX_ESCALATION_MINUTES}`
    );
  }
  return value;
}

function normalizeEscalationMaxReminders(value: number | undefined, ruleNumber: number): number {
  if (value === undefined) {
    return DEFAULT_ESCALATION_MAX_REMINDERS;
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_ESCALATION_MAX_REMINDERS ||
    value > MAX_ESCALATION_MAX_REMINDERS
  ) {
    throw new Error(
      `Notification rule ${ruleNumber} escalation max reminders must be a whole number between ${MIN_ESCALATION_MAX_REMINDERS} and ${MAX_ESCALATION_MAX_REMINDERS}`
    );
  }
  return value;
}

function normalizeOptionalChannelMeta(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeChatChannels(
  channels: ChatChannelDestination[] | undefined,
  ruleNumber: number
): ChatChannelDestination[] {
  const byKey = new Map<string, ChatChannelDestination>();
  for (const raw of channels ?? []) {
    const provider = typeof raw?.provider === 'string' ? raw.provider.trim() : '';
    const channelId = typeof raw?.channelId === 'string' ? raw.channelId.trim() : '';
    if (!provider || !channelId) {
      throw new Error(
        `Notification rule ${ruleNumber} has an invalid chat channel recipient (provider and channelId are required)`
      );
    }
    const key = `${provider}:${channelId}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        provider,
        channelId,
        containerId: normalizeOptionalChannelMeta(raw.containerId),
        displayName: normalizeOptionalChannelMeta(raw.displayName),
      });
    }
  }
  const normalized = Array.from(byKey.values());
  if (normalized.length > MAX_CHAT_CHANNELS_PER_RULE) {
    throw new Error(
      `Notification rule ${ruleNumber} can have at most ${MAX_CHAT_CHANNELS_PER_RULE} chat channels`
    );
  }
  return normalized;
}

interface ChatChannelProvidersSeamModule {
  ensureChatChannelProvidersRegistered?: () => Promise<void> | void;
  listChatChannelProvidersImpl?: (tenantId: string) => Promise<ChatChannelProviderListResult[]>;
}

async function loadEnterpriseChatChannelProvidersSeam(): Promise<ChatChannelProvidersSeamModule | null> {
  if (!isEnterprise) {
    return null;
  }
  try {
    return (await import(
      '@alga-psa/ee-stubs/lib/notifications/chatChannelProviders'
    )) as ChatChannelProvidersSeamModule;
  } catch (error) {
    logger.warn('[BoardNotificationActions] Failed to load chat channel provider seam', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function ensureEnterpriseChatChannelProvidersRegistered(): Promise<void> {
  const seam = await loadEnterpriseChatChannelProvidersSeam();
  if (typeof seam?.ensureChatChannelProvidersRegistered === 'function') {
    try {
      await seam.ensureChatChannelProvidersRegistered();
    } catch {
      // Inert/unavailable seam must not crash validation; provider registry lookup handles availability.
    }
  }
}

function toSettingsRule(rule: BoardNotificationRule): BoardNotificationRuleSettings {
  return {
    rule_id: rule.rule_id,
    notify_on_create: rule.notify_on_create,
    notify_on_unassigned_client_reply: rule.notify_on_unassigned_client_reply,
    notify_on_customer_reply: rule.notify_on_customer_reply,
    only_when_unassigned: rule.only_when_unassigned,
    exclude_automated_alerts: rule.exclude_automated_alerts,
    filter_priority_ids: rule.filter_priority_ids,
    filter_category_ids: rule.filter_category_ids,
    filter_ticket_origins: rule.filter_ticket_origins,
    deliver_email: rule.deliver_email,
    deliver_in_app: rule.deliver_in_app,
    unassigned_escalation_minutes: rule.unassigned_escalation_minutes,
    escalation_repeat_minutes: rule.escalation_repeat_minutes,
    escalation_max_reminders: rule.escalation_max_reminders,
    status_ids: rule.status_ids,
    user_ids: rule.user_ids,
    team_ids: rule.team_ids,
    email_addresses: rule.email_addresses,
    chat_channels: rule.chat_channels,
    is_enabled: rule.is_enabled,
  };
}

type AddressGuardKind = 'user' | 'contact' | 'clientDomain' | 'inboundMailbox';

const ADDRESS_GUARD_MESSAGES: Record<AddressGuardKind, { key: string; text: (rule: number, address: string) => string }> = {
  user: {
    key: 'features/tickets:errors.board.notificationEmailIsUser',
    text: (rule, address) =>
      `Notification rule ${rule}: ${address} is an Alga user's email address. Choose the user instead.`,
  },
  contact: {
    key: 'features/tickets:errors.board.notificationEmailIsContact',
    text: (rule, address) =>
      `Notification rule ${rule}: ${address} belongs to a client contact or location and cannot be a recipient.`,
  },
  clientDomain: {
    key: 'features/tickets:errors.board.notificationEmailClientDomain',
    text: (rule, address) =>
      `Notification rule ${rule}: ${address} is on a client's email domain and cannot be a recipient.`,
  },
  inboundMailbox: {
    key: 'features/tickets:errors.board.notificationEmailInboundMailbox',
    text: (rule, address) =>
      `Notification rule ${rule}: ${address} is a connected inbound mailbox and cannot be a recipient.`,
  },
};

function addressGuardError(kind: AddressGuardKind, rule: number, address: string): BoardActionMessageError {
  const guard = ADDRESS_GUARD_MESSAGES[kind];
  return new BoardActionMessageError(guard.text(rule, address), guard.key, { rule, address });
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1);
}

/**
 * Plan D5 (b)-(e). One batched query per guard, run inside the save transaction. Every address in
 * the payload is checked, including ones already stored on the board: a user, contact or mailbox
 * that appeared after the address was saved must not stay valid just because it was.
 */
async function assertEmailRecipientsAllowed(
  trx: Knex.Transaction,
  tenant: string,
  rules: Array<{ email_addresses: string[] }>
): Promise<void> {
  const ruleNumberByAddress = new Map<string, number>();
  rules.forEach((rule, index) => {
    for (const address of rule.email_addresses) {
      if (!ruleNumberByAddress.has(address)) ruleNumberByAddress.set(address, index + 1);
    }
  });
  const addresses = Array.from(ruleNumberByAddress.keys());
  if (addresses.length === 0) return;
  const scoped = tenantDb(trx, tenant);
  const fail = (kind: AddressGuardKind, address: string): never => {
    throw addressGuardError(kind, ruleNumberByAddress.get(address) ?? 1, address);
  };

  // (b) An active internal user's email: choose the user so the read check applies.
  const userRows = await scoped
    .table('users')
    .where({ user_type: 'internal', is_inactive: false })
    .whereRaw('lower(email) = ANY(?)', [addresses])
    .select('email');
  for (const row of userRows) fail('user', String(row.email).toLowerCase());

  // (c) A client contact's (primary or additional) or a client location's email.
  const contactRows = await trx.raw(
    `SELECT lower(email) AS email FROM contacts WHERE tenant = ? AND lower(email) = ANY(?)
     UNION
     SELECT lower(email_address) FROM contact_additional_email_addresses WHERE tenant = ? AND lower(email_address) = ANY(?)
     UNION
     SELECT lower(email) FROM client_locations WHERE tenant = ? AND lower(email) = ANY(?)`,
    [tenant, addresses, tenant, addresses, tenant, addresses]
  );
  for (const row of contactRows.rows as Array<{ email: string }>) fail('contact', row.email);

  // (d) An address on a domain mapped to a client (a board serves many clients).
  const domains = Array.from(new Set(addresses.map(domainOf)));
  const domainRows = await scoped
    .table('client_inbound_email_domains')
    .whereRaw('lower(domain) = ANY(?)', [domains])
    .select('domain');
  const clientDomains = new Set(domainRows.map((row: { domain: string }) => String(row.domain).toLowerCase()));
  if (clientDomains.size > 0) {
    const offender = addresses.find((address) => clientDomains.has(domainOf(address)));
    if (offender) fail('clientDomain', offender);
  }

  // (e) A connected inbound mailbox: sending to it would loop the notification back in.
  const mailboxRows = await scoped
    .table('email_providers')
    .whereRaw('lower(mailbox) = ANY(?)', [addresses])
    .select('mailbox');
  for (const row of mailboxRows) fail('inboundMailbox', String(row.mailbox).toLowerCase());
}

function diffAddresses(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const previous = new Set(before);
  const next = new Set(after);
  return {
    added: after.filter((address) => !previous.has(address)).sort(),
    removed: before.filter((address) => !next.has(address)).sort(),
  };
}

function chatChannelKey(channel: ChatChannelDestination): string {
  return `${channel.provider}:${channel.channelId}`;
}

function diffChatChannels(
  before: ChatChannelDestination[],
  after: ChatChannelDestination[]
): { added: ChatChannelDestination[]; removed: ChatChannelDestination[] } {
  const previousByKey = new Map(before.map((ch) => [chatChannelKey(ch), ch]));
  const nextByKey = new Map(after.map((ch) => [chatChannelKey(ch), ch]));
  return {
    added: after
      .filter((ch) => !previousByKey.has(chatChannelKey(ch)))
      .sort((a, b) => chatChannelKey(a).localeCompare(chatChannelKey(b))),
    removed: before
      .filter((ch) => !nextByKey.has(chatChannelKey(ch)))
      .sort((a, b) => chatChannelKey(a).localeCompare(chatChannelKey(b))),
  };
}

interface AuditedRuleConfigSnapshot {
  is_enabled: boolean;
  notify_on_create: boolean;
  notify_on_unassigned_client_reply: boolean;
  notify_on_customer_reply: boolean;
  status_ids: string[];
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
}

function toRuleConfigSnapshot(rule: {
  is_enabled: boolean;
  notify_on_create: boolean;
  notify_on_unassigned_client_reply: boolean;
  notify_on_customer_reply: boolean;
  status_ids: string[];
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
}): AuditedRuleConfigSnapshot {
  return {
    is_enabled: rule.is_enabled,
    notify_on_create: rule.notify_on_create,
    notify_on_unassigned_client_reply: rule.notify_on_unassigned_client_reply,
    notify_on_customer_reply: rule.notify_on_customer_reply,
    status_ids: [...rule.status_ids].sort(),
    only_when_unassigned: rule.only_when_unassigned,
    exclude_automated_alerts: rule.exclude_automated_alerts,
    filter_priority_ids: [...rule.filter_priority_ids].sort(),
    filter_category_ids: [...rule.filter_category_ids].sort(),
    filter_ticket_origins: [...rule.filter_ticket_origins].sort(),
    deliver_email: rule.deliver_email,
    deliver_in_app: rule.deliver_in_app,
    unassigned_escalation_minutes: rule.unassigned_escalation_minutes,
    escalation_repeat_minutes: rule.escalation_repeat_minutes,
    escalation_max_reminders: rule.escalation_max_reminders,
  };
}

export const getBoardNotificationSettings = withAuth(
  async (user, { tenant }, boardId: string): Promise<BoardNotificationSettings | BoardActionError> => {
    try {
      const { knex: db } = await createTenantKnex();
      if (!(await hasPermission(user, 'ticket_settings', 'read', db))) {
        throw new Error('Permission denied: Cannot read ticket settings');
      }

      const [rules, defaultWatcherUserIds] = await Promise.all([
        loadBoardNotificationRules(db, tenant, boardId),
        loadBoardDefaultWatcherUserIds(db, tenant, boardId),
      ]);
      return { rules: rules.map(toSettingsRule), default_watcher_user_ids: defaultWatcherUserIds };
    } catch (error) {
      const expected = boardActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

export const listAvailableChatNotificationChannelsAction = withAuth(
  async (user, { tenant }): Promise<ChatChannelProviderListResult[] | BoardActionError> => {
    try {
      const { knex: db } = await createTenantKnex();
      if (!(await hasPermission(user, 'ticket_settings', 'read', db))) {
        throw new Error('Permission denied: Cannot read ticket settings');
      }

      if (!isEnterprise) {
        return [];
      }

      const seam = await loadEnterpriseChatChannelProvidersSeam();
      if (!seam) {
        return [];
      }

      if (typeof seam.listChatChannelProvidersImpl === 'function') {
        return await seam.listChatChannelProvidersImpl(tenant);
      }

      if (typeof seam.ensureChatChannelProvidersRegistered !== 'function') {
        return [];
      }

      await seam.ensureChatChannelProvidersRegistered();

      const providers = listChatChannelProviders();
      if (providers.length === 0) {
        return [];
      }

      return await Promise.all(
        providers.map(async (provider): Promise<ChatChannelProviderListResult> => {
          try {
            return await provider.listChannels(tenant);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.warn('[BoardNotificationActions] Chat channel provider failed to list channels', {
              provider: provider.id,
              tenant,
              error: message,
            });
            return {
              provider: provider.id,
              displayName: provider.displayName,
              configured: false,
              available: false,
              channels: [],
              remediationHint: {
                code: 'provider_error',
                message,
              },
            };
          }
        })
      );
    } catch (error) {
      const expected = boardActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

export const saveBoardNotificationSettings = withAuth(
  async (
    user,
    { tenant },
    boardId: string,
    input: SaveBoardNotificationSettingsInput
  ): Promise<BoardNotificationSettings | BoardActionError> => {
    try {
      const { knex: db } = await createTenantKnex();
      if (!(await hasPermission(user, 'ticket_settings', 'update', db))) {
        throw new Error('Permission denied: Cannot update ticket settings');
      }

      // Normalize and validate everything that needs no database first.
      const rules = (input?.rules ?? []).map((rule, index) => {
        const ruleNumber = index + 1;
        const unassignedEscalationMinutes = normalizeOptionalEscalationMinutes(
          rule.unassigned_escalation_minutes,
          ruleNumber,
          'unassigned escalation minutes'
        );
        const escalationRepeatMinutes = normalizeOptionalEscalationMinutes(
          rule.escalation_repeat_minutes,
          ruleNumber,
          'escalation repeat minutes'
        );
        if (escalationRepeatMinutes !== null && unassignedEscalationMinutes === null) {
          throw new Error(
            `Notification rule ${ruleNumber} cannot set escalation repeat minutes without an unassigned escalation threshold`
          );
        }
        const escalationMaxReminders = normalizeEscalationMaxReminders(
          rule.escalation_max_reminders,
          ruleNumber
        );

        const normalized = {
          rule_id: rule.rule_id && UUID_PATTERN.test(rule.rule_id) ? rule.rule_id : uuidv4(),
          notify_on_create: Boolean(rule.notify_on_create),
          notify_on_unassigned_client_reply: Boolean(rule.notify_on_unassigned_client_reply),
          notify_on_customer_reply: Boolean(rule.notify_on_customer_reply),
          only_when_unassigned: Boolean(rule.only_when_unassigned),
          exclude_automated_alerts: Boolean(rule.exclude_automated_alerts),
          filter_priority_ids: normalizeUuidFilterList(rule.filter_priority_ids, ruleNumber, 'priority'),
          filter_category_ids: normalizeUuidFilterList(rule.filter_category_ids, ruleNumber, 'category'),
          filter_ticket_origins: normalizeTicketOriginsFilter(rule.filter_ticket_origins, ruleNumber),
          deliver_email: rule.deliver_email ?? true,
          deliver_in_app: rule.deliver_in_app ?? true,
          unassigned_escalation_minutes: unassignedEscalationMinutes,
          escalation_repeat_minutes: escalationRepeatMinutes,
          escalation_max_reminders: escalationMaxReminders,
          status_ids: dedupe(rule.status_ids),
          user_ids: dedupe(rule.user_ids),
          team_ids: dedupe(rule.team_ids),
          email_addresses: [] as string[],
          chat_channels: normalizeChatChannels(rule.chat_channels, ruleNumber),
          is_enabled: rule.is_enabled ?? true,
        };
        const seenAddresses = new Set<string>();
        for (const raw of rule.email_addresses ?? []) {
          const address = normalizeBoardNotificationEmail(raw);
          if (!address) {
            throw new BoardActionMessageError(
              `Notification rule ${ruleNumber} has an invalid email address (up to ${BOARD_NOTIFICATION_EMAIL_MAX_LENGTH} characters)`,
              'features/tickets:errors.board.notificationEmailInvalid',
              { rule: ruleNumber, address: String(raw), max: BOARD_NOTIFICATION_EMAIL_MAX_LENGTH }
            );
          }
          seenAddresses.add(address);
        }
        normalized.email_addresses = Array.from(seenAddresses);
        if (normalized.email_addresses.length > MAX_EMAIL_ADDRESSES_PER_RULE) {
          throw new BoardActionMessageError(
            `Notification rule ${ruleNumber} can have at most ${MAX_EMAIL_ADDRESSES_PER_RULE} email addresses`,
            'features/tickets:errors.board.notificationEmailLimit',
            { rule: ruleNumber, max: MAX_EMAIL_ADDRESSES_PER_RULE }
          );
        }
        if (
          !normalized.notify_on_create &&
          !normalized.notify_on_unassigned_client_reply &&
          !normalized.notify_on_customer_reply &&
          normalized.status_ids.length === 0 &&
          normalized.unassigned_escalation_minutes === null
        ) {
          throw new Error(
            `Notification rule ${ruleNumber} must fire on ticket creation, on a client reply to an unassigned ticket, or on at least one status, on a customer reply, or on an unassigned escalation`
          );
        }
        if (
          normalized.user_ids.length === 0 &&
          normalized.team_ids.length === 0 &&
          normalized.email_addresses.length === 0 &&
          normalized.chat_channels.length === 0
        ) {
          throw new BoardActionMessageError(
            `Notification rule ${ruleNumber} must notify at least one user, team or email address, or chat channel`,
            'features/tickets:errors.board.notificationRecipientRequired',
            { rule: ruleNumber }
          );
        }
        const hasUserOrTeamDelivery =
          (normalized.user_ids.length > 0 || normalized.team_ids.length > 0) &&
          (normalized.deliver_email || normalized.deliver_in_app);
        const hasEmailAddressDelivery =
          normalized.email_addresses.length > 0 && normalized.deliver_email;
        const hasChatChannelDelivery = normalized.chat_channels.length > 0;
        if (!hasUserOrTeamDelivery && !hasEmailAddressDelivery && !hasChatChannelDelivery) {
          throw new Error(
            `Notification rule ${ruleNumber} has no active delivery path for its configured recipients (enable email or in-app delivery, or add a chat channel)`
          );
        }
        return normalized;
      });

      if (rules.some((rule) => rule.chat_channels.length > 0)) {
        await ensureEnterpriseChatChannelProvidersRegistered();
        for (const [index, rule] of rules.entries()) {
          for (const channel of rule.chat_channels) {
            if (!getChatChannelProvider(channel.provider)) {
              throw new Error(
                `Notification rule ${index + 1} references an unavailable or unknown chat channel provider: ${channel.provider}`
              );
            }
          }
        }
      }

      const defaultWatcherUserIds = dedupe(input?.default_watcher_user_ids);

      return await withTransaction(db, async (trx: Knex.Transaction) => {
        const scoped = tenantDb(trx, tenant);

        const board = await scoped.table('boards').where({ board_id: boardId }).first();
        if (!board) {
          throw new Error('Board not found');
        }

        const statusIds = dedupe(rules.flatMap((rule) => rule.status_ids));
        if (statusIds.length > 0) {
          const found = await scoped
            .table('statuses')
            .where({ board_id: boardId, status_type: 'ticket' })
            .whereIn('status_id', statusIds)
            .pluck('status_id');
          const missing = statusIds.filter((id) => !found.includes(id));
          if (missing.length > 0) {
            throw new Error('Notification rule status must be a ticket status on this board');
          }
        }

        const filterPriorityIds = dedupe(rules.flatMap((rule) => rule.filter_priority_ids));
        if (filterPriorityIds.length > 0) {
          const allowedPriorityIds = new Set(
            (await listPrioritiesForBoard(trx, tenant, boardId, 'ticket')).map((p) => p.priority_id)
          );
          if (filterPriorityIds.some((id) => !allowedPriorityIds.has(id))) {
            throw new Error('Notification rule priority filter must reference a valid ticket priority for this board');
          }
        }

        const filterCategoryIds = dedupe(rules.flatMap((rule) => rule.filter_category_ids));
        if (filterCategoryIds.length > 0) {
          const allowedCategoryIds = new Set(
            (await listCategoriesForBoard(trx, tenant, boardId)).map((c) => c.category_id)
          );
          if (filterCategoryIds.some((id) => !allowedCategoryIds.has(id))) {
            throw new Error('Notification rule category filter must reference a category on this board');
          }
        }

        const userIds = dedupe([...rules.flatMap((rule) => rule.user_ids), ...defaultWatcherUserIds]);
        if (userIds.length > 0) {
          // Users already stored on this board (as a recipient or default watcher) stay valid
          // even after deactivation: those rows are kept and filtered out at send time, so a
          // board with a deactivated stored user must still save. Only newly chosen users
          // have to be active internal users.
          const storedIds = new Set<string>([
            ...(await scoped
              .table('board_notification_rule_recipients as r')
              .join('board_notification_rules as br', function () {
                this.on('br.tenant', 'r.tenant').andOn('br.rule_id', 'r.rule_id');
              })
              .where('br.board_id', boardId)
              .where('r.recipient_type', 'user')
              .whereIn('r.user_id', userIds)
              .pluck('r.user_id')),
            ...(await scoped
              .table('board_default_watchers')
              .where({ board_id: boardId })
              .whereIn('user_id', userIds)
              .pluck('user_id')),
          ]);
          const newIds = userIds.filter((id) => !storedIds.has(id));
          if (newIds.length > 0) {
            const found = await scoped
              .table('users')
              .where({ user_type: 'internal', is_inactive: false })
              .whereIn('user_id', newIds)
              .pluck('user_id');
            if (newIds.some((id) => !found.includes(id))) {
              throw new Error('Notification recipients and default watchers must be active internal users');
            }
          }
        }

        const teamIds = dedupe(rules.flatMap((rule) => rule.team_ids));
        if (teamIds.length > 0) {
          const found = await scoped.table('teams').whereIn('team_id', teamIds).pluck('team_id');
          if (teamIds.some((id) => !found.includes(id))) {
            throw new Error('Notification rule team not found');
          }
        }

        await assertEmailRecipientsAllowed(trx, tenant, rules);

        // Snapshot existing rules before replacement for audit diffs and created_by/created_at preservation.
        const [previousRules, existingRows] = await Promise.all([
          loadBoardNotificationRules(trx, tenant, boardId),
          scoped
            .table('board_notification_rules')
            .where({ board_id: boardId })
            .select('rule_id', 'created_by', 'created_at'),
        ]);
        const previousRulesById = new Map<string, BoardNotificationRule>(
          previousRules.map((rule) => [rule.rule_id, rule])
        );
        const existingById = new Map<string, { created_by: string | null; created_at: unknown }>(
          existingRows.map((row: any) => [row.rule_id as string, row])
        );

        // A rule id supplied by the caller that belongs to a different board must not be adopted.
        const foreignIds = rules
          .map((rule) => rule.rule_id)
          .filter((id) => !existingById.has(id));
        if (foreignIds.length > 0) {
          const taken = await scoped.table('board_notification_rules').whereIn('rule_id', foreignIds).pluck('rule_id');
          if (taken.length > 0) {
            throw new Error('Notification rule not found on this board');
          }
        }

        await scoped.table('board_notification_rules').where({ board_id: boardId }).delete();
        await scoped.table('board_default_watchers').where({ board_id: boardId }).delete();

        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        for (const [ruleIndex, rule] of rules.entries()) {
          const previous = existingById.get(rule.rule_id);
          await scoped.table('board_notification_rules').insert({
            tenant,
            rule_id: rule.rule_id,
            board_id: boardId,
            notify_on_create: rule.notify_on_create,
            notify_on_unassigned_client_reply: rule.notify_on_unassigned_client_reply,
            notify_on_customer_reply: rule.notify_on_customer_reply,
            only_when_unassigned: rule.only_when_unassigned,
            exclude_automated_alerts: rule.exclude_automated_alerts,
            filter_priority_ids: JSON.stringify(rule.filter_priority_ids),
            filter_category_ids: JSON.stringify(rule.filter_category_ids),
            filter_ticket_origins: JSON.stringify(rule.filter_ticket_origins),
            deliver_email: rule.deliver_email,
            deliver_in_app: rule.deliver_in_app,
            unassigned_escalation_minutes: rule.unassigned_escalation_minutes,
            escalation_repeat_minutes: rule.escalation_repeat_minutes,
            escalation_max_reminders: rule.escalation_max_reminders,
            is_enabled: rule.is_enabled,
            created_by: previous ? previous.created_by : user.user_id,
            // Rules list in created_at order; stagger new rules so input order is kept.
            created_at: previous ? previous.created_at : new Date(nowMs + ruleIndex).toISOString(),
            updated_at: now,
          });
          if (rule.status_ids.length > 0) {
            await scoped
              .table('board_notification_rule_statuses')
              .insert(rule.status_ids.map((status_id) => ({ tenant, rule_id: rule.rule_id, status_id })));
          }
          const recipientRows = [
            ...rule.user_ids.map((user_id) => ({
              tenant,
              rule_id: rule.rule_id,
              recipient_type: 'user',
              user_id,
              team_id: null,
              email: null,
              channel_provider: null,
              channel_external_id: null,
              channel_container_id: null,
              channel_display_name: null,
            })),
            ...rule.team_ids.map((team_id) => ({
              tenant,
              rule_id: rule.rule_id,
              recipient_type: 'team',
              user_id: null,
              team_id,
              email: null,
              channel_provider: null,
              channel_external_id: null,
              channel_container_id: null,
              channel_display_name: null,
            })),
            ...rule.email_addresses.map((email) => ({
              tenant,
              rule_id: rule.rule_id,
              recipient_type: 'email',
              user_id: null,
              team_id: null,
              email,
              channel_provider: null,
              channel_external_id: null,
              channel_container_id: null,
              channel_display_name: null,
            })),
            ...rule.chat_channels.map((channel) => ({
              tenant,
              rule_id: rule.rule_id,
              recipient_type: 'chat_channel',
              user_id: null,
              team_id: null,
              email: null,
              channel_provider: channel.provider,
              channel_external_id: channel.channelId,
              channel_container_id: channel.containerId ?? null,
              channel_display_name: channel.displayName ?? null,
            })),
          ];
          if (recipientRows.length > 0) {
            await scoped.table('board_notification_rule_recipients').insert(recipientRows);
          }
        }

        if (defaultWatcherUserIds.length > 0) {
          await scoped
            .table('board_default_watchers')
            .insert(defaultWatcherUserIds.map((user_id) => ({ tenant, board_id: boardId, user_id })));
        }

        const nextRuleIds = new Set(rules.map((rule) => rule.rule_id));

        // D10: one audit row per save that changes the board's addresses. The replace-on-save write
        // loses row history, and an address is the one setting that sends ticket data outside the
        // permission model. Rules are matched by id; a deleted rule counts all its addresses removed.
        const auditedEmailRules = [
          ...rules.map((rule) => ({
            rule_id: rule.rule_id,
            ...diffAddresses(previousRulesById.get(rule.rule_id)?.email_addresses ?? [], rule.email_addresses),
          })),
          ...previousRules
            .filter((prev) => !nextRuleIds.has(prev.rule_id))
            .map((prev) => ({ rule_id: prev.rule_id, ...diffAddresses(prev.email_addresses, []) })),
        ].filter((change) => change.added.length > 0 || change.removed.length > 0);
        if (auditedEmailRules.length > 0) {
          await auditLog(trx, {
            tenant: tenant,
            userId: user.user_id,
            operation: AUDIT_OPERATION_EMAIL_RECIPIENTS,
            tableName: 'board_notification_rule_recipients',
            recordId: boardId,
            changedData: { rules: auditedEmailRules },
            details: { board_id: boardId, board_name: board.board_name ?? null },
          });
        }

        // Audit row when chat_channel destinations are added or removed (including from deleted rules).
        const auditedChatChannelRules = [
          ...rules.map((rule) => ({
            rule_id: rule.rule_id,
            ...diffChatChannels(previousRulesById.get(rule.rule_id)?.chat_channels ?? [], rule.chat_channels),
          })),
          ...previousRules
            .filter((prev) => !nextRuleIds.has(prev.rule_id))
            .map((prev) => ({ rule_id: prev.rule_id, ...diffChatChannels(prev.chat_channels, []) })),
        ].filter((change) => change.added.length > 0 || change.removed.length > 0);
        if (auditedChatChannelRules.length > 0) {
          await auditLog(trx, {
            tenant: tenant,
            userId: user.user_id,
            operation: AUDIT_OPERATION_CHAT_CHANNELS,
            tableName: 'board_notification_rule_recipients',
            recordId: boardId,
            changedData: { rules: auditedChatChannelRules },
            details: { board_id: boardId, board_name: board.board_name ?? null },
          });
        }

        // Audit row when rule configuration (triggers, filters, delivery toggles, escalation settings) changes.
        const auditedRuleConfigs: Array<{
          rule_id: string;
          action: 'created' | 'updated' | 'deleted';
          before?: AuditedRuleConfigSnapshot;
          after?: AuditedRuleConfigSnapshot;
        }> = [];
        for (const rule of rules) {
          const prev = previousRulesById.get(rule.rule_id);
          const after = toRuleConfigSnapshot(rule);
          if (!prev) {
            auditedRuleConfigs.push({ rule_id: rule.rule_id, action: 'created', after });
          } else {
            const before = toRuleConfigSnapshot(prev);
            if (JSON.stringify(before) !== JSON.stringify(after)) {
              auditedRuleConfigs.push({ rule_id: rule.rule_id, action: 'updated', before, after });
            }
          }
        }
        for (const prev of previousRules) {
          if (!nextRuleIds.has(prev.rule_id)) {
            auditedRuleConfigs.push({
              rule_id: prev.rule_id,
              action: 'deleted',
              before: toRuleConfigSnapshot(prev),
            });
          }
        }
        if (auditedRuleConfigs.length > 0) {
          await auditLog(trx, {
            tenant: tenant,
            userId: user.user_id,
            operation: AUDIT_OPERATION_RULES_CHANGED,
            tableName: 'board_notification_rules',
            recordId: boardId,
            changedData: { rules: auditedRuleConfigs },
            details: { board_id: boardId, board_name: board.board_name ?? null },
          });
        }

        const [saved, watchers] = await Promise.all([
          loadBoardNotificationRules(trx, tenant, boardId),
          loadBoardDefaultWatcherUserIds(trx, tenant, boardId),
        ]);
        return { rules: saved.map(toSettingsRule), default_watcher_user_ids: watchers };
      });
    } catch (error) {
      const expected = boardActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);
