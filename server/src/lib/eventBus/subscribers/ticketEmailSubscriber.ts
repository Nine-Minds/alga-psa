import { mainStreamCommentSql, mainStreamThreadSql } from '@alga-psa/shared/lib/commentAudience';
import {
  readNotificationGate,
  type NotificationGate,
} from '@alga-psa/notifications/lib/ticketEmailNotificationGate';
import { readAssignedTeamId } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { getEventBus } from '../index';
import {
  EventType,
  BaseEvent,
  EventSchemas,
  TicketCreatedEvent,
  TicketUpdatedEvent,
  TicketClosedEvent,
  TicketAssignedEvent,
  TicketCommentAddedEvent
} from '@alga-psa/event-schemas';
import { sendEventEmail, resolveEventEmailLocale, SendEmailParams } from '../../notifications/sendEventEmail';
import {
  buildTicketEmailDetailBlocksFromRows,
  emptyTicketEmailDetailBlocks,
  fetchTicketEmailDetailRows,
  type TicketEmailDetailBlocks,
  type TicketDetailRows,
  type HourBlockMinutesResolver,
} from '../../notifications/ticketEmailDetailBlocks';
import { resolveCoManagedCommentStep, audienceRecipients, coManagedSendFields } from '../../notifications/coManagedCommentDelivery';
import { projectCoManagedNotificationSnapshot } from '@alga-psa/co-managed/sharedWorkProjection';
import { EventEmailRetryQueue } from '../../notifications/EventEmailRetryQueue';
import logger from '@alga-psa/core/logger';
import { displayAddressField, displayCountry } from '@alga-psa/core';
import { getConnection } from '../../db/db';
import { getSecret } from '../../utils/getSecret';
import { createTenantKnex } from '../../db';
import { formatBlockNoteContent } from '@alga-psa/formatting/blocknoteUtils';
import { getEmailEventChannel } from '@alga-psa/notifications';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { resolveTenantAppBase } from '@alga-psa/tenancy/server';
import {
  resolveBoardNotificationAudience,
  type AddressRecipient,
  type BoardNotificationTicketContext,
  type ResolvedRecipient,
} from '@alga-psa/shared/lib/tickets/boardNotificationRules';
import { getAllTicketAssignees } from '@alga-psa/shared/lib/tickets/ticketAssignees';
import { getAvailableHourBlockMinutes } from '@alga-psa/shared/billingClients/hourBlockService';
import { filterRecipientsWhoCanReadTicket, filterUserIdsWhoCanReadTicket } from '../../notifications/boardNotificationAudience';
import { buildTenantPortalSlug } from '@shared/utils/tenantSlug';
import { TenantEmailService } from '@alga-psa/email';
import {
  NotificationAccumulator,
  PendingNotification,
  AccumulatedTicketEvent,
  AccumulatedChange,
  RetryableAccumulatorError,
} from '../../notifications/NotificationAccumulator';
import { isValidEmail } from '@alga-psa/core';
import { getTenantDefaultLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import type { SupportedLocale } from '@alga-psa/core/i18n/config';
import { resolveTenantDefaultCountry } from '@alga-psa/tenancy/lib/tenantDefaultCountry';
import {
  countryDateFormat,
  SYSTEM_DATE_FORMAT,
  type CountryDateFormat,
} from '@alga-psa/core/i18n/countryDateFormat';
import { resolveEffectiveTimeZone } from '../../utils/workDate';
import { rewriteTicketImagesToCid, stripTicketImagesFromHtml } from './ticketCommentInlineImageEmail';
import { TICKET_CLOSE_EMAIL_LEDGER } from '@shared/lib/deliveryLedger';
import {
  buildTicketDescriptionEmailParts,
  resolveTicketRawDescription,
} from './ticketDescriptionEmail';
import {
  normalizeRecipientEmail,
  extractActiveWatcherEmails,
  sendOneEmailPerWatcher,
  resolveInternalWatcherEmails,
} from './watcherRecipients';
import { loadContactGroupRecipients, recordContactGroupNotified, sendContactGroupCopies } from './contactGroupRecipients';
import { readCommentClosesTicket, readCommentEmailRecipients } from '@shared/lib/tickets/commentEmailRecipients';
import { mailboxOwnerReplyReachedAddresses, readMailboxOwnerReply, type MailboxOwnerReplyMetadata } from '@shared/lib/tickets/mailboxOwnerReply';
import {
  NOTIFICATION_AUDIENCE_TOKEN_KEY,
  TICKET_FACTS_AUDIENCE,
  lazyAudience,
  readTicketCommentAudience,
  planTicketEnvelope,
  selectAudienceContent,
  recipientInScope,
  recipientRendering,
  type AudienceContent,
  type TicketNotificationRecipient,
  type TicketRendering,
} from '@shared/lib/notificationAudience';
import {
  projectTicketEmailContext,
  resolveTicketEmailTemplate,
  ticketEmailRecipientVariables,
} from '@alga-psa/notifications/lib/templateVariables/ticketEmailAudience';
import { optionalEmailData } from '../../notifications/optionalEmailData';
import { deliverUserMentionEmails, prefetchMentionRecipients, renderMentionComment } from '../../notifications/mentionEmailDelivery';
import { extractMentionUserIds, individualMentionIds } from '../../notifications/mentionRecipients';
import { readTicketNotificationActor, resolveTicketNotificationActorName } from '../../notifications/ticketNotificationContext';
import { resolveNotificationLinks } from '../../utils/notificationLinkResolver';
import { resolveTicketNoticeUrl } from '../../notifications/serviceRequestNoticeLink';
import { usableDisplayName } from '@alga-psa/shared/lib/ticketRequesterDisplay';
import type { CommentEmailRecipient, CommentEmailRecipients } from '@alga-psa/types';
import type { EmailAddress, EmailAttachment } from '../../../types/email.types';
import {
  INBOUND_OUTBOX_EVENT_TYPES,
  withInboundOutboxDelivery,
  newInboundDeliveryOwner,
} from '@alga-psa/shared/services/email/inboundEmailConsumerDedupe';

/**
 * One rendering of a ticket email: its context and, when it quotes a comment, that comment's
 * files. The two travel together so a recipient swapped to the client-safe rendering is sent the
 * client-visible resolution's attachments, never the internal one's.
 */
type TicketEmailRendering = {
  context: Record<string, unknown>;
  attachments?: EmailAttachment[];
  quotedComment?: SendEmailParams['quotedComment'];
};
/**
 * What a ticket email quotes, richest rendering first (`selectAudienceContent`). Every handler
 * says it for every send: a message that does not is never mailed to a seat technician.
 */
type TicketEmailAudience = ReadonlyArray<AudienceContent<TicketEmailRendering>>;
/**
 * `addressedAs` is who the send path addressed: `client` (requester contact, external watcher,
 * copied address) or `msp` (staff). A send names the internal template and the person; the
 * template, the variables and `recipient.isInternal` follow in `sendTicketEmailMessage`.
 */
type TicketDetailsForLocale = (locale: SupportedLocale) => Promise<TicketEmailDetailBlocks>;
type AudiencedSendEmailParams = SendEmailParams & {
  audienceContent?: TicketEmailAudience;
  addressedAs: TicketRendering;
  detailBlocksForLocale?: TicketDetailsForLocale;
};
type TicketNotificationParams = Omit<AudiencedSendEmailParams, 'mailClass' | 'boardId'> & { boardId?: string };

/** Stable ledger consumer id for the ticket email subscriber. */
const INBOUND_OUTBOX_EMAIL_CONSUMER = 'ticket-email';

/**
 * Get the base URL from NEXTAUTH_URL environment variable
 */
function getBaseUrl(): string {
  const baseUrl = process.env.NEXTAUTH_URL || 'http://localhost:3000';
  return baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
}

function normalizeHost(host: string): string {
  return host.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

// LEVERAGE: pattern tenant-link-context — ticketEmailSubscriber and projectEmailSubscriber each hand-build the same internal/portal link context (canonical base + vanity host + tenant slug).
type PortalLinkContext = {
  /** Origin for MSP (internal recipient) links: the tenant's MSP custom domain when one is active. */
  internalBase: string;
  /** Canonical origin (NEXTAUTH_URL); used for portal links when no portal custom domain applies. */
  canonicalBase: string;
  portalHost: string | null;
  isActiveVanityDomain: boolean;
  tenantSlug: string;
};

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

function shouldSendContactFacingTicketEmail(suppression: TicketNotificationSuppression): boolean {
  return !suppression.suppressContactNotifications;
}

function shouldSendInternalTicketEmail(suppression: TicketNotificationSuppression): boolean {
  return !suppression.suppressInternalNotifications;
}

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

function shouldSendTicketCommentNotification(
  suppression: TicketNotificationSuppression,
  recipientType: 'contact' | 'internal',
): boolean {
  return recipientType === 'internal'
    ? shouldSendInternalTicketEmail(suppression)
    : shouldSendContactFacingTicketEmail(suppression);
}

function shouldSendTicketWatcherEmail(
  suppression: TicketNotificationSuppression,
  isInternalWatcher: boolean
): boolean {
  return isInternalWatcher
    ? shouldSendInternalTicketEmail(suppression)
    : shouldSendContactFacingTicketEmail(suppression);
}

function shouldSendTicketClosedWatcherEmail(
  suppression: TicketNotificationSuppression,
  isInternalWatcher: boolean
): boolean {
  return shouldSendTicketWatcherEmail(suppression, isInternalWatcher);
}

function resolveAccumulatedTicketNotificationSuppression(
  accumulatedEvents: AccumulatedTicketEvent[],
): TicketNotificationSuppression {
  // Suppress the accumulated send only when every event in the batch asked
  // for it — one silent update must not swallow a later loud update that
  // landed in the same accumulation window.
  return {
    suppressContactNotifications:
      accumulatedEvents.length > 0 &&
      accumulatedEvents.every(
        (accumulatedEvent) => isContactSuppressedEvent(accumulatedEvent.payload)
      ),
    suppressInternalNotifications:
      accumulatedEvents.length > 0 &&
      accumulatedEvents.every(
        (accumulatedEvent) => accumulatedEvent.payload?.suppressInternalNotifications === true
      ),
  };
}

/**
 * Splits a batch of accumulated TICKET_UPDATED events into the full change
 * list (internal recipients see every change in the batch, unchanged) and the
 * contact-facing subset — only the changes from events that did not ask to
 * suppress the customer's copy.
 *
 * This is what keeps a status change paired 1:1 with a customer-visible
 * comment (forced suppressContactNotifications on that one event) from
 * leaking into the customer's "Ticket Updated" email, or into a line of one,
 * while an unrelated loud change in the same accumulation window still
 * reaches the customer — listing only the loud changes. The blanket
 * every()-based {@link resolveAccumulatedTicketNotificationSuppression} rule
 * cannot make this distinction: it is all-or-nothing for the whole batch.
 */
function splitAccumulatedChangesForContact(
  accumulatedEvents: AccumulatedTicketEvent[],
): { allChanges: AccumulatedChange[]; contactFacingChanges: AccumulatedChange[] } {
  const withContactFlag = accumulatedEvents
    .map((accumulatedEvent) => ({
      timestamp: accumulatedEvent.timestamp,
      userId: accumulatedEvent.userId,
      changes: withoutUnmailedChanges(
        (accumulatedEvent.payload as {
          changes?: Record<string, { old?: unknown; new?: unknown }>;
        }).changes ?? {}
      ),
      suppressContactNotifications: isContactSuppressedEvent(accumulatedEvent.payload),
    }))
    .filter((changeSet) => Object.keys(changeSet.changes).length > 0);

  return {
    allChanges: withContactFlag,
    contactFacingChanges: withContactFlag.filter((changeSet) => !changeSet.suppressContactNotifications),
  };
}

/**
 * Resolve the tenant-level portal-domain context once per handler invocation.
 * The DB call (resolveTenantAppBase) doesn't depend on ticketId, so callers that
 * iterate over many tickets (bundle children, accumulator recipients) should
 * call this once and feed the result into buildTicketLinks per ticket.
 */
async function resolvePortalLinkContext(
  knex: Knex,
  tenantId: string
): Promise<PortalLinkContext> {
  const canonicalBase = getBaseUrl();
  let internalBase = canonicalBase;
  let portalHost: string | null = null;
  let isActiveVanityDomain = false;

  try {
    // Only use a portal-specific host when the tenant has an *active* custom
    // (vanity) domain that serves the client portal. The portal_domains row's
    // canonical_host (e.g. <prefix>.portal.algapsa.com) is just a placeholder
    // shown during DNS verification — it's not necessarily a routable URL — so
    // falling back to it produces broken links. Leave portalHost null in every
    // other case so buildTicketLinks emits https://<NEXTAUTH host>/client-portal/...?tenant=<slug>.
    const portal = await resolveTenantAppBase(tenantId, 'client_portal', { knex });
    if (portal.source === 'vanity') {
      portalHost = portal.baseUrl;
      isActiveVanityDomain = true;
    }
    // Internal (MSP) recipients only move off the canonical host when a custom
    // domain serves the MSP app.
    const msp = await resolveTenantAppBase(tenantId, 'msp', { knex });
    if (msp.source === 'vanity') {
      internalBase = msp.baseUrl;
    }
  } catch (error) {
    logger.warn('[TicketEmailSubscriber] Failed to resolve portal domain for ticket link', {
      tenantId,
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }

  return {
    internalBase,
    canonicalBase,
    portalHost,
    isActiveVanityDomain,
    tenantSlug: buildTenantPortalSlug(tenantId),
  };
}

function buildTicketLinks(
  ctx: PortalLinkContext,
  ticketId: string
): { internalUrl: string; portalUrl: string } {
  const internalUrl = `${ctx.internalBase}/msp/tickets/${ticketId}`;
  const baseParams = new URLSearchParams();
  const clientPortalPath = `/client-portal/tickets/${ticketId}`;
  let portalUrl: string;

  if (ctx.portalHost) {
    const sanitizedHost = normalizeHost(ctx.portalHost);
    if (ctx.isActiveVanityDomain) {
      portalUrl = `https://${sanitizedHost}${clientPortalPath}${baseParams.toString() ? '?' + baseParams.toString() : ''}`;
    } else {
      baseParams.set('tenant', ctx.tenantSlug);
      portalUrl = `https://${sanitizedHost}${clientPortalPath}?${baseParams.toString()}`;
    }
  } else {
    const fallbackBase = ctx.canonicalBase.endsWith('/') ? ctx.canonicalBase.slice(0, -1) : ctx.canonicalBase;
    baseParams.set('tenant', ctx.tenantSlug);
    portalUrl = `${fallbackBase}${clientPortalPath}?${baseParams.toString()}`;
  }

  return { internalUrl, portalUrl };
}

async function resolveTicketLinks(
  knex: Knex,
  tenantId: string,
  ticketId: string,
  _ticketNumber?: string | null
): Promise<{ internalUrl: string; portalUrl: string }> {
  const ctx = await resolvePortalLinkContext(knex, tenantId);
  return buildTicketLinks(ctx, ticketId);
}

function applyDefaultContactPhoneJoin(
  query: Knex.QueryBuilder,
  knex: Knex,
  tenantId: string,
  ticketAlias = 't',
  phoneAlias = 'cpn_default'
): Knex.QueryBuilder {
  const scopedDb = tenantDb(knex, tenantId);
  return scopedDb.tenantJoin(query, `contact_phone_numbers as ${phoneAlias}`, `${ticketAlias}.contact_name_id`, `${phoneAlias}.contact_name_id`, {
    type: 'left',
    on(join) {
      join.andOn(`${phoneAlias}.is_default`, '=', knex.raw('true'));
    },
  });
}

/**
 * One row of the joined ticket-detail shape every email handler needs.
 * Loosely typed because handlers consume many of these as `any` today.
 */
type TicketEmailRow = Record<string, any> | undefined;

/**
 * The full joined ticket-detail fetch used by every TICKET_* email handler.
 * Filters on (ticket_id, tenant) so Citus prunes to a single shard.
 */
export async function fetchTicketForEmail(
  db: Knex,
  tenantId: string,
  ticketId: string
): Promise<TicketEmailRow> {
  const scopedDb = tenantDb(db, tenantId);
  const query = scopedDb.table('tickets as t')
    .select(
      't.*',
      'dcl.email as client_email',
      'c.client_name',
      'co.email as contact_email',
      'co.full_name as contact_name',
      'cpn_default.phone_number as contact_phone',
      'p.priority_name',
      'p.color as priority_color',
      's.name as status_name',
      'au.email as assigned_to_email',
      db.raw("TRIM(CONCAT(COALESCE(au.first_name, ''), ' ', COALESCE(au.last_name, ''))) as assigned_to_name"),
      db.raw("TRIM(CONCAT(COALESCE(eb.first_name, ''), ' ', COALESCE(eb.last_name, ''))) as created_by_name"),
      'ch.board_name',
      'ch.default_assigned_team_id as board_default_team_id',
      'cat.category_name',
      'subcat.category_name as subcategory_name',
      'cl.location_name',
      'cl.address_line1',
      'cl.address_line2',
      'cl.city',
      'cl.state_province',
      'cl.postal_code',
      'cl.country_code'
    );

  scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'client_locations as dcl', 'dcl.client_id', 't.client_id', {
    type: 'left',
    on(join) {
      join
        .andOn('dcl.is_default', '=', db.raw('true'))
        .andOn('dcl.is_active', '=', db.raw('true'));
    },
  });
  scopedDb.tenantJoin(query, 'contacts as co', 't.contact_name_id', 'co.contact_name_id', { type: 'left' });
  applyDefaultContactPhoneJoin(query, db, tenantId);
  scopedDb.tenantJoin(query, 'users as au', 't.assigned_to', 'au.user_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'users as eb', 't.entered_by', 'eb.user_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'boards as ch', 't.board_id', 'ch.board_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'categories as cat', 't.category_id', 'cat.category_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'categories as subcat', 't.subcategory_id', 'subcat.category_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'client_locations as cl', 't.location_id', 'cl.location_id', { type: 'left' });

  return query
    .where({ 't.ticket_id': ticketId })
    .first();
}

async function fetchAdditionalTicketResources(
  db: Knex,
  tenantId: string,
  ticketId: string
): Promise<Array<{ email?: string | null; user_id?: string | null }>> {
  const scopedDb = tenantDb(db, tenantId);
  const query = scopedDb.table('ticket_resources as tr')
    .select({ email: 'u.email', user_id: 'u.user_id' });

  scopedDb.tenantJoin(query, 'users as u', 'tr.additional_user_id', 'u.user_id', { type: 'left' });

  return query.where({ 'tr.ticket_id': ticketId });
}

async function fetchBundleChildTicketsForEmail(
  db: Knex,
  tenantId: string,
  masterTicketId: string
): Promise<Array<Record<string, any>>> {
  const scopedDb = tenantDb(db, tenantId);
  const query = scopedDb.table('tickets as t')
    .select({ ticket_id: 't.ticket_id', ticket_number: 't.ticket_number', contact_name_id: 't.contact_name_id', contact_group_id: 't.contact_group_id', client_id: 't.client_id', email_metadata: 't.email_metadata', client_email: 'dcl.email', client_name: 'c.client_name', contact_email: 'co.email', contact_name: 'co.full_name', contact_phone: 'cpn_default.phone_number' });

  scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'client_locations as dcl', 'dcl.client_id', 't.client_id', {
    type: 'left',
    on(join) {
      join
        .andOn('dcl.is_default', '=', db.raw('true'))
        .andOn('dcl.is_active', '=', db.raw('true'));
    },
  });
  scopedDb.tenantJoin(query, 'contacts as co', 't.contact_name_id', 'co.contact_name_id', { type: 'left' });
  applyDefaultContactPhoneJoin(query, db, tenantId);

  return query.where({ 't.master_ticket_id': masterTicketId });
}

/**
 * Short-lived in-memory cache for fetchTicketForEmail, scoped to a single
 * Node process. Used by the accumulator flush path so that one accumulator
 * tick processing N pending notifications for the same ticket only runs the
 * heavy Citus join once instead of N times. TTL is intentionally short — we
 * just want to collapse a burst of recipients, not serve stale ticket data.
 */
const TICKET_EMAIL_CACHE_TTL_MS = 60_000;
const ticketEmailCache = new Map<
  string,
  { value: TicketEmailRow; expiresAt: number }
>();

async function getCachedTicketForEmail(
  db: Knex,
  tenantId: string,
  ticketId: string
): Promise<TicketEmailRow> {
  const key = `${tenantId}:${ticketId}`;
  const now = Date.now();
  const cached = ticketEmailCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  const value = await fetchTicketForEmail(db, tenantId, ticketId);
  ticketEmailCache.set(key, { value, expiresAt: now + TICKET_EMAIL_CACHE_TTL_MS });
  // Opportunistic eviction of expired entries to bound memory.
  if (ticketEmailCache.size > 256) {
    for (const [k, entry] of ticketEmailCache) {
      if (entry.expiresAt <= now) ticketEmailCache.delete(k);
    }
  }
  return value;
}

/**
 * Tenant-scoped notification gate decision. Resolved once per
 * (tenant, subtypeName) and reused across every recipient of a single event,
 * so a team-wide fan-out doesn't repeat four small lookups per recipient.
 */
const NOTIFICATION_GATE_CACHE_TTL_MS = 30_000;
const notificationGateCache = new Map<
  string,
  { value: NotificationGate; expiresAt: number }
>();

async function resolveNotificationGate(
  knex: Knex,
  tenantId: string,
  subtypeName: string
): Promise<NotificationGate> {
  const key = `${tenantId}:${subtypeName}`;
  const now = Date.now();
  const cached = notificationGateCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const gate = await readNotificationGate(knex, tenantId, subtypeName);

  notificationGateCache.set(key, { value: gate, expiresAt: now + NOTIFICATION_GATE_CACHE_TTL_MS });
  if (notificationGateCache.size > 256) {
    for (const [k, entry] of notificationGateCache) {
      if (entry.expiresAt <= now) notificationGateCache.delete(k);
    }
  }
  return gate;
}

/** Preserve the event's contact policy, even if comment-email settings change. */
function isContactSuppressedEvent(payload: Record<string, unknown> | undefined): boolean {
  return payload?.suppressContactNotifications === true;
}

function extractErrorText(error: unknown): string {
  if (!error) {
    return '';
  }

  if (error instanceof Error) {
    return `${error.message} ${error.stack ?? ''}`.trim();
  }

  if (typeof error === 'string') {
    return error;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function isTransientDatabaseSaturationError(error: unknown): boolean {
  const text = extractErrorText(error).toLowerCase();
  const code = typeof error === 'object' && error !== null
    ? String((error as { code?: unknown }).code ?? '').toLowerCase()
    : '';

  return code === '08006'
    || text.includes('remaining connection slots are reserved')
    || text.includes('too many clients already')
    || text.includes('sorry, too many clients already')
    || text.includes('failed to acquire connection')
    || text.includes('unable to acquire a connection')
    || text.includes('knex: timeout acquiring a connection');
}

function toRetryableAccumulatorError(
  error: unknown,
  retryAfterMs = 30_000
): RetryableAccumulatorError {
  if (error instanceof RetryableAccumulatorError) {
    return error;
  }

  return new RetryableAccumulatorError(
    error instanceof Error ? error.message : 'Transient notification flush failure',
    { retryAfterMs }
  );
}

/**
 * The one-off Cc/Bcc of a single comment, prepared for one message.
 */
interface OneOffEmailRecipients {
  cc: EmailAddress[];
  bcc: EmailAddress[];
  hasAny: boolean;
  /** Spread onto a send to put the real Cc/Bcc headers on that message. */
  headerParams: { cc?: EmailAddress[]; bcc?: EmailAddress[] };
}

/**
 * Prepares a comment's stored Cc/Bcc for one outgoing message: invalid
 * addresses are dropped, so are the excluded ones (the `To` recipient and the
 * comment author, who already know), duplicates collapse, and an address named
 * in both lists stays in Cc only. Shared by the comment email and the close
 * email, which carries the resolution comment's recipients.
 */
function selectOneOffEmailRecipients(
  recipients: CommentEmailRecipients | null | undefined,
  excludedEmails: Array<string | null | undefined>
): OneOffEmailRecipients {
  const excluded = new Set<string>(
    excludedEmails
      .filter((value): value is string => isValidEmail(value))
      .map((value) => normalizeRecipientEmail(value))
  );
  // One `taken` set across both lists is what makes Cc win over Bcc.
  const taken = new Set<string>();
  const select = (list: CommentEmailRecipient[] | undefined): EmailAddress[] => {
    const result: EmailAddress[] = [];
    for (const entry of list ?? []) {
      const key = normalizeRecipientEmail(entry.email);
      if (!isValidEmail(entry.email) || excluded.has(key) || taken.has(key)) {
        continue;
      }
      taken.add(key);
      result.push({ email: entry.email, ...(entry.name ? { name: entry.name } : {}) });
    }
    return result;
  };
  const cc = select(recipients?.cc);
  const bcc = select(recipients?.bcc);
  return {
    cc,
    bcc,
    hasAny: cc.length > 0 || bcc.length > 0,
    headerParams: {
      ...(cc.length > 0 ? { cc } : {}),
      ...(bcc.length > 0 ? { bcc } : {}),
    },
  };
}

/**
 * Wrapper function that checks notification preferences before sending email
 * @param params - Same params as sendEventEmail
 * @param subtypeName - Name of the notification subtype (e.g., "Ticket Created")
 * @param recipientUserId - Optional user ID for preference checking (only for internal users)
 * @returns whether a message was actually handed to the email service; false
 *          when a gate (tenant kill switch, subtype, category, user opt-out)
 *          or an invalid address silently skipped the send. Callers that need
 *          to know whether a recipient was reached — the per-comment Cc/Bcc
 *          fallback — depend on this being truthful.
 *
 * Recipient boundary (S33): the whole envelope is authorized, To, Cc and Bcc alike
 * (`planTicketEnvelope`). With no seat technician on it, it is sent as built. Otherwise every
 * seat technician is taken off the shared message and decided alone by `sendTicketEmailMessage`;
 * a refused one drops out without holding back anyone else.
 */
async function sendNotificationIfEnabled(
  audiencedParams: AudiencedSendEmailParams,
  subtypeName: string,
  recipientUserId?: string
): Promise<boolean> {
  if (!isValidEmail(audiencedParams.to)) {
    logger.warn('[TicketEmailSubscriber] Skipping email send due to invalid recipient address:', {
      recipient: audiencedParams.to,
      subtypeName,
      tenantId: audiencedParams.tenantId
    });
    return false;
  }

  const { knex } = await createTenantKnex();
  const { cc, bcc, ...unaddressed } = audiencedParams;
  const messages = await planTicketEnvelope(
    knex,
    audiencedParams.tenantId,
    { ticketId: audiencedParams.entityType === 'ticket' ? audiencedParams.entityId : audiencedParams.replyContext?.ticketId },
    { to: { userId: recipientUserId, email: audiencedParams.to }, cc, bcc },
  );

  let handedOff = false;
  for (const message of messages) {
    const copies = {
      ...(message.cc.length > 0 ? { cc: message.cc } : {}),
      ...(message.bcc.length > 0 ? { bcc: message.bcc } : {}),
    };
    let sent: boolean;
    if (message.original) {
      // A ledgered send that asked for it records the copies this authorized envelope really
      // carries, against the claim's own identity, so a replay cannot mail them a second time.
      const delivery = unaddressed.delivery?.trackCopies
        ? {
          ...unaddressed.delivery,
          copies: [
            ...message.cc.map((address) => ({ email: address.email, role: 'cc' })),
            ...message.bcc.map((address) => ({ email: address.email, role: 'bcc' })),
          ].map(({ email, role }) => ({
            key: { ...unaddressed.delivery!.key, recipient: email },
            extra: { ...unaddressed.delivery!.extra, recipient_role: role },
          })),
        }
        : unaddressed.delivery;
      sent = await sendTicketEmailMessage(
        knex, { ...unaddressed, ...(delivery ? { delivery } : {}), ...copies }, subtypeName, message.recipient, recipientUserId,
      );
    } else {
      // A different person than the caller addressed: nothing that names the original `To`
      // (their contact, their delivery claim, their sponsor identity) travels with it.
      const { contactId: _contactId, delivery: _delivery, coManagedRecipient: _coManagedRecipient, ...shared } = unaddressed;
      sent = await sendTicketEmailMessage(
        knex,
        { ...shared, to: message.to, ...copies },
        subtypeName,
        message.recipient,
        message.recipient.seat ? message.recipient.userId : undefined,
      );
    }
    handedOff = sent || handedOff;
  }
  return handedOff;
}

/** The client-facing notices whose ticket link may become the Service Request's. */
const REQUEST_LINK_SUBTYPES = new Set([
  'Ticket Comment Added',
  'Ticket Comment Added (Bundled Child)',
  'Ticket Updated',
  'Ticket Closed',
  'Ticket Closed (Bundled Child)',
]);

/**
 * Decides the ticket link of one message from everyone on it (To, Cc and Bcc), on the ticket the
 * message is about: a bundled child's copy is judged on the child.
 */
async function withReadableTicketLink(knex: Knex, params: SendEmailParams): Promise<SendEmailParams> {
  const ticket = params.context.ticket as { url?: unknown } | undefined;
  const ticketId = params.entityType === 'ticket' ? params.entityId : params.replyContext?.ticketId;
  if (!ticketId || typeof ticket?.url !== 'string') return params;

  const url = await resolveTicketNoticeUrl(knex, params.tenantId, ticketId, ticket.url, [
    { contactId: params.contactId, email: params.to },
    ...[...(params.cc ?? []), ...(params.bcc ?? [])].map(({ email }) => ({ email })),
  ]);
  return url === ticket.url ? params : { ...params, context: { ...params.context, ticket: { ...ticket, url } } };
}

/**
 * One message of an authorized envelope: admits its `To` (`recipient`, already resolved), then
 * applies the notification gates and sends. Everyone but a seat technician is untouched. A seat
 * technician gets the first rendering their audience admits, with the audience recorded on the
 * reply token so their reply is stored with it, or gets nothing: ticket out of scope, private
 * content, or a message that does not declare what it quotes.
 *
 * Then the rendering is settled for everyone (`recipientRendering`): a `client` rendering gets
 * the client template where one exists and a context holding client-safe variables only, and
 * every context carries `recipient.isInternal`.
 */
async function sendTicketEmailMessage(
  knex: Knex,
  audiencedParams: AudiencedSendEmailParams,
  subtypeName: string,
  recipient: TicketNotificationRecipient,
  recipientUserId?: string
): Promise<boolean> {
  // `audienceContent` and `addressedAs` are read here and never travel further (email service, retry queue).
  const { audienceContent, addressedAs, detailBlocksForLocale, ...unaudienced } = audiencedParams;
  let params: SendEmailParams = unaudienced;
  try {
    const scopedDb = tenantDb(knex, params.tenantId);

    const admission = await selectAudienceContent(recipient, audienceContent);
    if (!admission.admitted) {
      logger.info('[TicketEmailSubscriber] Skipping email outside the recipient audience:', {
        subtypeName,
        tenantId: params.tenantId,
        recipientUserId: recipient.seat ? recipient.userId : recipientUserId,
      });
      return false;
    }
    // An external party (a seat technician outside the ticket's scope) is never handed the MSP
    // link, whichever path built the message (watcher, assignee, agent): it is swapped for the
    // portal link here, where every recipient passes.
    const externalTicketId = recipient.seat && !recipientInScope(recipient)
      ? params.replyContext?.ticketId : undefined;
    const externalLinks = externalTicketId ? await resolveTicketLinks(knex, params.tenantId, externalTicketId) : null;
    const toPortal = <V,>(value: V): V => {
      if (!externalLinks) return value;
      const swap = (node: unknown): unknown => {
        if (typeof node === 'string') return node.split(externalLinks.internalUrl).join(externalLinks.portalUrl);
        if (Array.isArray(node)) return node.map(swap);
        if (node && typeof node === 'object') {
          return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, swap(v)]));
        }
        return node;
      };
      return swap(value) as V;
    };
    if (externalLinks) params = { ...params, context: toPortal(params.context) };
    if (admission.selected) {
      const rendering = admission.selected.content;
      params = {
        ...params,
        context: toPortal(rendering?.context ?? params.context),
        // A swapped rendering brings its own quoted comment and files with it, so an internal
        // resolution's attachments never ride on the client-safe body.
        ...(rendering && 'attachments' in rendering ? { attachments: rendering.attachments } : {}),
        ...(rendering && 'quotedComment' in rendering ? { quotedComment: rendering.quotedComment } : {}),
        ...(params.replyContext ? {
          replyContext: {
            ...params.replyContext,
            tokenMetadata: {
              ...params.replyContext.tokenMetadata,
              [NOTIFICATION_AUDIENCE_TOKEN_KEY]: admission.selected.audience,
            },
          },
        } : {}),
      };
    }

    if (detailBlocksForLocale) {
      const locale = await resolveEventEmailLocale({ ...params, recipientUserId });
      const details = await detailBlocksForLocale(locale);
      const ticketContext = params.context.ticket;
      if (!ticketContext || typeof ticketContext !== 'object' || Array.isArray(ticketContext)) {
        throw new Error('Ticket email details require a ticket context');
      }
      params = {
        ...params,
        locale,
        recipientUserId,
        context: {
          ...params.context,
          ticket: { ...ticketContext, ...toPortal(details) },
        },
      };
    }

    const linksToRequest = REQUEST_LINK_SUBTYPES.has(subtypeName);
    const rendering = recipientRendering(recipient, addressedAs);
    const resolvedTemplate = resolveTicketEmailTemplate(params.template, subtypeName, rendering);
    subtypeName = resolvedTemplate.subtype;
    const projection = projectTicketEmailContext(params.context, rendering);
    if (projection.dropped.length > 0) {
      logger.debug('[TicketEmailSubscriber] Variables left out of the client rendering:', {
        tenantId: params.tenantId,
        template: resolvedTemplate.template,
        dropped: projection.dropped,
      });
    }
    params = {
      ...params,
      template: resolvedTemplate.template,
      // Plain value, so it rides the retry queue with the rest of the params.
      ticketAudience: rendering,
      context: { ...projection.context, ...ticketEmailRecipientVariables(rendering) },
    };

    if (linksToRequest) params = await withReadableTicketLink(knex, params);

    const gate = await resolveNotificationGate(knex, params.tenantId, subtypeName);

    if (gate.kind === 'globally-disabled') {
      logger.info('[TicketEmailSubscriber] Notifications disabled globally for tenant:', {
        tenantId: params.tenantId,
        recipient: params.to,
        subtypeName
      });
      return false;
    }

    if (gate.kind === 'subtype-missing') {
      logger.warn('[TicketEmailSubscriber] Notification subtype not found:', {
        subtypeName,
        recipient: params.to
      });
      await sendEventEmail(params);
      return true;
    }

    if (gate.kind === 'subtype-disabled') {
      logger.info('[TicketEmailSubscriber] Subtype disabled for tenant:', {
        subtypeName,
        tenantId: params.tenantId,
        recipient: params.to
      });
      return false;
    }

    if (gate.kind === 'category-disabled') {
      logger.info('[TicketEmailSubscriber] Category disabled for tenant:', {
        categoryId: gate.categoryId,
        tenantId: params.tenantId,
        recipient: params.to
      });
      return false;
    }

    const subtype = gate.subtype;

    // 5. For internal users, check user preferences and rate limiting
    if (recipientUserId) {
      // Check user preferences
      const preference = await scopedDb.table('user_notification_preferences')
        .where({
          user_id: recipientUserId,
          subtype_id: subtype.id
        })
        .first();

      if (preference && !preference.is_enabled) {
        logger.info('[TicketEmailSubscriber] User has opted out of this notification type:', {
          userId: recipientUserId,
          subtypeName,
          recipient: params.to
        });
        return false;
      }

      // Rate limiting is now centralized in TenantEmailService.sendEmail()
    }

    // 6. All checks passed - send the email
    // Pass recipientUserId for rate limiting in TenantEmailService
    await sendEventEmail({
      ...params,
      mailClass: 'ticket',
      recipientUserId,
      notificationSubtypeId: subtype?.id
    });

    // 7. Log the notification (only for internal users with userId)
    if (recipientUserId && subtype) {
      try {
        await scopedDb.table('notification_logs').insert({
          tenant: params.tenantId,
          user_id: recipientUserId,
          subtype_id: subtype.id,
          email_address: params.to,
          subject: params.subject,
          status: 'sent'
        });
      } catch (logError) {
        logger.warn('[TicketEmailSubscriber] Failed to log notification:', {
          error: logError instanceof Error ? logError.message : 'Unknown error',
          userId: recipientUserId,
          recipient: params.to
        });
      }
    }

    return true;
  } catch (error) {
    const isEmailProviderError =
      typeof error === 'object' &&
      error !== null &&
      (error as any).name === 'EmailProviderError' &&
      typeof (error as any).isRetryable === 'boolean';

    if (isEmailProviderError && (error as any).isRetryable === false) {
      logger.warn('[TicketEmailSubscriber] Non-retryable email send failure; skipping:', {
        error: error instanceof Error ? error.message : 'Unknown error',
        subtypeName,
        recipient: params.to,
        tenantId: params.tenantId
      });
      return false;
    }

    if (isEmailProviderError && (error as any).isRetryable === true) {
      const queue = EventEmailRetryQueue.getInstance();
      if (queue.isReady()) {
        await queue.enqueue(params, {
          retryAfterMs:
            typeof (error as any).metadata?.retryAfterMs === 'number'
              ? (error as any).metadata.retryAfterMs
              : undefined,
        });

        logger.warn('[TicketEmailSubscriber] Retryable email send failure queued for delayed retry:', {
          error: error instanceof Error ? error.message : 'Unknown error',
          subtypeName,
          recipient: params.to,
          tenantId: params.tenantId
        });
        // The queued params carry the Cc/Bcc headers, so the retry delivers
        // the combined message: treat it as sent, not as a dropped recipient.
        return true;
      }
    }

    logger.error('[TicketEmailSubscriber] Error in sendTicketEmailMessage:', {
      error: error instanceof Error ? error.message : 'Unknown error',
      subtypeName,
      recipient: params.to,
      tenantId: params.tenantId
    });
    throw error;
  }
}

/**
 * HTML-escape a string for safe interpolation into the email body.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CHANGE_LIST_STYLE = 'margin:0;padding:0;list-style:none;';
const CHANGE_ITEM_STYLE = 'margin:0 0 10px 0;padding:0;';
const CHANGE_FIELD_LABEL_STYLE = 'font-size:13px;font-weight:600;color:#475467;';
const CHANGE_OLD_VALUE_STYLE = 'color:#667085;text-decoration:line-through;word-break:break-word;';
const CHANGE_NEW_VALUE_STYLE = 'color:#1f2933;font-weight:600;word-break:break-word;';
const CHANGE_SINGLE_VALUE_STYLE = 'color:#1f2933;word-break:break-word;';
const CHANGE_SECTION_STYLE = 'margin:0 0 14px 0;padding:0 0 12px 0;border-bottom:1px solid rgba(146,64,14,0.15);';
const CHANGE_SECTION_LAST_STYLE = 'margin:0;padding:0;';
const CHANGE_SECTION_HEADER_STYLE = 'font-size:13px;color:#92400e;font-weight:600;margin:0 0 8px 0;';
const CHANGE_SECTION_TIMESTAMP_STYLE = 'color:#9a6c1f;font-weight:500;';

/**
 * One field change, as stock templates lay it out with {{#each ticket.changeItems}}.
 * Templates own the colors, so a tenant's email branding restyles the list; the
 * pre-rendered `ticket.changes` HTML is kept for templates customized before this.
 */
interface EmailChangeItem {
  label: string;
  /** '' when the change carries no previous value: shown as a single value. */
  oldValue: string;
  newValue: string;
  /** Bundled updates only: the updater on the first item of each update, '' otherwise. */
  updatedBy: string;
  /** Bundled updates only: when that update happened, on the same item as updatedBy. */
  updatedAt: string;
}

interface EmailChangeGroup {
  updatedBy: string;
  updatedAt: string;
  items: EmailChangeItem[];
}

function changeItem(label: string, oldValue: string | null, newValue: string): EmailChangeItem {
  return { label, oldValue: oldValue ?? '', newValue, updatedBy: '', updatedAt: '' };
}

/**
 * Render a single field change (old → new) as an HTML <li>.
 */
function renderChangeItemHtml(item: EmailChangeItem): string {
  const fieldHtml = `<div style="${CHANGE_FIELD_LABEL_STYLE}">${escapeHtml(item.label)}</div>`;
  if (!item.oldValue) {
    return `<li style="${CHANGE_ITEM_STYLE}">${fieldHtml}<div style="${CHANGE_SINGLE_VALUE_STYLE}">${escapeHtml(item.newValue)}</div></li>`;
  }
  return `<li style="${CHANGE_ITEM_STYLE}">${fieldHtml}<div style="${CHANGE_OLD_VALUE_STYLE}">${escapeHtml(item.oldValue)}</div><div style="${CHANGE_NEW_VALUE_STYLE}">${escapeHtml(item.newValue)}</div></li>`;
}

/** The legacy `ticket.changes` fragment for one update. */
function renderChangeItemsHtml(items: EmailChangeItem[]): string {
  if (items.length === 0) {
    return '';
  }
  return `<ul style="${CHANGE_LIST_STYLE}">${items.map(renderChangeItemHtml).join('')}</ul>`;
}

/** Sharing a ticket with a contact group notifies nobody, so the change is left out of every email. */
function withoutUnmailedChanges<T>(changes: Record<string, T>): Record<string, T> {
  const { contact_group_id: _contactGroup, ...mailed } = changes;
  return mailed;
}

/**
 * Resolve a changes record (ids → names, dates → local time) into change items.
 */
async function resolveChangeItems(db: any, changes: Record<string, unknown>, tenantId: string, timeZone: string = 'UTC', locale: string = 'en'): Promise<EmailChangeItem[]> {
  return Promise.all(
    Object.entries(withoutUnmailedChanges(changes)).map(async ([field, value]): Promise<EmailChangeItem> => {
      const fieldLabel = formatFieldName(field);
      if (typeof value === 'object' && value !== null && ('old' in value || 'new' in value)) {
        const { old: oldVal, new: newVal } = value as { old?: unknown; new?: unknown };
        if (oldVal !== undefined && newVal !== undefined) {
          const resolvedOldValue = await resolveValue(db, field, oldVal, tenantId, timeZone, locale);
          const resolvedNewValue = await resolveValue(db, field, newVal, tenantId, timeZone, locale);
          return changeItem(fieldLabel, resolvedOldValue, resolvedNewValue);
        }
        const presentVal = newVal !== undefined ? newVal : oldVal;
        const resolvedValue = await resolveValue(db, field, presentVal, tenantId, timeZone, locale);
        return changeItem(fieldLabel, null, resolvedValue);
      }
      const resolvedValue = await resolveValue(db, field, value, tenantId, timeZone, locale);
      return changeItem(fieldLabel, null, resolvedValue);
    })
  );
}

/**
 * Format changes record into an HTML fragment for use in the "Changes Made" email box.
 */
async function formatChanges(db: any, changes: Record<string, unknown>, tenantId: string, timeZone: string = 'UTC', locale: string = 'en'): Promise<string> {
  return renderChangeItemsHtml(await resolveChangeItems(db, changes, tenantId, timeZone, locale));
}

/**
 * Resolve field values to human-readable names
 */
async function resolveValue(db: any, field: string, value: unknown, tenantId: string, timeZone: string = 'UTC', locale: string = 'en'): Promise<string> {
  if (value === null || value === undefined) {
    return 'None';
  }

  const scopedDb = tenantDb(db, tenantId);

  // Handle special fields that need resolution
  switch (field) {
    case 'status_id': {
      const status = await scopedDb.table('statuses')
        .where({ status_id: value })
        .first();
      return status?.name || String(value);
    }

    case 'updated_by':
    case 'assigned_to':
    case 'closed_by': {
      const user = await scopedDb.table('users')
        .where({ user_id: value })
        .first();
      return user ? `${user.first_name} ${user.last_name}` : String(value);
    }

    case 'priority_id': {
      // Check tenant-specific priorities table first
      const priority = await scopedDb.table('priorities')
        .where({ priority_id: value })
        .first();
      if (priority?.priority_name) {
        return priority.priority_name;
      }
      // Fall back to global standard_priorities table
      const standardPriority = await scopedDb.table('standard_priorities')
        .where({ priority_id: value })
        .first();
      return standardPriority?.priority_name || String(value);
    }

    case 'board_id': {
      // Check tenant-specific boards table first
      const board = await scopedDb.table('boards')
        .where({ board_id: value })
        .first();
      if (board?.board_name) {
        return board.board_name;
      }
      // Fall back to global standard_boards table (uses 'id' not 'board_id')
      const standardBoard = await scopedDb.table('standard_boards')
        .where({ id: value })
        .first();
      return standardBoard?.board_name || String(value);
    }

    case 'category_id':
    case 'subcategory_id': {
      // Check tenant-specific categories table first
      const category = await scopedDb.table('categories')
        .where({ category_id: value })
        .first();
      if (category?.category_name) {
        return category.category_name;
      }
      // Fall back to global standard_categories table (uses 'id' not 'category_id')
      const standardCategory = await scopedDb.table('standard_categories')
        .where({ id: value })
        .first();
      return standardCategory?.category_name || String(value);
    }

    case 'due_date': {
      // Format due date in a user-friendly way
      if (typeof value === 'string') {
        const date = new Date(value);
        if (!isNaN(date.getTime())) {
          // Check if time is midnight (no time specified)
          const isMidnight = date.getUTCHours() === 0 && date.getUTCMinutes() === 0;
          if (isMidnight) {
            return date.toLocaleDateString(locale, {
              year: 'numeric',
              month: 'short',
              day: 'numeric',
              timeZone
            });
          }
          return date.toLocaleString(locale, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            timeZone
          });
        }
      }
      return String(value);
    }

    default:
      if (value instanceof Date) {
        return value.toISOString();
      }
      if (typeof value === 'boolean') {
        return value ? 'Yes' : 'No';
      }
      if (typeof value === 'string') {
        const formatted = formatBlockNoteContent(value);
        const formattedText = formatted.text?.trim?.();
        if (formattedText) {
          return formattedText;
        }
        return value;
      }
      if (typeof value === 'object') {
        const formatted = formatBlockNoteContent(value);
        const formattedText = formatted.text?.trim?.();
        if (formattedText && formattedText !== JSON.stringify(value)) {
          return formattedText;
        }
        try {
          return JSON.stringify(value);
        } catch {
          return String(value);
        }
      }
      return String(value);
  }
}

/**
 * Format field names to be more readable
 */
function formatFieldName(field: string): string {
  return field
    .split('_')
    .map((word): string => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * Format values to be more readable
 */
function formatValue(value: unknown): string {
  if (value === null || value === undefined) {
    return 'None';
  }
  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

/**
 * The tenant's date shape for emails. Emails are composed once for many
 * recipients, so this is the tenant's country rather than any one reader's.
 */
async function getTenantDateFormat(tenantId: string): Promise<CountryDateFormat> {
  try {
    const knex = await getConnection(tenantId);
    const country = await resolveTenantDefaultCountry(knex, tenantId);
    return countryDateFormat(country?.code ?? null);
  } catch (error) {
    logger.warn('[TicketEmailSubscriber] Failed to resolve tenant date format', { tenantId, error });
    return SYSTEM_DATE_FORMAT;
  }
}

/**
 * Format a date/time value for display in ticket emails.
 * Uses the resolved timezone (user -> tenant -> UTC), the resolved locale
 * (tenant default -> system default 'en') for month names, and the tenant's
 * country for the clock — the language must not decide whether a US MSP's
 * emails say 14:23 or 2:23 PM.
 */
function formatTicketDateTime(
  value: Date | string | null | undefined,
  timeZone: string,
  locale: string = 'en',
  dateFormat: CountryDateFormat = SYSTEM_DATE_FORMAT
): string {
  if (!value) {
    return 'Not available';
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === 'string' ? value : 'Not available';
  }
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: dateFormat.hour12,
    timeZone,
    timeZoneName: 'short'
  }).format(date);
}

/**
 * Handle ticket created events
 */
/**
 * Shared "ticket summary" email context (the ticket-created body variables).
 * Used by the ticket-created handler and the board status-entered handler.
 */
// Exported for unit tests of the description sanitising path.
export async function buildTicketSummaryEmailContext(
  db: Knex,
  tenantId: string,
  ticket: NonNullable<TicketEmailRow>,
  creatorUserId: string | undefined
) {
  const safeString = (value?: unknown) => {
    if (typeof value === 'string') {
      return value.trim();
    }
    if (value === null || value === undefined) {
      return '';
    }
    return String(value).trim();
  };

  const emailTimeZone = await resolveEffectiveTimeZone(db, tenantId, creatorUserId);
  // Date/time strings are baked into a shared email context reused across all
  // recipients, so the exact per-recipient locale isn't known here. Use the
  // tenant default locale (falls back to system default 'en').
  const emailLocale = await getTenantDefaultLocale(tenantId);

  const priorityName = safeString(ticket.priority_name) || 'Unspecified';
  const statusName = safeString(ticket.status_name) || 'Unknown';
  const metaLine = `Ticket #${ticket.ticket_number} · ${priorityName} Priority · ${statusName}`;
  const priorityColor = safeString(ticket.priority_color) || '#8A4DEA';

  const clientName = safeString(ticket.client_name) || 'Unassigned Client';

  const emailDateFormat = await getTenantDateFormat(tenantId);
  const createdAt = formatTicketDateTime(
    ticket.entered_at as string | Date | null,
    emailTimeZone,
    emailLocale,
    emailDateFormat
  );
  const createdByName = safeString(ticket.created_by_name) || 'System';
  const createdDetails = `${createdAt} · ${createdByName}`;

  const assignedToName = safeString(ticket.assigned_to_name) || 'Unassigned';
  const rawAssignedEmail = safeString(ticket.assigned_to_email);
  const assignedToEmailRaw = assignedToName === 'Unassigned' ? '' : rawAssignedEmail;
  const assignedToEmailDisplay = assignedToName === 'Unassigned'
    ? 'Not assigned'
    : assignedToEmailRaw || 'Not provided';
  const assignedDetails = assignedToName === 'Unassigned'
    ? 'Unassigned'
    : assignedToEmailRaw
      ? `${assignedToName} (${assignedToEmailRaw})`
      : assignedToName;

  const requesterName = safeString(ticket.contact_name) || 'Not specified';
  const requesterEmail = safeString(ticket.contact_email) || 'Not provided';
  const requesterPhone = safeString(ticket.contact_phone) || 'Not provided';
  const requesterContactParts: string[] = [];
  if (requesterEmail && requesterEmail !== 'Not provided') {
    requesterContactParts.push(requesterEmail);
  }
  if (requesterPhone && requesterPhone !== 'Not provided') {
    requesterContactParts.push(requesterPhone);
  }
  const requesterDetailsParts: string[] = [];
  if (requesterName && requesterName !== 'Not specified') {
    requesterDetailsParts.push(requesterName);
  }
  requesterDetailsParts.push(...requesterContactParts);
  const requesterContact = requesterContactParts.length > 0 ? requesterContactParts.join(' · ') : 'Not provided';
  const requesterDetails = requesterDetailsParts.length > 0 ? requesterDetailsParts.join(' · ') : 'Not specified';

  const boardName = safeString(ticket.board_name) || 'Not specified';
  const categoryName = safeString(ticket.category_name);
  const subcategoryName = safeString(ticket.subcategory_name);
  const categoryDetails = categoryName && subcategoryName
    ? `${categoryName} / ${subcategoryName}`
    : categoryName || subcategoryName || 'Not categorized';

  const locationSegments: string[] = [];
  const locationName = safeString(ticket.location_name);
  if (locationName) {
    locationSegments.push(locationName);
  }
  const addressLines = [displayAddressField(safeString(ticket.address_line1)), safeString(ticket.address_line2)].filter(Boolean);
  const cityState = [displayAddressField(safeString(ticket.city)), safeString(ticket.state_province)].filter(Boolean).join(', ');
  const postalCountry = [safeString(ticket.postal_code), displayCountry(undefined, safeString(ticket.country_code))].filter(Boolean).join(' ');
  const locationDetailsParts = [...addressLines];
  if (cityState) {
    locationDetailsParts.push(cityState);
  }
  if (postalCountry) {
    locationDetailsParts.push(postalCountry);
  }
  if (locationDetailsParts.length > 0) {
    locationSegments.push(locationDetailsParts.join(' · '));
  }
  const locationSummary = locationSegments.length > 0 ? locationSegments.join(' • ') : 'Not specified';

  // Email-ingested tickets store the inbound body as the first comment, not on
  // the ticket row, so the summary emails look there too.
  const rawDescription = await resolveTicketRawDescription(
    ticket as Record<string, unknown>,
    { db, tenantId }
  );
  const descriptionParts = await buildTicketDescriptionEmailParts({
    db,
    tenantId,
    ticketId: ticket.ticket_id,
    rawDescription,
  });
  const description = descriptionParts.text;
  const descriptionHtml = descriptionParts.html;

  const requesterDetailsForText = requesterDetails;
  const assignedDetailsForText = assignedDetails;

  const { internalUrl, portalUrl } = await resolveTicketLinks(db, tenantId, ticket.ticket_id, ticket.ticket_number);

  const baseTicketContext = {
    id: ticket.ticket_number,
    title: ticket.title,
    fromEmail: Boolean(ticket.email_metadata?.messageId),
    description,
    descriptionText: description,
    descriptionHtml: descriptionHtml,
    priority: priorityName,
    priorityColor,
    status: statusName,
    createdAt,
    createdBy: createdByName,
    createdDetails,
    assignedToName,
    assignedToEmail: assignedToEmailDisplay,
    assignedDetails: assignedDetailsForText,
    requesterName,
    requesterEmail,
    requesterPhone,
    requesterContact,
    requesterDetails: requesterDetailsForText,
    board: boardName,
    category: categoryName || 'Not categorized',
    subcategory: subcategoryName || 'Not specified',
    categoryDetails,
    locationSummary,
    clientName,
    metaLine
  };

  return {
    baseTicketContext,
    priorityName,
    boardName,
    internalUrl,
    portalUrl,
    // Inline images of the description, as CID parts every send of this context must carry.
    descriptionAttachments: descriptionParts.attachments,
  };
}

async function handleTicketCreated(event: TicketCreatedEvent): Promise<void> {
  const { payload } = event;
  const { tenantId } = payload;
  // Resolve userId from domain-specific field or base field, falling back to legacy
  const creatorUserId = (payload as any).createdByUserId || payload.actorUserId || (payload as any).userId;
  // Creators such as recurring-ticket generation can ask for client-facing mail to be skipped.
  // Internal recipients (assignee, internal watchers) are never affected by the contact flag.
  const suppression = resolveTicketNotificationSuppression(payload);

  // Every audience suppressed (contact, assignee, watchers): nothing to send, and not an error.
  if (!shouldSendContactFacingTicketEmail(suppression) && !shouldSendInternalTicketEmail(suppression)) {
    logger.debug('[TicketEmailSubscriber] Skipped ticket created email: all audiences suppressed', {
      eventId: event.id,
      ticketId: payload.ticketId,
      tenantId,
    });
    return;
  }

  try {
    console.log('[EmailSubscriber] Creating database connection');
    const db = await getConnection(tenantId);
    
    // Get ticket details
    console.log('[EmailSubscriber] Fetching ticket details:', { ticketId: payload.ticketId });
    const ticket = await fetchTicketForEmail(db, tenantId, payload.ticketId);

    if (!ticket) {
      logger.warn('Could not send ticket created email - missing ticket:', {
        eventId: event.id,
        ticketId: payload.ticketId
      });
      return;
    }

    const safeString = (value?: unknown) => {
      if (typeof value === 'string') {
        return value.trim();
      }
      if (value === null || value === undefined) {
        return '';
      }
      return String(value).trim();
    };

    // Send to contact email if available, otherwise client email. A suppressed
    // contact-facing notification leaves no primary recipient.
    const primaryEmail = shouldSendContactFacingTicketEmail(suppression)
      ? safeString(ticket.contact_email) || safeString(ticket.client_email)
      : '';
    // A suppressed internal audience leaves no assignee recipient.
    const assignedEmail = shouldSendInternalTicketEmail(suppression)
      ? safeString(ticket.assigned_to_email)
      : '';

    // Watchers are recipients too: a suppressed contact-facing email with no assignee must still
    // reach the internal watchers.
    const hasActiveWatchers = extractActiveWatcherEmails(ticket.attributes).length > 0;
    const mailsContactGroup = shouldSendContactFacingTicketEmail(suppression) && Boolean(ticket.contact_group_id);

    // Board notification rules (trigger: created): one-shot queue alert to the rule's users and
    // teams. Never assigns and never touches the watch list. Skipped for the assignee and the
    // actor, and for active internal watchers (who already get the standard ticket-created email).
    let boardRuleRecipients: ResolvedRecipient[] = [];
    // Plain addresses (e.g. a distribution list) are not Alga principals: they are never passed to
    // the visibility filter. They skip the primary contact/client, the assignee and every active
    // watcher, because those audiences already get their standard email.
    let boardRuleAddresses: AddressRecipient[] = [];
    if (ticket.board_id && shouldSendInternalTicketEmail(suppression)) {
      const { emailUsers: resolved, emailAddresses: addresses } = await resolveBoardNotificationAudience(
        db,
        tenantId,
        { kind: 'created', boardId: ticket.board_id },
        {
          excludeUserIds: [ticket.assigned_to, creatorUserId],
          ticketContext: buildBoardNotificationTicketContext(ticket),
        }
      );
      if (resolved.length > 0) {
        // Dedupe against EVERY active watcher, whatever their rendering: an out-of-scope seat
        // technician who watches is mailed by the watcher block and must not get this one too.
        const watchingEmails = new Set(extractActiveWatcherEmails(ticket.attributes).map(normalizeRecipientEmail));
        const notWatchers = resolved.filter(
          (recipient) => !watchingEmails.has(normalizeRecipientEmail(recipient.email))
        );
        boardRuleRecipients = notWatchers.length > 0
          ? await filterRecipientsWhoCanReadTicket(db, tenantId, payload.ticketId, notWatchers)
          : [];
      }
      if (addresses.length > 0) {
        const alreadyAddressed = new Set<string>(
          [
            safeString(ticket.contact_email),
            safeString(ticket.client_email),
            assignedEmail || safeString(ticket.assigned_to_email),
            ...extractActiveWatcherEmails(ticket.attributes),
          ]
            .filter(Boolean)
            .map(normalizeRecipientEmail)
        );
        boardRuleAddresses = addresses.filter(
          (address) => !alreadyAddressed.has(normalizeRecipientEmail(address.email))
        );
      }
    }

    if (
      !primaryEmail &&
      !assignedEmail &&
      !hasActiveWatchers &&
      !mailsContactGroup &&
      boardRuleRecipients.length === 0 &&
      boardRuleAddresses.length === 0
    ) {
      logger.warn('Could not send ticket created email - missing contact, client, assigned user, and watcher emails:', {
        eventId: event.id,
        ticketId: payload.ticketId
      });
      return;
    }

    if (!primaryEmail && shouldSendContactFacingTicketEmail(suppression)) {
      logger.warn('Ticket created email missing contact and client emails, falling back to other recipients only:', {
        eventId: event.id,
        ticketId: payload.ticketId
      });
    }

    const { baseTicketContext, priorityName, boardName, internalUrl, portalUrl, descriptionAttachments } =
      await buildTicketSummaryEmailContext(db, tenantId, ticket, creatorUserId);

    const buildContext = (url: string) => ({
      ticket: {
        ...baseTicketContext,
        url
      }
    });

    const replyContext = {
      ticketId: ticket.ticket_id || payload.ticketId,
      threadId: ticket.email_metadata?.threadId
    };
    const emailSubject = `New Ticket • ${ticket.title} (${priorityName})`;
    const emailEntityContext = {
      entityType: 'ticket',
      entityId: ticket.ticket_id || payload.ticketId
    };
    const primaryContactId =
      safeString(ticket.contact_email) && ticket.contact_name_id ? String(ticket.contact_name_id).trim() : undefined;
    const sentEmails = new Set<string>();
    const reachedEmails = new Set<string>();
    const sendIfUnique = async (
      params: TicketNotificationParams,
      subtypeName: string,
      recipientUserId?: string | null
    ) => {
      const email = params.to?.trim();
      if (!isValidEmail(email)) {
        return;
      }

      const key = normalizeRecipientEmail(email);
      if (sentEmails.has(key)) {
        return;
      }

      sentEmails.add(key);
      // Every template this handler sends (ticket-created, its client variant and
      // ticket-board-created) renders the description, so its inline images ride along.
      const sent = await sendNotificationIfEnabled({
        ...params,
        attachments: params.attachments ?? descriptionAttachments,
        audienceContent: TICKET_FACTS_AUDIENCE,
        mailClass: 'ticket',
        boardId: params.boardId ?? ticket.board_id,
      }, subtypeName, recipientUserId ?? undefined);
      if (sent) reachedEmails.add(key);
    };
    const activeWatcherEmails = extractActiveWatcherEmails(ticket.attributes);

    // Send to primary recipient (contact or client) - external user, no userId
    if (isValidEmail(primaryEmail)) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        contactId: primaryContactId,
        to: primaryEmail,
        addressedAs: 'client',
        subject: emailSubject,
        template: 'ticket-created',
        context: buildContext(portalUrl),
        replyContext,
      }, 'Ticket Created');
    }

    // Send to assigned user if different from primary recipient
    if (isValidEmail(assignedEmail) && assignedEmail !== primaryEmail) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        to: assignedEmail,
        addressedAs: 'msp',
        subject: emailSubject,
        template: 'ticket-created',
        context: buildContext(internalUrl),
        replyContext,
      }, 'Ticket Created', ticket.assigned_to);
    }

    for (const recipient of boardRuleRecipients) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        to: recipient.email,
        addressedAs: 'msp',
        subject: `New Ticket on ${boardName} • ${ticket.title} (${priorityName})`,
        template: 'ticket-board-created',
        context: buildContext(internalUrl),
        replyContext,
      }, 'Board Ticket Created', recipient.userId);
    }

    // Address recipients: same template and subtype as users, no recipientUserId (no principal, so
    // no per-user preference). `issueReplyToken: false` keeps the thread headers but mints no
    // reply token, so a reply is matched by thread headers, which check the sender.
    for (const address of boardRuleAddresses) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        to: address.email,
        addressedAs: 'msp',
        subject: `New Ticket on ${boardName} • ${ticket.title} (${priorityName})`,
        template: 'ticket-board-created',
        context: buildContext(internalUrl),
        replyContext: { ...replyContext, issueReplyToken: false },
      }, 'Board Ticket Created');
    }
    if (boardRuleAddresses.length > 0) {
      // Never log the addresses themselves.
      logger.info('[TicketEmailSubscriber] Sent board notification rule emails to address recipients (ticket created)', {
        eventId: event.id,
        ticketId: payload.ticketId,
        boardId: ticket.board_id,
        addressCount: boardRuleAddresses.length,
      });
    }

    // LEVERAGE: pattern watcher-block-classification — internal-watcher classification and the per-watcher send loop are repeated at each ticket event handler.
    const internalWatcherEmails = await resolveInternalWatcherEmails(db, tenantId, activeWatcherEmails, { ticketId: payload.ticketId });
    await sendOneEmailPerWatcher(
      activeWatcherEmails,
      async (watcherEmail) => {
        const isInternalWatcher = internalWatcherEmails.has(normalizeRecipientEmail(watcherEmail));
        if (!shouldSendTicketWatcherEmail(suppression, isInternalWatcher)) {
          logger.debug('[TicketEmailSubscriber] Skipped ticket created watcher email due to suppression', {
            eventId: event.id,
            ticketId: payload.ticketId,
            tenantId,
            watcherType: isInternalWatcher ? 'internal' : 'external',
          });
          return;
        }
        await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          to: watcherEmail,
          addressedAs: isInternalWatcher ? 'msp' : 'client',
          subject: emailSubject,
          template: 'ticket-created',
          context: buildContext(isInternalWatcher ? internalUrl : portalUrl),
          replyContext,
        }, 'Ticket Created');
      },
      {
        excludeEmails: sentEmails,
      }
    );

    if (mailsContactGroup) {
      await sendContactGroupCopies({
        db,
        tenantId,
        ticket,
        notification: 'created',
        isReached: (email) => reachedEmails.has(email),
        send: (member) => sendIfUnique({
          tenantId,
          ...emailEntityContext,
          contactId: member.contactId,
          recipientClientId: ticket.client_id || undefined,
          to: member.email,
          addressedAs: 'client',
          subject: emailSubject,
          template: 'ticket-created',
          context: buildContext(portalUrl),
          replyContext,
        }, 'Ticket Created'),
      });
    }

  } catch (error) {
    logger.error('Error handling ticket created event:', {
      error,
      eventId: event.id,
      ticketId: payload.ticketId
    });
    throw error;
  }
}

/**
 * Board notification rules (trigger: status entered). Sends one email per rule recipient,
 * immediately — deliberately bypassing NotificationAccumulator so a status change is never
 * merged into a later digest. Not fired at creation; never assigns or touches the watch list.
 */
async function handleTicketStatusChanged(event: { id?: string; payload: any }): Promise<void> {
  const { payload } = event;
  const { tenantId } = payload;
  const actorUserId = payload.actorUserId || payload.userId;
  const suppression = resolveTicketNotificationSuppression(payload);

  try {
    if (!shouldSendInternalTicketEmail(suppression)) {
      return;
    }
    const db = await getConnection(tenantId);
    const ticket = await fetchTicketForEmail(db, tenantId, payload.ticketId);
    if (!ticket?.board_id) {
      return;
    }

    const enteredStatusId: string = payload.newStatusId ?? ticket.status_id;
    const assignees = await getAllTicketAssignees(db, tenantId, payload.ticketId);
    const { emailUsers: resolved, emailAddresses: addresses } = await resolveBoardNotificationAudience(
      db,
      tenantId,
      { kind: 'status_entered', statusId: enteredStatusId },
      {
        excludeUserIds: [...assignees, actorUserId],
        ticketContext: buildBoardNotificationTicketContext(ticket),
      }
    );
    if (resolved.length === 0 && addresses.length === 0) {
      return;
    }

    // Active watchers already follow the ticket and get the standard update emails.
    const watcherEmails = extractActiveWatcherEmails(ticket.attributes);
    // Dedupe against every active watcher, whatever their rendering (see handleTicketCreated).
    const watchingEmails = new Set(watcherEmails.map(normalizeRecipientEmail));
    const notWatchers = resolved.filter(
      (recipient) => !watchingEmails.has(normalizeRecipientEmail(recipient.email))
    );
    // Only principals go through the visibility filter. Plain addresses have no principal to check.
    const recipients = notWatchers.length > 0
      ? await filterRecipientsWhoCanReadTicket(db, tenantId, payload.ticketId, notWatchers)
      : [];

    // Plain addresses skip any active watcher (internal or external) and the actor and assignees.
    const excludedEmails = new Set<string>(watcherEmails.map(normalizeRecipientEmail));
    const excludedUserIds = [...assignees, actorUserId].filter(Boolean) as string[];
    if (addresses.length > 0 && excludedUserIds.length > 0) {
      const excludedUsers = await tenantDb(db, tenantId)
        .table('users')
        .select('email')
        .whereIn('user_id', excludedUserIds);
      for (const row of excludedUsers) {
        if (row.email) excludedEmails.add(normalizeRecipientEmail(row.email));
      }
    }
    const recipientAddresses = addresses.filter(
      (address) => !excludedEmails.has(normalizeRecipientEmail(address.email))
    );
    if (recipients.length === 0 && recipientAddresses.length === 0) {
      return;
    }

    const { baseTicketContext, priorityName, boardName, internalUrl, descriptionAttachments } =
      await buildTicketSummaryEmailContext(db, tenantId, ticket, actorUserId);

    const statusNames = await tenantDb(db, tenantId).table('statuses')
      .select('status_id', 'name')
      .whereIn('status_id', [enteredStatusId, payload.previousStatusId].filter(Boolean));
    const statusNameById = new Map<string, string>(
      statusNames.map((row: { status_id: string; name: string }) => [row.status_id, row.name])
    );
    const enteredStatus = statusNameById.get(enteredStatusId) || baseTicketContext.status;
    const previousStatus = statusNameById.get(payload.previousStatusId) || 'Unknown';

    const context = {
      ticket: {
        ...baseTicketContext,
        status: enteredStatus,
        enteredStatus,
        previousStatus,
        url: internalUrl,
      },
    };
    const sentEmails = new Set<string>();
    const statusSubject = `Ticket Entered ${enteredStatus} on ${boardName} • ${ticket.title} (${priorityName})`;
    for (const recipient of recipients) {
      const key = normalizeRecipientEmail(recipient.email);
      if (!isValidEmail(recipient.email) || sentEmails.has(key)) continue;
      sentEmails.add(key);
      await sendNotificationIfEnabled({
        tenantId,
        entityType: 'ticket',
        entityId: ticket.ticket_id || payload.ticketId,
        to: recipient.email,
        addressedAs: 'msp',
        subject: statusSubject,
        template: 'ticket-board-status-entered',
        context,
        attachments: descriptionAttachments,
        audienceContent: TICKET_FACTS_AUDIENCE,
        mailClass: 'ticket',
        boardId: ticket.board_id,
      }, 'Board Ticket Status Entered', recipient.userId);
    }

    // Address recipients: immediate, no recipientUserId (no principal, no per-user preference).
    // Thread headers are kept so a reply is checked against the sender; no reply token is issued.
    let addressesSent = 0;
    for (const address of recipientAddresses) {
      const key = normalizeRecipientEmail(address.email);
      if (!isValidEmail(address.email) || sentEmails.has(key) || excludedEmails.has(key)) continue;
      sentEmails.add(key);
      await sendNotificationIfEnabled({
        tenantId,
        entityType: 'ticket',
        entityId: ticket.ticket_id || payload.ticketId,
        to: address.email,
        addressedAs: 'msp',
        subject: statusSubject,
        template: 'ticket-board-status-entered',
        context,
        attachments: descriptionAttachments,
        audienceContent: TICKET_FACTS_AUDIENCE,
        mailClass: 'ticket',
        boardId: ticket.board_id,
        replyContext: {
          ticketId: ticket.ticket_id || payload.ticketId,
          threadId: ticket.email_metadata?.threadId,
          issueReplyToken: false,
        },
      }, 'Board Ticket Status Entered');
      addressesSent += 1;
    }
    if (addressesSent > 0) {
      // Never log the addresses themselves.
      logger.info('[TicketEmailSubscriber] Sent board notification rule emails to address recipients (status entered)', {
        eventId: event.id,
        ticketId: payload.ticketId,
        boardId: ticket.board_id,
        addressCount: addressesSent,
      });
    }
  } catch (error) {
    logger.error('Error handling ticket status changed email:', {
      eventId: event.id,
      ticketId: payload.ticketId,
      error,
    });
    throw error;
  }
}

/**
 * Handle ticket updated events
 */
async function handleTicketUpdated(event: TicketUpdatedEvent): Promise<void> {
  console.log('[EmailSubscriber] Starting ticket update handler:', {
    eventId: event.id,
    ticketId: event.payload.ticketId,
    changes: event.payload.changes
  });

  const { payload } = event;
  const { tenantId } = payload;
  if (payload.contactGroupOnly) return;
  // Resolve userId from domain-specific field (updatedByUserId) or base field (actorUserId),
  // falling back to legacy userId for backward compatibility
  const updaterUserId = (payload as any).updatedByUserId || payload.actorUserId || (payload as any).userId;
  const accumulator = NotificationAccumulator.getInstance();

  if (accumulator.isReady()) {
    logger.debug('[TicketEmailSubscriber] Routing ticket update through accumulator', {
      ticketId: payload.ticketId,
      tenantId
    });

    await accumulator.accumulate({
      tenantId,
      ticketId: payload.ticketId,
      eventType: 'TICKET_UPDATED',
      userId: updaterUserId || '',
      payload: payload as unknown as Record<string, unknown>,
    });
    return;
  }

  try {
    console.log('[EmailSubscriber] Creating tenant database connection:', {
      tenantId,
      ticketId: payload.ticketId
    });
    const db = await getConnection(tenantId);
    const suppression = resolveTicketNotificationSuppression(payload);

    console.log('[EmailSubscriber] Fetching ticket details from database:', {
      ticketId: payload.ticketId,
      tenantId
    });
    // Get ticket details with all required fields
    const ticket = await fetchTicketForEmail(db, tenantId, payload.ticketId);

    if (!ticket) {
      console.warn('[EmailSubscriber] Could not find ticket:', {
        eventId: event.id,
        ticketId: payload.ticketId
      });
      return;
    }

    const safeString = (value?: unknown) => {
      if (typeof value === 'string') {
        return value.trim();
      }
      if (value === null || value === undefined) {
        return '';
      }
      return String(value).trim();
    };

    // Send to contact email if available, otherwise client email
    const primaryEmail = safeString(ticket.contact_email) || safeString(ticket.client_email);
    const assignedEmail = safeString(ticket.assigned_to_email);
    const primaryContactId =
      safeString(ticket.contact_email) && ticket.contact_name_id ? String(ticket.contact_name_id).trim() : undefined;
    const emailEntityContext = {
      entityType: 'ticket',
      entityId: ticket.ticket_id || payload.ticketId
    };

    console.log('[EmailSubscriber] Found ticket:', {
      ticketId: ticket.ticket_id,
      title: ticket.title,
      clientId: ticket.client_id,
      primaryEmail: primaryEmail || 'none',
      assignedEmail: assignedEmail || 'none',
      status: ticket.status_name
    });

    const emailTimeZone = await resolveEffectiveTimeZone(db, tenantId, updaterUserId);
    // Shared context reused across recipients; use tenant default locale
    // (falls back to system default 'en').
    const emailLocale = await getTenantDefaultLocale(tenantId);

    const priorityName = safeString(ticket.priority_name) || 'Unspecified';
    const statusName = safeString(ticket.status_name) || 'Unknown';
    const metaLine = `Ticket #${ticket.ticket_number} · ${priorityName} Priority · ${statusName}`;
    const priorityColor = safeString(ticket.priority_color) || '#8A4DEA';

    const clientName = safeString(ticket.client_name) || 'Unassigned Client';

    const assignedToName = safeString(ticket.assigned_to_name) || 'Unassigned';
    const assignedToEmailDisplay = assignedToName === 'Unassigned'
      ? 'Not assigned'
      : assignedEmail || 'Not provided';
    const assignedDetails = assignedToName === 'Unassigned'
      ? 'Unassigned'
      : assignedEmail
        ? `${assignedToName} (${assignedEmail})`
        : assignedToName;

    const requesterName = safeString(ticket.contact_name) || 'Not specified';
    const requesterEmail = safeString(ticket.contact_email) || 'Not provided';
    const requesterPhone = safeString(ticket.contact_phone) || 'Not provided';
    const requesterContactParts: string[] = [];
    if (requesterEmail && requesterEmail !== 'Not provided') {
      requesterContactParts.push(requesterEmail);
    }
    if (requesterPhone && requesterPhone !== 'Not provided') {
      requesterContactParts.push(requesterPhone);
    }
    const requesterDetailsParts: string[] = [];
    if (requesterName && requesterName !== 'Not specified') {
      requesterDetailsParts.push(requesterName);
    }
    requesterDetailsParts.push(...requesterContactParts);
    const requesterContact = requesterContactParts.length > 0 ? requesterContactParts.join(' · ') : 'Not provided';
    const requesterDetails = requesterDetailsParts.length > 0 ? requesterDetailsParts.join(' · ') : 'Not specified';

    const boardName = safeString(ticket.board_name) || 'Not specified';
    const categoryName = safeString(ticket.category_name);
    const subcategoryName = safeString(ticket.subcategory_name);
    const categoryDetails = categoryName && subcategoryName
      ? `${categoryName} / ${subcategoryName}`
      : categoryName || subcategoryName || 'Not categorized';

    const locationSegments: string[] = [];
    const locationName = safeString(ticket.location_name);
    if (locationName) {
      locationSegments.push(locationName);
    }
    const addressLines = [displayAddressField(safeString(ticket.address_line1)), safeString(ticket.address_line2)].filter(Boolean);
    const cityState = [displayAddressField(safeString(ticket.city)), safeString(ticket.state_province)].filter(Boolean).join(', ');
    const postalCountry = [safeString(ticket.postal_code), displayCountry(undefined, safeString(ticket.country_code))].filter(Boolean).join(' ');
    const locationDetailsParts = [...addressLines];
    if (cityState) {
      locationDetailsParts.push(cityState);
    }
    if (postalCountry) {
      locationDetailsParts.push(postalCountry);
    }
    if (locationDetailsParts.length > 0) {
      locationSegments.push(locationDetailsParts.join(' · '));
    }
    const locationSummary = locationSegments.length > 0 ? locationSegments.join(' • ') : 'Not specified';

    const rawDescription = await resolveTicketRawDescription(ticket as Record<string, unknown>);
    // The ticket-updated templates show the change list, not the description, so
    // its images are not inlined here (they would ride along as orphan parts).
    const descriptionParts = await buildTicketDescriptionEmailParts({
      db,
      tenantId,
      ticketId: payload.ticketId,
      rawDescription,
      inlineImages: false,
    });
    const description = descriptionParts.text;

    // Format changes with database lookups
    const changeItems = await resolveChangeItems(db, payload.changes || {}, tenantId, emailTimeZone, emailLocale);
    const formattedChanges = renderChangeItemsHtml(changeItems);

    // Get updater's name
    const updater = updaterUserId
      ? await tenantDb(db, tenantId).table('users')
          .where({ user_id: updaterUserId })
          .first()
      : null;

    const { internalUrl, portalUrl } = await resolveTicketLinks(db, tenantId, ticket.ticket_id, ticket.ticket_number);

    const baseTicketContext = {
      id: ticket.ticket_number,
      title: ticket.title,
      description,
      descriptionHtml: descriptionParts.html,
      priority: priorityName,
      priorityColor,
      status: statusName,
      metaLine,
      clientName,
      assignedToName,
      assignedToEmail: assignedToEmailDisplay,
      assignedDetails,
      requesterName,
      requesterEmail,
      requesterPhone,
      requesterContact,
      requesterDetails,
      board: boardName,
      category: categoryName || 'Not categorized',
      subcategory: subcategoryName || 'Not specified',
      categoryDetails,
      locationSummary,
      changes: formattedChanges,
      changeItems,
      updatedBy: updater ? `${updater.first_name} ${updater.last_name}` : 'System'
    };

    const buildContext = (url: string) => ({
      ticket: {
        ...baseTicketContext,
        url
      }
    });
    const activeWatcherEmails = extractActiveWatcherEmails(ticket.attributes);

    logger.debug('[TicketEmailSubscriber] Accumulator not ready, sending immediately', {
      ticketId: payload.ticketId,
      tenantId
    });
    const sentEmails = new Set<string>();
    const reachedEmails = new Set<string>();
    const sendIfUnique = async (
      params: TicketNotificationParams,
      subtypeName: string,
      recipientUserId?: string | null
    ) => {
      const email = params.to?.trim();
      if (!isValidEmail(email)) {
        return;
      }

      const key = normalizeRecipientEmail(email);
      if (sentEmails.has(key)) {
        return;
      }

      sentEmails.add(key);
      const sent = await sendNotificationIfEnabled({ ...params, audienceContent: TICKET_FACTS_AUDIENCE, mailClass: 'ticket', boardId: params.boardId ?? ticket.board_id }, subtypeName, recipientUserId ?? undefined);
      if (sent) reachedEmails.add(key);
    };

    // Send to primary recipient (contact or client) - external user, no userId
    if (!shouldSendContactFacingTicketEmail(suppression)) {
      logger.debug('[TicketEmailSubscriber] Skipped ticket updated contact notification due to suppression', {
        eventId: event.id,
        ticketId: payload.ticketId,
        tenantId,
      });
    } else if (isValidEmail(primaryEmail)) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        contactId: primaryContactId,
        to: primaryEmail,
        addressedAs: 'client',
        subject: `Ticket Updated: ${ticket.title}`,
        template: 'ticket-updated',
        context: buildContext(portalUrl),
        replyContext: {
          ticketId: ticket.ticket_id || payload.ticketId,
          threadId: ticket.email_metadata?.threadId
        },
      }, 'Ticket Updated');
    }

    // Send to assigned user if different from primary recipient
    if (!shouldSendInternalTicketEmail(suppression)) {
      logger.debug('[TicketEmailSubscriber] Skipped ticket updated internal email notifications due to suppression', {
        eventId: event.id,
        ticketId: payload.ticketId,
        tenantId,
      });
    } else if (isValidEmail(assignedEmail) && assignedEmail !== primaryEmail) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        to: assignedEmail,
        addressedAs: 'msp',
        subject: `Ticket Updated: ${ticket.title}`,
        template: 'ticket-updated',
        context: buildContext(internalUrl),
        replyContext: {
          ticketId: ticket.ticket_id || payload.ticketId,
          threadId: ticket.email_metadata?.threadId
        },
      }, 'Ticket Updated', ticket.assigned_to);
    }

    // Get and notify all additional resources
    const additionalResources = await fetchAdditionalTicketResources(db, tenantId, payload.ticketId);

    if (shouldSendInternalTicketEmail(suppression)) {
      // Send to all additional resources
      for (const resource of additionalResources) {
        if (isValidEmail(resource.email)) {
          await sendIfUnique({
            tenantId,
            ...emailEntityContext,
            to: resource.email ?? '',
            addressedAs: 'msp',
            subject: `Ticket Updated: ${ticket.title}`,
            template: 'ticket-updated',
            context: buildContext(internalUrl),
            replyContext: {
              ticketId: ticket.ticket_id || payload.ticketId,
              threadId: ticket.email_metadata?.threadId
            },
          }, 'Ticket Updated', resource.user_id);
        }
      }
    }

    // LEVERAGE: pattern watcher-block-classification — internal-watcher classification and the per-watcher send loop are repeated at each ticket event handler.
    const internalWatcherEmails = await resolveInternalWatcherEmails(db, tenantId, activeWatcherEmails, { ticketId: payload.ticketId });
    await sendOneEmailPerWatcher(
      activeWatcherEmails,
      async (watcherEmail) => {
        const isInternalWatcher = internalWatcherEmails.has(normalizeRecipientEmail(watcherEmail));
        if (!shouldSendTicketWatcherEmail(suppression, isInternalWatcher)) {
          logger.debug('[TicketEmailSubscriber] Skipped ticket updated watcher email due to suppression', {
            eventId: event.id,
            ticketId: payload.ticketId,
            tenantId,
            watcherType: isInternalWatcher ? 'internal' : 'external',
          });
          return;
        }

        await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          to: watcherEmail,
          addressedAs: isInternalWatcher ? 'msp' : 'client',
          subject: `Ticket Updated: ${ticket.title}`,
          template: 'ticket-updated',
          context: buildContext(isInternalWatcher ? internalUrl : portalUrl),
          replyContext: {
            ticketId: ticket.ticket_id || payload.ticketId,
            threadId: ticket.email_metadata?.threadId
          },
        }, 'Ticket Updated');
      },
      {
        excludeEmails: sentEmails,
      }
    );

    if (shouldSendContactFacingTicketEmail(suppression)) {
      await sendContactGroupCopies({
        db,
        tenantId,
        ticket,
        notification: 'updated',
        isReached: (email) => reachedEmails.has(email),
        send: (member) => sendIfUnique({
          tenantId,
          ...emailEntityContext,
          contactId: member.contactId,
          recipientClientId: ticket.client_id || undefined,
          to: member.email,
          addressedAs: 'client',
          subject: `Ticket Updated: ${ticket.title}`,
          template: 'ticket-updated',
          context: buildContext(portalUrl),
          replyContext: {
            ticketId: ticket.ticket_id || payload.ticketId,
            threadId: ticket.email_metadata?.threadId
          },
        }, 'Ticket Updated'),
      });
    }

  } catch (error) {
    logger.error('Error handling ticket updated event:', {
      error,
      eventId: event.id,
      ticketId: payload.ticketId
    });
    throw error;
  }
}

/**
 * Resolve bundled updates into one group per update: the updater (never a raw id),
 * the local timestamp, and that update's change items.
 */
async function resolveAccumulatedChangeGroups(
  db: any,
  accumulatedChanges: AccumulatedChange[],
  tenantId: string,
  timeZone: string = 'UTC',
  locale: string = 'en'
): Promise<EmailChangeGroup[]> {
  const groups: EmailChangeGroup[] = [];

  for (const changeSet of accumulatedChanges) {
    const updater = changeSet.userId
      ? await tenantDb(db, tenantId).table('users')
          .where({ user_id: changeSet.userId })
          .first()
      : null;
    // Never render a raw id: no user row (or no userId at all) reads as System.
    const updatedBy = updater
      ? `${updater.first_name} ${updater.last_name}`
      : 'System';

    const updatedAt = new Date(changeSet.timestamp).toLocaleString(locale, {
      month: 'short',
      day: '2-digit',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone,
      timeZoneName: 'short'
    });

    const items = await resolveChangeItems(db, changeSet.changes, tenantId, timeZone, locale);
    groups.push({ updatedBy, updatedAt, items });
  }

  return groups;
}

/**
 * Flatten bundled updates for {{#each ticket.changeItems}}: the first item of each
 * update carries its updater and time so a template can print a heading there.
 */
function flattenChangeGroups(groups: EmailChangeGroup[]): EmailChangeItem[] {
  return groups.flatMap((group) =>
    group.items.map((item, index) =>
      index === 0 ? { ...item, updatedBy: group.updatedBy, updatedAt: group.updatedAt } : item
    )
  );
}

/**
 * The legacy `ticket.changes` fragment for bundled updates: each updater gets a
 * header (name · timestamp) followed by a list of field changes.
 */
function renderChangeGroupsHtml(groups: EmailChangeGroup[]): string {
  return groups.map((group, i) => {
    const sectionStyle = i === groups.length - 1 ? CHANGE_SECTION_LAST_STYLE : CHANGE_SECTION_STYLE;
    const header = `<div style="${CHANGE_SECTION_HEADER_STYLE}">${escapeHtml(group.updatedBy)} <span style="${CHANGE_SECTION_TIMESTAMP_STYLE}">· ${escapeHtml(group.updatedAt)}</span></div>`;
    return `<div style="${sectionStyle}">${header}${renderChangeItemsHtml(group.items)}</div>`;
  }).join('');
}

/**
 * Format multiple accumulated changes into the legacy `ticket.changes` HTML fragment.
 */
async function formatAccumulatedChanges(
  db: any,
  accumulatedChanges: AccumulatedChange[],
  tenantId: string,
  timeZone: string = 'UTC',
  locale: string = 'en'
): Promise<string> {
  return renderChangeGroupsHtml(await resolveAccumulatedChangeGroups(db, accumulatedChanges, tenantId, timeZone, locale));
}

/** Display string for the "Updated By" row of an accumulated-update email. */
async function resolveUpdatedByDisplay(
  db: any,
  tenantId: string,
  accumulatedChanges: AccumulatedChange[]
): Promise<string> {
  const uniqueUpdaterIds = Array.from(
    new Set(
      accumulatedChanges
        .map((c) => c.userId)
        .filter((id): id is string => Boolean(id))
    )
  );
  if (uniqueUpdaterIds.length === 0) return 'System';
  const updaterRows = await tenantDb(db, tenantId).table('users')
    .whereIn('user_id', uniqueUpdaterIds)
    .select('user_id', 'first_name', 'last_name');
  const idToName = new Map<string, string>(
    updaterRows.map((u: { user_id: string; first_name: string; last_name: string }) => [
      u.user_id,
      `${u.first_name} ${u.last_name}`,
    ])
  );
  // An id with no user row (deleted user, legacy non-user id) reads as System, never a UUID.
  return Array.from(new Set(uniqueUpdaterIds.map((id) => idToName.get(id) ?? 'System'))).join(', ');
}

/**
 * Handle accumulated ticket updates - called by the NotificationAccumulator flush
 */
export async function handleAccumulatedTicketUpdates(notification: PendingNotification): Promise<void> {
  const { tenantId, ticketId, eventType, accumulatedEvents } = notification;

  logger.info('[TicketEmailSubscriber] Processing accumulated ticket updates', {
    tenantId,
    ticketId,
    eventType,
    eventCount: accumulatedEvents.length
  });

  try {
    if (eventType === 'TICKET_ASSIGNED') {
      const latestEvent = accumulatedEvents[accumulatedEvents.length - 1];
      if (!latestEvent) {
        logger.warn('[TicketEmailSubscriber] Missing accumulated ticket assignment payload', {
          tenantId,
          ticketId,
        });
        return;
      }

      await sendTicketAssignedNotifications(
        `accumulated:${tenantId}:${ticketId}:${latestEvent.timestamp}`,
        latestEvent.payload as TicketAssignedEvent['payload']
      );
      return;
    }

    const db = await getConnection(tenantId);
    // Pairing is fixed by the published event, not mutable delivery-time settings.
    const suppression = resolveAccumulatedTicketNotificationSuppression(accumulatedEvents);

    // Get current ticket details (may have changed since accumulation started)
    const ticket = await getCachedTicketForEmail(db, tenantId, ticketId);

    if (!ticket) {
      logger.warn('[TicketEmailSubscriber] Could not find ticket for accumulated notification:', {
        ticketId,
        tenantId
      });
      return;
    }

    // Internal recipients (assignee, additional resources, internal watchers)
    // keep today's rule below (every()-based) and see every change in the
    // batch; contact-facing recipients (the primary contact, external
    // watchers) only ever see the subset `contactFacingChanges` carries. See
    // splitAccumulatedChangesForContact for why the two differ.
    const { allChanges: accumulatedChanges, contactFacingChanges } = splitAccumulatedChangesForContact(
      accumulatedEvents,
    );

    if (accumulatedChanges.length === 0) {
      logger.info('[TicketEmailSubscriber] Skipping accumulated ticket update with no changes', {
        tenantId,
        ticketId,
        eventType,
      });
      return;
    }

    const safeString = (value?: unknown) => {
      if (typeof value === 'string') {
        return value.trim();
      }
      if (value === null || value === undefined) {
        return '';
      }
      return String(value).trim();
    };

    const priorityName = safeString(ticket.priority_name) || 'Unspecified';
    const statusName = safeString(ticket.status_name) || 'Unknown';
    const metaLine = `Ticket #${ticket.ticket_number} · ${priorityName} Priority · ${statusName}`;
    const priorityColor = safeString(ticket.priority_color) || '#8A4DEA';
    const clientName = safeString(ticket.client_name) || 'Unassigned Client';

    const assignedToName = safeString(ticket.assigned_to_name) || 'Unassigned';
    const assignedEmail = safeString(ticket.assigned_to_email);
    const assignedToEmailDisplay = assignedToName === 'Unassigned'
      ? 'Not assigned'
      : assignedEmail || 'Not provided';
    const assignedDetails = assignedToName === 'Unassigned'
      ? 'Unassigned'
      : assignedEmail
        ? `${assignedToName} (${assignedEmail})`
        : assignedToName;

    const requesterName = safeString(ticket.contact_name) || 'Not specified';
    const requesterEmail = safeString(ticket.contact_email) || 'Not provided';
    const requesterPhone = safeString(ticket.contact_phone) || 'Not provided';
    const requesterContactParts: string[] = [];
    if (requesterEmail && requesterEmail !== 'Not provided') {
      requesterContactParts.push(requesterEmail);
    }
    if (requesterPhone && requesterPhone !== 'Not provided') {
      requesterContactParts.push(requesterPhone);
    }
    const requesterDetailsParts: string[] = [];
    if (requesterName && requesterName !== 'Not specified') {
      requesterDetailsParts.push(requesterName);
    }
    requesterDetailsParts.push(...requesterContactParts);
    const requesterContact = requesterContactParts.length > 0 ? requesterContactParts.join(' · ') : 'Not provided';
    const requesterDetails = requesterDetailsParts.length > 0 ? requesterDetailsParts.join(' · ') : 'Not specified';

    const boardName = safeString(ticket.board_name) || 'Not specified';
    const categoryName = safeString(ticket.category_name);
    const subcategoryName = safeString(ticket.subcategory_name);
    const categoryDetails = categoryName && subcategoryName
      ? `${categoryName} / ${subcategoryName}`
      : categoryName || subcategoryName || 'Not categorized';

    const locationSegments: string[] = [];
    const locationName = safeString(ticket.location_name);
    if (locationName) {
      locationSegments.push(locationName);
    }
    const addressLines = [displayAddressField(safeString(ticket.address_line1)), safeString(ticket.address_line2)].filter(Boolean);
    const cityState = [displayAddressField(safeString(ticket.city)), safeString(ticket.state_province)].filter(Boolean).join(', ');
    const postalCountry = [safeString(ticket.postal_code), displayCountry(undefined, safeString(ticket.country_code))].filter(Boolean).join(' ');
    const locationDetailsParts = [...addressLines];
    if (cityState) {
      locationDetailsParts.push(cityState);
    }
    if (postalCountry) {
      locationDetailsParts.push(postalCountry);
    }
    if (locationDetailsParts.length > 0) {
      locationSegments.push(locationDetailsParts.join(' · '));
    }
    const locationSummary = locationSegments.length > 0 ? locationSegments.join(' • ') : 'Not specified';

    const rawDescription = await resolveTicketRawDescription(ticket as Record<string, unknown>);
    // The ticket-updated templates show the change list, not the description, so
    // its images are not inlined here (they would ride along as orphan parts).
    const descriptionParts = await buildTicketDescriptionEmailParts({
      db,
      tenantId,
      ticketId,
      rawDescription,
      inlineImages: false,
    });
    const description = descriptionParts.text;

    // Resolve timezone for email formatting (tenant-level, no single userId for accumulated changes)
    const emailTimeZone = await resolveEffectiveTimeZone(db, tenantId);
    // Tenant-level locale (no single recipient); falls back to system default 'en'.
    const emailLocale = await getTenantDefaultLocale(tenantId);

    // Format all accumulated changes (internal recipients see this full set).
    const changeGroups = await resolveAccumulatedChangeGroups(db, accumulatedChanges, tenantId, emailTimeZone, emailLocale);
    const changeItems = flattenChangeGroups(changeGroups);
    const formattedChanges = renderChangeGroupsHtml(changeGroups);

    // The contact-facing subset — only ever smaller, often empty. When no event
    // in the batch asked for suppression it *is* the full set (the common case),
    // so the resolved groups are reused rather than resolved a second time: each
    // resolution costs a users lookup per change-set plus the change-item lookups.
    const contactChangeGroups = contactFacingChanges.length === accumulatedChanges.length
      ? changeGroups
      : contactFacingChanges.length > 0
        ? await resolveAccumulatedChangeGroups(db, contactFacingChanges, tenantId, emailTimeZone, emailLocale)
        : [];
    const contactChangesAreAllChanges = contactChangeGroups === changeGroups;
    const contactChangeItems = contactChangesAreAllChanges ? changeItems : flattenChangeGroups(contactChangeGroups);
    const contactFormattedChanges = contactChangesAreAllChanges ? formattedChanges : renderChangeGroupsHtml(contactChangeGroups);

    const updatedByDisplay = await resolveUpdatedByDisplay(db, tenantId, accumulatedChanges);
    // "Updated by" has to name the same people the copy's change list does: an agent
    // whose only change in the batch was suppressed for the contact (a status that rode
    // with a customer reply) is not in the contact's list and must not be in its byline.
    const contactUpdatedByDisplay = contactChangesAreAllChanges
      ? updatedByDisplay
      : await resolveUpdatedByDisplay(db, tenantId, contactFacingChanges);

    const { internalUrl, portalUrl } = await resolveTicketLinks(db, tenantId, ticket.ticket_id, ticket.ticket_number);

    const baseTicketContext = {
      id: ticket.ticket_number,
      title: ticket.title,
      description,
      descriptionHtml: descriptionParts.html,
      priority: priorityName,
      priorityColor,
      status: statusName,
      metaLine,
      clientName,
      assignedToName,
      assignedToEmail: assignedToEmailDisplay,
      assignedDetails,
      requesterName,
      requesterEmail,
      requesterPhone,
      requesterContact,
      requesterDetails,
      board: boardName,
      category: categoryName || 'Not categorized',
      subcategory: subcategoryName || 'Not specified',
      categoryDetails,
      locationSummary,
      updatedBy: updatedByDisplay,
    };

    // Internal recipients (assignee, additional resources, internal watchers):
    // every change in the batch, as before.
    const buildContext = (url: string) => ({
      ticket: {
        ...baseTicketContext,
        changes: formattedChanges,
        changeItems,
        updateCount: accumulatedChanges.length,
        url,
      },
    });
    // Contact-facing recipients (the primary contact, external watchers): only
    // the changes from events that did not suppress their copy.
    const buildContactContext = (url: string) => ({
      ticket: {
        ...baseTicketContext,
        changes: contactFormattedChanges,
        changeItems: contactChangeItems,
        updateCount: contactFacingChanges.length,
        updatedBy: contactUpdatedByDisplay,
        url,
      },
    });
    const activeWatcherEmails = extractActiveWatcherEmails(ticket.attributes);
    const primaryEmail = safeString(ticket.contact_email) || safeString(ticket.client_email);
    const primaryContactId =
      safeString(ticket.contact_email) && ticket.contact_name_id ? String(ticket.contact_name_id).trim() : undefined;
    const emailEntityContext = {
      entityType: 'ticket',
      entityId: ticket.ticket_id || ticketId,
    };
    const sentEmails = new Set<string>();
    const reachedEmails = new Set<string>();
    const sendIfUnique = async (
      params: TicketNotificationParams,
      subtypeName: string,
      recipientUserId?: string | null
    ) => {
      const email = params.to?.trim();
      if (!isValidEmail(email)) {
        return;
      }

      const key = normalizeRecipientEmail(email);
      if (sentEmails.has(key)) {
        return;
      }

      sentEmails.add(key);
      const sent = await sendNotificationIfEnabled({ ...params, audienceContent: TICKET_FACTS_AUDIENCE, mailClass: 'ticket', boardId: params.boardId ?? ticket.board_id }, subtypeName, recipientUserId ?? undefined);
      if (sent) reachedEmails.add(key);
    };

    // Build subject line indicating multiple updates if applicable
    const subjectSuffix = accumulatedChanges.length > 1 ? ` (${accumulatedChanges.length} updates)` : '';
    // The contact's copy only ever counts the changes it will actually show.
    const contactSubjectSuffix = contactFacingChanges.length > 1 ? ` (${contactFacingChanges.length} updates)` : '';

    if (!shouldSendContactFacingTicketEmail(suppression) || contactFacingChanges.length === 0) {
      logger.debug('[TicketEmailSubscriber] Skipped accumulated ticket updated contact notification due to suppression', {
        ticketId,
        tenantId,
      });
    } else if (isValidEmail(primaryEmail)) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        contactId: primaryContactId,
        to: primaryEmail,
        addressedAs: 'client',
        subject: `Ticket Updated: ${ticket.title}${contactSubjectSuffix}`,
        template: 'ticket-updated',
        context: buildContactContext(portalUrl),
        replyContext: {
          ticketId: ticket.ticket_id || ticketId,
          threadId: ticket.email_metadata?.threadId
        },
      }, 'Ticket Updated');
    }

    if (!shouldSendInternalTicketEmail(suppression)) {
      logger.debug('[TicketEmailSubscriber] Skipped accumulated ticket updated internal email notifications due to suppression', {
        ticketId,
        tenantId,
      });
    } else if (isValidEmail(assignedEmail) && assignedEmail !== primaryEmail) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        to: assignedEmail,
        addressedAs: 'msp',
        subject: `Ticket Updated: ${ticket.title}${subjectSuffix}`,
        template: 'ticket-updated',
        context: buildContext(internalUrl),
        replyContext: {
          ticketId: ticket.ticket_id || ticketId,
          threadId: ticket.email_metadata?.threadId
        },
      }, 'Ticket Updated', ticket.assigned_to);
    }

    const additionalResources = await fetchAdditionalTicketResources(db, tenantId, ticketId);

    if (shouldSendInternalTicketEmail(suppression)) {
      for (const resource of additionalResources) {
        if (isValidEmail(resource.email)) {
          await sendIfUnique({
            tenantId,
            ...emailEntityContext,
            to: resource.email ?? '',
            addressedAs: 'msp',
            subject: `Ticket Updated: ${ticket.title}${subjectSuffix}`,
            template: 'ticket-updated',
            context: buildContext(internalUrl),
            replyContext: {
              ticketId: ticket.ticket_id || ticketId,
              threadId: ticket.email_metadata?.threadId
            },
          }, 'Ticket Updated', resource.user_id);
        }
      }
    }

    // LEVERAGE: pattern watcher-block-classification — internal-watcher classification and the per-watcher send loop are repeated at each ticket event handler.
    const internalWatcherEmails = await resolveInternalWatcherEmails(db, tenantId, activeWatcherEmails, { ticketId: ticketId });
    await sendOneEmailPerWatcher(
      activeWatcherEmails,
      async (watcherEmail) => {
        const isInternalWatcher = internalWatcherEmails.has(normalizeRecipientEmail(watcherEmail));
        // An external (contact-like) watcher follows the same per-event
        // filtering as the primary contact — an internal watcher keeps seeing
        // every change in the batch.
        if (
          !shouldSendTicketWatcherEmail(suppression, isInternalWatcher)
          || (!isInternalWatcher && contactFacingChanges.length === 0)
        ) {
          logger.debug('[TicketEmailSubscriber] Skipped accumulated ticket updated watcher email due to suppression', {
            ticketId,
            tenantId,
            watcherType: isInternalWatcher ? 'internal' : 'external',
          });
          return;
        }

        await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          to: watcherEmail,
          addressedAs: isInternalWatcher ? 'msp' : 'client',
          subject: `Ticket Updated: ${ticket.title}${isInternalWatcher ? subjectSuffix : contactSubjectSuffix}`,
          template: 'ticket-updated',
          context: isInternalWatcher ? buildContext(internalUrl) : buildContactContext(portalUrl),
          replyContext: {
            ticketId: ticket.ticket_id || ticketId,
            threadId: ticket.email_metadata?.threadId
          },
        }, 'Ticket Updated');
      },
      {
        excludeEmails: sentEmails,
      }
    );

    if (shouldSendContactFacingTicketEmail(suppression) && contactFacingChanges.length > 0) {
      await sendContactGroupCopies({
        db,
        tenantId,
        ticket,
        notification: 'updated',
        isReached: (email) => reachedEmails.has(email),
        send: (member) => sendIfUnique({
          tenantId,
          ...emailEntityContext,
          contactId: member.contactId,
          recipientClientId: ticket.client_id || undefined,
          to: member.email,
          addressedAs: 'client',
          subject: `Ticket Updated: ${ticket.title}${contactSubjectSuffix}`,
          template: 'ticket-updated',
          context: buildContactContext(portalUrl),
          replyContext: {
            ticketId: ticket.ticket_id || ticketId,
            threadId: ticket.email_metadata?.threadId
          },
        }, 'Ticket Updated'),
      });
    }

    logger.info('[TicketEmailSubscriber] Sent accumulated ticket update notifications', {
      tenantId,
      ticketId,
      recipientCount: sentEmails.size,
      changeCount: accumulatedChanges.length
    });

  } catch (error) {
    logger.error('[TicketEmailSubscriber] Error sending accumulated ticket update:', {
      error: error instanceof Error ? error.message : 'Unknown error',
      tenantId,
      ticketId,
      eventType
    });
    if (isTransientDatabaseSaturationError(error)) {
      throw toRetryableAccumulatorError(error);
    }
    throw error;
  }
}

/**
 * Handle ticket assignment notifications after any accumulation delay
 */
async function sendTicketAssignedNotifications(
  eventId: string,
  payload: TicketAssignedEvent['payload']
): Promise<void> {
  const { tenantId } = payload;
  const suppression = resolveTicketNotificationSuppression(payload);
  // LEVERAGE: friction ticket-assigned-userid-overload — on TICKET_ASSIGNED `userId` is the assignee, so this fallback can show the assignee as the assigner; follow-up
  const assignerUserId = (payload as any).assignedByUserId || payload.actorUserId || (payload as any).userId;

  try {
    const db = await getConnection(tenantId);

    // Get ticket details with all required fields
    const ticket = await fetchTicketForEmail(db, tenantId, payload.ticketId);

    if (!ticket) {
      logger.warn('Could not send ticket assigned email - missing ticket:', {
        eventId,
        ticketId: payload.ticketId
      });
      return;
    }

    const assignerName = await optionalEmailData('the assigner name', 'System', async () => {
      if (!assignerUserId) return 'System';
      const user = await tenantDb(db, tenantId).table('users').where({ user_id: assignerUserId }).first();
      return user ? `${user.first_name} ${user.last_name}` : 'System';
    }, { tenantId, ticketId: payload.ticketId });

    const safeString = (value?: unknown) => {
      if (typeof value === 'string') {
        return value.trim();
      }
      if (value === null || value === undefined) {
        return '';
      }
      return String(value).trim();
    };

    const emailTimeZone = await resolveEffectiveTimeZone(db, tenantId, assignerUserId);

    const priorityName = safeString(ticket.priority_name) || 'Unspecified';
    const statusName = safeString(ticket.status_name) || 'Unknown';
    const metaLine = `Ticket #${ticket.ticket_number} · ${priorityName} Priority · ${statusName}`;
    const priorityColor = safeString(ticket.priority_color) || '#8A4DEA';

    const clientName = safeString(ticket.client_name) || 'Unassigned Client';

    const assignedToName = safeString(ticket.assigned_to_name) || 'Unassigned';
    const assignedEmail = safeString(ticket.assigned_to_email);
    const assignedToEmailDisplay = assignedToName === 'Unassigned'
      ? 'Not assigned'
      : assignedEmail || 'Not provided';
    const assignedDetails = assignedToName === 'Unassigned'
      ? 'Unassigned'
      : assignedEmail
        ? `${assignedToName} (${assignedEmail})`
        : assignedToName;

    const requesterName = safeString(ticket.contact_name) || 'Not specified';
    const requesterEmail = safeString(ticket.contact_email) || 'Not provided';
    const requesterPhone = safeString(ticket.contact_phone) || 'Not provided';
    const requesterContactParts: string[] = [];
    if (requesterEmail && requesterEmail !== 'Not provided') {
      requesterContactParts.push(requesterEmail);
    }
    if (requesterPhone && requesterPhone !== 'Not provided') {
      requesterContactParts.push(requesterPhone);
    }
    const requesterDetailsParts: string[] = [];
    if (requesterName && requesterName !== 'Not specified') {
      requesterDetailsParts.push(requesterName);
    }
    requesterDetailsParts.push(...requesterContactParts);
    const requesterContact = requesterContactParts.length > 0 ? requesterContactParts.join(' · ') : 'Not provided';
    const requesterDetails = requesterDetailsParts.length > 0 ? requesterDetailsParts.join(' · ') : 'Not specified';

    const boardName = safeString(ticket.board_name) || 'Not specified';
    const categoryName = safeString(ticket.category_name);
    const subcategoryName = safeString(ticket.subcategory_name);
    const categoryDetails = categoryName && subcategoryName
      ? `${categoryName} / ${subcategoryName}`
      : categoryName || subcategoryName || 'Not categorized';

    const locationSegments: string[] = [];
    const locationName = safeString(ticket.location_name);
    if (locationName) {
      locationSegments.push(locationName);
    }
    const addressLines = [displayAddressField(safeString(ticket.address_line1)), safeString(ticket.address_line2)].filter(Boolean);
    const cityState = [displayAddressField(safeString(ticket.city)), safeString(ticket.state_province)].filter(Boolean).join(', ');
    const postalCountry = [safeString(ticket.postal_code), displayCountry(undefined, safeString(ticket.country_code))].filter(Boolean).join(' ');
    const locationDetailsParts = [...addressLines];
    if (cityState) {
      locationDetailsParts.push(cityState);
    }
    if (postalCountry) {
      locationDetailsParts.push(postalCountry);
    }
    if (locationDetailsParts.length > 0) {
      locationSegments.push(locationDetailsParts.join(' · '));
    }
    const locationSummary = locationSegments.length > 0 ? locationSegments.join(' • ') : 'Not specified';

    const rawDescription = await resolveTicketRawDescription(ticket as Record<string, unknown>);
    // ticket-assigned and ticket-team-assigned both render the description, so its
    // images go out as CID parts on every send that carries this context.
    const descriptionParts = await buildTicketDescriptionEmailParts({
      db,
      tenantId,
      ticketId: payload.ticketId,
      rawDescription,
    });
    const description = descriptionParts.text;
    const descriptionAttachments = descriptionParts.attachments;

    const { internalUrl, portalUrl } = await resolveTicketLinks(db, tenantId, ticket.ticket_id, ticket.ticket_number);

    const baseTicketContext = {
      id: ticket.ticket_number,
      title: ticket.title,
      description,
      descriptionHtml: descriptionParts.html,
      priority: priorityName,
      priorityColor,
      status: statusName,
      assignedBy: assignerName,
      assignedToName,
      assignedToEmail: assignedToEmailDisplay,
      assignedDetails,
      requesterName,
      requesterEmail,
      requesterPhone,
      requesterContact,
      requesterDetails,
      board: boardName,
      category: categoryName || 'Not categorized',
      subcategory: subcategoryName || 'Not specified',
      categoryDetails,
      locationSummary,
      clientName,
      metaLine
    };

    const buildContext = (url: string) => ({
      ticket: {
        ...baseTicketContext,
        url
      }
    });

    const replyContext = {
      ticketId: ticket.ticket_id || payload.ticketId,
      threadId: ticket.email_metadata?.threadId
    };
    const emailEntityContext = {
      entityType: 'ticket',
      entityId: ticket.ticket_id || payload.ticketId
    };
    const activeWatcherEmails = extractActiveWatcherEmails(ticket.attributes);

    const sentEmails = new Set<string>();
    const reachedEmails = new Set<string>();
    const sendIfUnique = async (
      params: TicketNotificationParams,
      subtypeName: string,
      recipientUserId?: string | null
    ) => {
      const email = params.to?.trim();
      if (!isValidEmail(email)) {
        return;
      }
      const key = normalizeRecipientEmail(email);
      if (sentEmails.has(key)) {
        return;
      }
      sentEmails.add(key);
      const sent = await sendNotificationIfEnabled(
        { ...params, audienceContent: TICKET_FACTS_AUDIENCE, mailClass: 'ticket', boardId: params.boardId ?? ticket.board_id },
        subtypeName,
        recipientUserId ?? undefined
      );
      if (sent) reachedEmails.add(key);
    };

    // Send to assigned user
    if (!shouldSendInternalTicketEmail(suppression)) {
      logger.debug('[TicketEmailSubscriber] Skipped ticket assigned internal email notifications due to suppression', {
        eventId,
        ticketId: payload.ticketId,
        tenantId,
      });
    } else if (isValidEmail(ticket.assigned_to_email)) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        to: ticket.assigned_to_email,
        addressedAs: 'msp',
        subject: `You have been assigned to ticket: ${ticket.title}`,
        template: 'ticket-assigned',
        context: buildContext(internalUrl),
        attachments: descriptionAttachments,
        replyContext
      }, 'Ticket Assigned', ticket.assigned_to);
    }

    // Send to contact email if available, otherwise client email
    const primaryEmail = safeString(ticket.contact_email) || safeString(ticket.client_email);
    const primaryContactId =
      safeString(ticket.contact_email) && ticket.contact_name_id ? String(ticket.contact_name_id).trim() : undefined;

    // Detect team assignment via event payload changes
    const assignedTeamId = readAssignedTeamId(payload);
    let teamName: string | undefined;
    if (assignedTeamId) {
      const team = await tenantDb(db, tenantId).table('teams')
        .select('team_name')
        .where({ team_id: assignedTeamId })
        .first();
      teamName = team?.team_name;
    }

    // What the client is told about this assignment, when it is told anything: one message for the
    // requester and the ticket's contact group.
    let clientMessage: Omit<TicketNotificationParams, 'to'> | null = null;
    let clientSubtype = '';

    if (!shouldSendContactFacingTicketEmail(suppression)) {
      logger.debug('[TicketEmailSubscriber] Skipped ticket assigned contact notification due to suppression', {
        eventId,
        ticketId: payload.ticketId,
        tenantId,
      });
    } else if (teamName) {
      // Team assignment: notify the client with the client-facing
      // ticket-team-assigned template.
      const teamContext = {
        ticket: {
          ...baseTicketContext,
          teamName,
          url: portalUrl
        }
      };
      clientSubtype = 'Ticket Team Assigned';
      clientMessage = {
        tenantId,
        ...emailEntityContext,
        addressedAs: 'client',
        subject: `Team Assigned to Your Ticket: ${ticket.title}`,
        template: 'ticket-team-assigned',
        context: teamContext,
        attachments: descriptionAttachments,
        replyContext
      };
    } else if (ticket.assigned_to) {
      // Individual agent assignment. Only notify the client when:
      //   (a) this is a FIRST individual assignment (the previous assignee was
      //       null or a team) — reassignments between agents are MSP-internal
      //       routing and don't produce a client-facing email; and
      //   (b) the assignment is not happening at ticket-creation time — in
      //       that case the ticket-created email the client already receives
      //       carries enough context, and firing a second email moments later
      //       is redundant.
      const previousAssigneeId = (payload as any).previousAssigneeId as string | undefined;
      const previousAssigneeType = (payload as any).previousAssigneeType as 'user' | 'team' | undefined;
      const isFirstIndividualAssignment = !previousAssigneeId || previousAssigneeType === 'team';

      const enteredAtMs = ticket.entered_at ? new Date(ticket.entered_at).getTime() : 0;
      const CREATION_WINDOW_MS = 30_000;
      const isCreationTimeAssignment = enteredAtMs > 0 && (Date.now() - enteredAtMs) <= CREATION_WINDOW_MS;

      if (isFirstIndividualAssignment && !isCreationTimeAssignment) {
        // The client can already see the agent's name on the ticket itself,
        // so the client-facing template includes the agent in the same row
        // format as the MSP ticket-assigned template for visual consistency.
        const clientContext = {
          ticket: {
            id: baseTicketContext.id,
            title: baseTicketContext.title,
            clientName: baseTicketContext.clientName,
            priority: baseTicketContext.priority,
            priorityColor: baseTicketContext.priorityColor,
            status: baseTicketContext.status,
            assignedToName: baseTicketContext.assignedToName,
            assignedToEmail: baseTicketContext.assignedToEmail,
            assignedDetails: baseTicketContext.assignedDetails,
            board: baseTicketContext.board,
            category: baseTicketContext.category,
            categoryDetails: baseTicketContext.categoryDetails,
            requesterName: baseTicketContext.requesterName,
            metaLine: baseTicketContext.metaLine,
            url: portalUrl
          }
        };
        clientSubtype = 'Ticket Agent Assigned Client';
        clientMessage = {
          tenantId,
          ...emailEntityContext,
          addressedAs: 'client',
          subject: `Your Ticket Is Being Worked On: ${ticket.title}`,
          template: 'ticket-agent-assigned-client',
          context: clientContext,
          replyContext
        };
      }
    }
    if (clientMessage) {
      await sendIfUnique({ ...clientMessage, contactId: primaryContactId, to: primaryEmail }, clientSubtype);
    }

    // Get all additional resources
    const additionalResources = await fetchAdditionalTicketResources(db, tenantId, payload.ticketId);

    if (shouldSendInternalTicketEmail(suppression)) {
      // Send to all additional resources
      for (const resource of additionalResources) {
        if (isValidEmail(resource.email)) {
          await sendIfUnique({
            tenantId,
            ...emailEntityContext,
            to: resource.email ?? '',
            addressedAs: 'msp',
            subject: `You have been added as additional resource to ticket: ${ticket.title}`,
            template: 'ticket-assigned',
            context: buildContext(internalUrl),
            attachments: descriptionAttachments,
            replyContext
          }, 'Ticket Assigned', resource.user_id);
        }
      }
    }

    // Watcher emails may include external contacts. Only notify watchers on
    // team assignment (using the neutral, client-safe template). For individual
    // agent assignment, watchers will still be informed via subsequent
    // ticket-updated / comment-added events, so we skip the assignment-time
    // email rather than sending the assignee-perspective ticket-assigned copy.
    if (teamName && shouldSendContactFacingTicketEmail(suppression)) {
      const internalWatcherEmails = await resolveInternalWatcherEmails(db, tenantId, activeWatcherEmails, { ticketId: payload.ticketId });
      await sendOneEmailPerWatcher(
        activeWatcherEmails,
        async (watcherEmail) => {
          const isInternalWatcher = internalWatcherEmails.has(normalizeRecipientEmail(watcherEmail));
          await sendIfUnique({
            tenantId,
            ...emailEntityContext,
            to: watcherEmail,
            addressedAs: isInternalWatcher ? 'msp' : 'client',
            subject: `Team Assigned to Ticket: ${ticket.title}`,
            template: 'ticket-team-assigned',
            context: {
              ticket: { ...baseTicketContext, teamName, url: isInternalWatcher ? internalUrl : portalUrl },
            },
            attachments: descriptionAttachments,
            replyContext
          }, 'Ticket Team Assigned');
        },
        {
          excludeEmails: sentEmails,
        }
      );
    } else if (teamName) {
      logger.debug('[TicketEmailSubscriber] Skipped ticket assigned watcher team emails due to suppression', {
        eventId,
        ticketId: payload.ticketId,
        tenantId,
      });
    }

    if (clientMessage) {
      const memberMessage = { ...clientMessage, recipientClientId: ticket.client_id || undefined };
      await sendContactGroupCopies({
        db,
        tenantId,
        ticket,
        notification: 'assigned',
        isReached: (email) => reachedEmails.has(email),
        send: (member) => sendIfUnique({ ...memberMessage, contactId: member.contactId, to: member.email }, clientSubtype),
      });
    }

  } catch (error) {
    logger.error('Error handling ticket assigned event:', {
      error,
      eventId,
      ticketId: payload.ticketId
    });
    throw error;
  }
}

/**
 * Handle ticket assigned events
 */
async function handleTicketAssigned(event: TicketAssignedEvent): Promise<void> {
  const { payload } = event;
  const { tenantId } = payload;
  // LEVERAGE: friction ticket-assigned-userid-overload — on TICKET_ASSIGNED `userId` is the assignee, so this fallback can show the assignee as the assigner; follow-up
  const assignerUserId = (payload as any).assignedByUserId || payload.actorUserId || (payload as any).userId;
  const accumulator = NotificationAccumulator.getInstance();

  if (accumulator.isReady()) {
    logger.debug('[TicketEmailSubscriber] Routing ticket assignment through accumulator', {
      ticketId: payload.ticketId,
      tenantId
    });

    await accumulator.accumulate({
      tenantId,
      ticketId: payload.ticketId,
      eventType: 'TICKET_ASSIGNED',
      userId: assignerUserId || '',
      payload: payload as unknown as Record<string, unknown>,
    });
    return;
  }

  await sendTicketAssignedNotifications(event.id, payload);
}

/** Returns the addresses this comment's standard email reached; nothing when it sent none by design. */
async function handleTicketCommentAdded(event: TicketCommentAddedEvent): Promise<Set<string> | undefined> {
  const { payload } = event;
  const { tenantId } = payload;
  const suppression = resolveTicketNotificationSuppression(payload);
  // Resolve userId from base field, falling back to legacy
  const commentUserId = payload.actorUserId || (payload as any).userId;

  try {
    const db = await getConnection(tenantId);

    // Get ticket details with all required fields
    const ticket = await fetchTicketForEmail(db, tenantId, payload.ticketId);

    if (!ticket) {
      logger.warn('Could not send ticket comment email - missing ticket:', {
        eventId: event.id,
        ticketId: payload.ticketId
      });
      return;
    }

    const safeString = (value?: unknown) => {
      if (typeof value === 'string') {
        return value.trim();
      }
      if (value === null || value === undefined) {
        return '';
      }
      return String(value).trim();
    };

    let commentAuthorUserId: string | null = commentUserId || null;
    let commentAuthorContactId: string | null = null;
    let commentAuthorType = '';
    let commentAuthorEmail = '';
    let commentClosesTicket = false;
    // Read from the comment row, never the event payload: the payload schema
    // strips unknown keys and both the scheduled-publication handler and the
    // recovery republish rebuild the payload from the row.
    let commentEmailRecipients: CommentEmailRecipients | null = null;
    let mailboxOwnerReply: MailboxOwnerReplyMetadata | null = null;

    if (payload.comment?.id) {
      const scopedDb = tenantDb(db, tenantId);
      const commentAuthorQuery = scopedDb.table('comments as cm')
        .select({ main_stream: mainStreamThreadSql(db, 'ct'), comment_user_id: 'cm.user_id', comment_author_type: 'cm.author_type', comment_metadata: 'cm.metadata', comment_contact_id: 'cu.contact_id', comment_user_email: 'cu.email', comment_contact_email: 'cc.email' });
      scopedDb.tenantJoin(commentAuthorQuery, 'users as cu', 'cm.user_id', 'cu.user_id', { type: 'left' });
      scopedDb.tenantJoin(commentAuthorQuery, 'contacts as cc', 'cu.contact_id', 'cc.contact_name_id', {
        type: 'left',
        rootTenantColumn: 'cu.tenant',
      });
      // Joined, not an anti-join in the select list: Citus cannot plan that beside the joins above.
      scopedDb.tenantJoin(commentAuthorQuery, 'comment_threads as ct', 'cm.thread_id', 'ct.thread_id', { type: 'left' });

      const commentAuthor = await commentAuthorQuery
        .where({ 'cm.comment_id': payload.comment.id })
        .first<{
          main_stream?: boolean;
          comment_user_id?: string | null;
          comment_author_type?: string | null;
          comment_metadata?: Record<string, unknown> | null;
          comment_contact_id?: string | null;
          comment_user_email?: string | null;
          comment_contact_email?: string | null;
        }>();

      // A named conversation never reaches the ticket's email path, whatever published this event.
      if (commentAuthor?.main_stream === false) return;

      if (commentAuthor) {
        commentAuthorUserId = commentAuthor.comment_user_id ?? null;
        commentAuthorType = safeString(commentAuthor.comment_author_type);
        commentAuthorContactId = commentAuthor.comment_contact_id ?? null;
        commentAuthorEmail =
          safeString(commentAuthor.comment_user_email) ||
          safeString(commentAuthor.comment_contact_email);
        commentClosesTicket = commentAuthor.comment_metadata?.closes_ticket === true;
        commentEmailRecipients = readCommentEmailRecipients(commentAuthor.comment_metadata);
        mailboxOwnerReply = readMailboxOwnerReply(commentAuthor.comment_metadata);
      }
    }

    // When the caller knows the comment is paired with an immediate close
    // (UI sets metadata.closes_ticket=true at insert), suppress the comment
    // email — the ticket-closed email carries the resolution body. This is
    // deterministic: no race with the close event, no per-message sleep.
    // Resolution comments that are NOT paired with a close (no flag set)
    // still send their email as normal.
    if (commentClosesTicket) {
      logger.info('[TicketEmailSubscriber] Skipping comment email; comment is paired with an immediate ticket close', {
        ticketId: payload.ticketId,
        commentId: payload.comment?.id,
      });
      return;
    }

    if (!commentAuthorEmail && payload.comment?.author && isValidEmail(payload.comment.author)) {
      commentAuthorEmail = payload.comment.author.trim();
    }

    const emailTimeZone = await resolveEffectiveTimeZone(db, tenantId, commentUserId);

    const priorityName = safeString(ticket.priority_name) || 'Unspecified';
    const statusName = safeString(ticket.status_name) || 'Unknown';
    const metaLine = `Ticket #${ticket.ticket_number} · ${priorityName} Priority · ${statusName}`;
    const priorityColor = safeString(ticket.priority_color) || '#8A4DEA';

    const clientName = safeString(ticket.client_name) || 'Unassigned Client';

    const assignedToName = safeString(ticket.assigned_to_name) || 'Unassigned';
    const assignedEmail = safeString(ticket.assigned_to_email);
    const assignedToEmailDisplay = assignedToName === 'Unassigned'
      ? 'Not assigned'
      : assignedEmail || 'Not provided';
    const assignedDetails = assignedToName === 'Unassigned'
      ? 'Unassigned'
      : assignedEmail
        ? `${assignedToName} (${assignedEmail})`
        : assignedToName;

    const requesterName = safeString(ticket.contact_name) || 'Not specified';
    const requesterEmail = safeString(ticket.contact_email) || 'Not provided';
    const requesterPhone = safeString(ticket.contact_phone) || 'Not provided';
    const requesterContactParts: string[] = [];
    if (requesterEmail && requesterEmail !== 'Not provided') {
      requesterContactParts.push(requesterEmail);
    }
    if (requesterPhone && requesterPhone !== 'Not provided') {
      requesterContactParts.push(requesterPhone);
    }
    const requesterDetailsParts: string[] = [];
    if (requesterName && requesterName !== 'Not specified') {
      requesterDetailsParts.push(requesterName);
    }
    requesterDetailsParts.push(...requesterContactParts);
    const requesterContact = requesterContactParts.length > 0 ? requesterContactParts.join(' · ') : 'Not provided';
    const requesterDetails = requesterDetailsParts.length > 0 ? requesterDetailsParts.join(' · ') : 'Not specified';

    const boardName = safeString(ticket.board_name) || 'Not specified';
    const categoryName = safeString(ticket.category_name);
    const subcategoryName = safeString(ticket.subcategory_name);
    const categoryDetails = categoryName && subcategoryName
      ? `${categoryName} / ${subcategoryName}`
      : categoryName || subcategoryName || 'Not categorized';

    const locationSegments: string[] = [];
    const locationName = safeString(ticket.location_name);
    if (locationName) {
      locationSegments.push(locationName);
    }
    const addressLines = [displayAddressField(safeString(ticket.address_line1)), safeString(ticket.address_line2)].filter(Boolean);
    const cityState = [displayAddressField(safeString(ticket.city)), safeString(ticket.state_province)].filter(Boolean).join(', ');
    const postalCountry = [safeString(ticket.postal_code), displayCountry(undefined, safeString(ticket.country_code))].filter(Boolean).join(' ');
    const locationDetailsParts = [...addressLines];
    if (cityState) {
      locationDetailsParts.push(cityState);
    }
    if (postalCountry) {
      locationDetailsParts.push(postalCountry);
    }
    if (locationDetailsParts.length > 0) {
      locationSegments.push(locationDetailsParts.join(' · '));
    }
    const locationSummary = locationSegments.length > 0 ? locationSegments.join(' • ') : 'Not specified';

    const rawDescription = await resolveTicketRawDescription(ticket as Record<string, unknown>);
    // The comment templates quote the comment, not the description, so the
    // description's images are not inlined here (they would ride along as orphan parts).
    const descriptionParts = await buildTicketDescriptionEmailParts({
      db,
      tenantId,
      ticketId: payload.ticketId,
      rawDescription,
      inlineImages: false,
    });
    const description = descriptionParts.text;

    // Get all additional resources
    const additionalResources = await fetchAdditionalTicketResources(db, tenantId, payload.ticketId);

    const commentFormatting = formatBlockNoteContent(payload.comment?.content);
    // Inline images are optional: without them the comment still goes out with its own HTML.
    const inlineCommentImageRewrite = await optionalEmailData(
      'the comment inline images',
      { html: commentFormatting.html, attachments: [], outcomes: [] },
      () => rewriteTicketImagesToCid({
        db,
        tenantId,
        ticketId: payload.ticketId,
        html: commentFormatting.html,
        cidScope: 'comment',
      }),
      { tenantId, ticketId: payload.ticketId, commentId: payload.comment?.id },
    );

    inlineCommentImageRewrite.outcomes.forEach((outcome) => {
      logger.info('[TicketEmailSubscriber] Comment inline image processing outcome', {
        tenantId,
        ticketId: payload.ticketId,
        commentId: payload.comment?.id,
        sourceUrl: outcome.sourceUrl,
        resolvedFileId: outcome.resolvedFileId,
        strategy: outcome.strategy,
        reason: outcome.reason,
      });
    });

    const commentContext = {
      ...(payload.comment ?? {}),
      content: inlineCommentImageRewrite.html,
      html: inlineCommentImageRewrite.html,
      text: commentFormatting.text,
      plainText: commentFormatting.text,
      rawContent: payload.comment?.content ?? null
    };
    const inlineCommentImageAttachments = inlineCommentImageRewrite.attachments;

    const { internalUrl, portalUrl } = await resolveTicketLinks(db, tenantId, ticket.ticket_id, ticket.ticket_number);

    const baseTicketContext = {
      id: ticket.ticket_number,
      title: ticket.title,
      description,
      descriptionHtml: descriptionParts.html,
      priority: priorityName,
      priorityColor,
      status: statusName,
      metaLine,
      clientName,
      assignedToName,
      assignedToEmail: assignedToEmailDisplay,
      assignedDetails,
      requesterName,
      requesterEmail,
      requesterPhone,
      requesterContact,
      requesterDetails,
      board: boardName,
      category: categoryName || 'Not categorized',
      subcategory: subcategoryName || 'Not specified',
      categoryDetails,
      locationSummary
    };

    const buildContext = (url: string) => ({
      ticket: {
        ...baseTicketContext,
        url
      },
      comment: { ...commentContext }
    });

    // Determine primary email (contact first, then client)
    const primaryEmail = safeString(ticket.contact_email) || safeString(ticket.client_email);
    const primaryContactId =
      safeString(ticket.contact_email) && ticket.contact_name_id ? String(ticket.contact_name_id).trim() : undefined;
    const emailEntityContext = {
      entityType: 'ticket',
      entityId: ticket.ticket_id || payload.ticketId
    };

    const emailMetadata = ticket.email_metadata || {};
    // TenantEmailService applies the board-name From fallback centrally.
    const activeWatcherEmails = extractActiveWatcherEmails(ticket.attributes);

    // Every copy of this message quotes the comment, so the comment's stored audience is the
    // message's. Read from the rows, and only if a seat technician is among the recipients.
    const commentEmailAudience: TicketEmailAudience = [{
      audience: lazyAudience(() => readTicketCommentAudience(db, tenantId, payload.comment?.id)),
    }];
    // Every send below quotes this comment, so every send carries its files (the bundle child
    // message quotes the master's comment, which is where its files live).
    const commentQuote = payload.comment?.id
      ? { quotedComment: { ticketId: payload.ticketId, commentId: payload.comment.id, contextTarget: 'comment' as const } }
      : {};

    // A reply the mailbox owner sent from their mail client already reached these people as an email.
    const mailboxReachedEmails = mailboxOwnerReplyReachedAddresses(mailboxOwnerReply).map(normalizeRecipientEmail);
    const sentEmails = new Set<string>(mailboxReachedEmails);
    // Unlike `sentEmails`, only addresses a message really went out to (or was queued for).
    const reachedEmails = new Set<string>();
    const hasReceivedComment = (email: string) => reachedEmails.has(email) || mailboxReachedEmails.includes(email);
    const sendIfUnique = async (
      params: TicketNotificationParams,
      subtypeName: string,
      recipientUserId?: string | null,
    ): Promise<boolean> => {
      const email = params.to?.trim();
      if (!isValidEmail(email)) {
        return false;
      }
      const key = normalizeRecipientEmail(email);
      if (commentAuthorEmail && key === normalizeRecipientEmail(commentAuthorEmail)) {
        return false;
      }
      if (sentEmails.has(key)) {
        return false;
      }
      sentEmails.add(key);
      // The returned flag reports whether a message really went out: a
      // notification gate can skip the send silently, and the Cc/Bcc fallback
      // must not treat that as "the requester was reached".
      const sent = await sendNotificationIfEnabled({ ...params, audienceContent: commentEmailAudience, mailClass: 'ticket', boardId: params.boardId ?? ticket.board_id }, subtypeName, recipientUserId ?? undefined);
      if (sent) reachedEmails.add(key);
      return sent;
    };

    // Only notify external contacts (primaryEmail) if the comment is public and from an internal agent.
    // Event schema uses `isInternal` (camelCase); legacy payloads may omit it.
    const isPublicComment = !payload.comment?.isInternal;

    // One-off Cc/Bcc are a public-reply feature. Ignore them on an internal
    // note even if the row carries them, so a hand-edited row can never leak
    // an internal note outside the MSP.
    let oneOffRecipients = isPublicComment ? commentEmailRecipients : null;
    if (oneOffRecipients && (suppression.suppressContactNotifications || suppression.suppressInternalNotifications)) {
      // Filter before building either the requester headers or the fallback.
      // Bare addresses use the same tenant/ticket-scoped classification as watchers.
      const internalEmails = await resolveInternalWatcherEmails(
        db, tenantId,
        [...oneOffRecipients.cc, ...oneOffRecipients.bcc].map((entry) => entry.email),
        { ticketId: payload.ticketId },
      );
      const allowed = (entry: CommentEmailRecipient) => shouldSendTicketCommentNotification(
        suppression, internalEmails.has(normalizeRecipientEmail(entry.email)) ? 'internal' : 'contact',
      );
      oneOffRecipients = {
        cc: oneOffRecipients.cc.filter(allowed),
        bcc: oneOffRecipients.bcc.filter(allowed),
      };
    }
    // The requester is the `To` of the combined message and the author already
    // knows what they wrote, so neither belongs in Cc/Bcc.
    const {
      cc: oneOffCc,
      bcc: oneOffBcc,
      hasAny: hasOneOffRecipients,
      headerParams: oneOffHeaderParams,
    } = selectOneOffEmailRecipients(oneOffRecipients, [primaryEmail, commentAuthorEmail]);
    // Everyone carried on the combined message has already received this
    // comment, so watchers, assigned agents, additional agents and bundle-child
    // requesters in those lists must not get a second separate copy.
    const markOneOffRecipientsSent = () => {
      for (const entry of [...oneOffCc, ...oneOffBcc]) {
        sentEmails.add(normalizeRecipientEmail(entry.email));
        reachedEmails.add(normalizeRecipientEmail(entry.email));
      }
    };

    let isFromAgent = false;
    if (commentAuthorUserId) {
      const author = await tenantDb(db, tenantId).table('users')
        .select('user_type')
        .where({ user_id: commentAuthorUserId })
        .first();
      isFromAgent = author?.user_type === 'internal';
    } else if (mailboxOwnerReply) {
      // A shared mailbox's reply has no user, but it is still an answer from our side.
      isFromAgent = true;
    }

    const isPrimaryContactAuthor = Boolean(
      commentAuthorContactId &&
      ticket.contact_name_id &&
      String(ticket.contact_name_id).trim() === commentAuthorContactId
    );

    // A comment row written without a user — a system- or workflow-authored
    // one — has nobody to classify, so `isFromAgent` is false for it while the
    // stored author_type still says the comment came from the MSP side.
    // Explicit Cc/Bcc on such a comment is an instruction to mail someone, so
    // the one-off fallback runs for it too; a client-authored comment never
    // gets it.
    const isMspAuthoredComment = isFromAgent || (!commentAuthorUserId && commentAuthorType === 'internal');

    // Extract threading info from ticket metadata. Every copy of this comment
    // — the requester message and the Cc/Bcc fallback alike — carries the same
    // thread headers so replies land on this ticket's thread.
    const commentThreadMessageId = emailMetadata.messageId; // Original message ID from inbound email
    const commentThreadHeaders: Record<string, string> = {};
    if (commentThreadMessageId) {
      commentThreadHeaders['In-Reply-To'] = commentThreadMessageId;
      const refs = Array.isArray(emailMetadata.references) ? emailMetadata.references : [];
      // Append original messageId to references to maintain chain
      commentThreadHeaders['References'] = [...refs, commentThreadMessageId].join(' ');
    }
    const commentThreadHeaderParams = Object.keys(commentThreadHeaders).length > 0
      ? { headers: commentThreadHeaders }
      : {};

    // CM L5: a comment on a shared ticket is delivered by the audience-aware co-managed step INSTEAD of
    // the native recipient step below (one send per recipient). The served decision is made once, here,
    // before any co_management_* SQL; an unserved tenant gets null at zero SQL and falls through untouched.
    const coManagedStep = await resolveCoManagedCommentStep(tenantId, payload.ticketId, payload.comment?.id);
    if (coManagedStep) {
      const toRecipient = (kind: 'customer_user' | 'requester_contact', principalId: string | null | undefined, email: string | null | undefined) =>
        email && isValidEmail(email) ? { kind, principalId: principalId || email, email } : null;
      const customerUsers = [
        toRecipient('customer_user', ticket.assigned_to, assignedEmail),
        ...additionalResources.map((r) => toRecipient('customer_user', r.user_id, r.email)),
      ].filter((r): r is NonNullable<typeof r> => r !== null);
      const requester = toRecipient('requester_contact', primaryContactId, primaryEmail);
      // The group reads what our side answers the requester, never what another client user wrote.
      const contactGroup = coManagedStep.plan.audience === 'requester' && commentAuthorType !== 'client'
        && shouldSendTicketCommentNotification(suppression, 'contact')
        ? (await loadContactGroupRecipients(db, tenantId, [ticket])).get(ticket.ticket_id)
        : undefined;
      const groupMembers = (contactGroup?.members ?? [])
        .map((member) => toRecipient('requester_contact', member.contactId, member.email))
        .filter((r): r is NonNullable<typeof r> => r !== null);
      const recipients = audienceRecipients(coManagedStep, { customerUsers, requester, groupMembers });
      const sourceId = payload.comment!.id!;
      for (const recipient of recipients) {
        const internal = recipient.kind !== 'requester_contact';
        if (!shouldSendTicketCommentNotification(suppression, internal ? 'internal' : 'contact')) continue;
        const fields = coManagedSendFields(coManagedStep, 'ticket_comment_email', sourceId, recipient);
        const sponsorRecipient = recipient.kind === 'msp_user' || recipient.kind === 'team';
        const projectedContext = buildContext(internal ? internalUrl : portalUrl);
        const projection = sponsorRecipient ? projectCoManagedNotificationSnapshot(recipient.redactedFields ?? [], {
          ticketTitle: projectedContext.ticket.title,
          ticketNumber: projectedContext.ticket.id,
          requesterName: projectedContext.ticket.requesterName, requesterEmail: projectedContext.ticket.requesterEmail,
          requesterPhone: projectedContext.ticket.requesterPhone, requesterContact: projectedContext.ticket.requesterContact,
          requesterDetails: projectedContext.ticket.requesterDetails, assignedToName: projectedContext.ticket.assignedToName,
          assignedToEmail: projectedContext.ticket.assignedToEmail, assignedDetails: projectedContext.ticket.assignedDetails,
          clientName: projectedContext.ticket.clientName, locationSummary: projectedContext.ticket.locationSummary,
          commentContent: projectedContext.comment.content, commentHtml: projectedContext.comment.html,
          commentPreview: projectedContext.comment.text, commentRawContent: projectedContext.comment.rawContent,
          authorName: projectedContext.comment.author,
          priority: projectedContext.ticket.priority, priorityColor: projectedContext.ticket.priorityColor,
          status: projectedContext.ticket.status, metaLine: projectedContext.ticket.metaLine,
          board: projectedContext.ticket.board, categoryDetails: projectedContext.ticket.categoryDetails,
          category: projectedContext.ticket.category, subcategory: projectedContext.ticket.subcategory,
          ticketUrl: projectedContext.ticket.url, description: projectedContext.ticket.description,
        }) : null;
        if (projection) {
          Object.assign(projectedContext.ticket, {
            title: projection.ticketTitle ?? 'Shared ticket', id: projection.ticketNumber ?? 'Shared ticket', requesterName: projection.requesterName,
            requesterEmail: projection.requesterEmail, requesterPhone: projection.requesterPhone,
            requesterContact: projection.requesterContact, requesterDetails: projection.requesterDetails,
            assignedToName: projection.assignedToName, assignedToEmail: projection.assignedToEmail,
            assignedDetails: projection.assignedDetails, clientName: projection.clientName,
            locationSummary: projection.locationSummary, priority: projection.priority,
            priorityColor: projection.priorityColor, status: projection.status,
            metaLine: projection.metaLine, board: projection.board,
            categoryDetails: projection.categoryDetails, category: projection.category,
            subcategory: projection.subcategory, url: projection.ticketUrl, description: projection.description,
          });
          if (projection.authorName === null) projectedContext.comment.author = 'A team member';
          if (projection.conversationSuppressed) Object.assign(projectedContext.comment, { content: '', html: '', text: '', plainText: '', rawContent: null });
        }
        await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          ...(recipient === requester && primaryContactId ? { contactId: primaryContactId } : {}),
          ...(groupMembers.some((member) => member === recipient)
            ? { contactId: recipient.principalId, recipientClientId: ticket.client_id || undefined }
            : {}),
          to: recipient.email!,
          addressedAs: internal ? 'msp' : 'client',
          subject: `New Comment on Ticket: ${projectedContext.ticket.title}`,
          template: 'ticket-comment-added',
          // Keep canonical source content in the queued params; sendEventEmail reauthorizes and
          // projects this context on every attempt, including after policy changes.
          context: sponsorRecipient ? buildContext(internal ? internalUrl : portalUrl) : projectedContext,
          replyContext: {
            ticketId: ticket.ticket_id || payload.ticketId,
            commentId: payload.comment?.id,
            threadId: coManagedStep.plan.threadId ?? ticket.email_metadata?.threadId,
            conversationToken: fields.conversationToken,
            tokenMetadata: fields.tokenMetadata,
          },
          delivery: fields.delivery,
          ...(sponsorRecipient ? { coManagedRecipient: {
            tenant: tenantId, ticketId: payload.ticketId, commentId: sourceId,
            relationshipId: coManagedStep.plan.relationshipId, sponsorTenant: coManagedStep.plan.sponsorTenant,
            principalId: recipient.principalId,
          } } : {}),
          attachments: projection?.conversationSuppressed ? [] : inlineCommentImageAttachments,
          ...commentQuote,
          ...commentThreadHeaderParams,
        }, 'Ticket Comment Added', recipient.kind === 'customer_user' ? recipient.principalId : undefined);
      }
      if (contactGroup) {
        await recordContactGroupNotified({
          db, tenantId, ticket, group: contactGroup,
          notification: 'comment', commentId: sourceId, isReached: hasReceivedComment,
        });
      }
      return reachedEmails;
    }

    // Send to primary email if available - external user, no userId
    let requesterEmailSent = false;
    if (
      primaryEmail &&
      isPublicComment &&
      isFromAgent &&
      !isPrimaryContactAuthor &&
      shouldSendTicketCommentNotification(suppression, 'contact')
    ) {
      // For client portal users (contacts), pass the clientId so locale resolution respects client preferences
      const emailParams: TicketNotificationParams = {
        tenantId,
        ...emailEntityContext,
        contactId: primaryContactId,
        to: primaryEmail,
        addressedAs: 'client',
        subject: `New Comment on Ticket: ${ticket.title}`,
        template: 'ticket-comment-added',
        context: buildContext(portalUrl),
        replyContext: {
          ticketId: ticket.ticket_id || payload.ticketId,
          commentId: payload.comment?.id,
          threadId: ticket.email_metadata?.threadId
        },
        attachments: inlineCommentImageAttachments,
        ...commentQuote,
        ...commentThreadHeaderParams,
        // Real Cc/Bcc headers, so the requester sees who was copied and
        // reply-all reaches them. One message, one Message-ID, one reply token.
        ...oneOffHeaderParams,
      };

      // Add clientId for locale resolution if we're sending to a contact/client
      if (ticket.client_id) {
        emailParams.recipientClientId = ticket.client_id;
      }

      requesterEmailSent = await sendIfUnique(emailParams, 'Ticket Comment Added');
      if (requesterEmailSent) {
        markOneOffRecipientsSent();
      }
    }

    // No requester mail went out (no address, suppressed, or the requester is
    // the author) but the agent still chose unsuppressed explicit recipients.
    // Send them the comment directly. A message with several Bcc
    // addresses and an empty To is rejected by some providers, so a Bcc-only
    // list becomes one message per address.
    // A tenant that switched comment notifications off also lands here, and the
    // fallback goes through the same gate: the kill switch wins and nobody is
    // mailed, one-off recipients included.
    if (hasOneOffRecipients && isMspAuthoredComment && !requesterEmailSent) {
      const fallbackReplyContext = {
        ticketId: ticket.ticket_id || payload.ticketId,
        commentId: payload.comment?.id,
        threadId: ticket.email_metadata?.threadId,
      };
      const fallbackBase = {
        tenantId,
        ...emailEntityContext,
        subject: `New Comment on Ticket: ${ticket.title}`,
        template: 'ticket-comment-added',
        addressedAs: 'client' as const,
        context: buildContext(portalUrl),
        replyContext: fallbackReplyContext,
        attachments: inlineCommentImageAttachments,
        ...commentQuote,
        ...commentThreadHeaderParams,
        ...(ticket.client_id ? { recipientClientId: ticket.client_id } : {}),
      };

      if (oneOffCc.length > 0) {
        // The first Cc address carries the `To` so the delivery claim and the
        // per-recipient attachment gate still key on a single address.
        const [primaryOneOff, ...remainingCc] = oneOffCc;
        const sent = await sendIfUnique({
          ...fallbackBase,
          to: primaryOneOff.email,
          ...(remainingCc.length > 0 ? { cc: remainingCc } : {}),
          ...(oneOffBcc.length > 0 ? { bcc: oneOffBcc } : {}),
        }, 'Ticket Comment Added');
        if (sent) {
          markOneOffRecipientsSent();
        }
      } else {
        for (const entry of oneOffBcc) {
          await sendIfUnique({ ...fallbackBase, to: entry.email }, 'Ticket Comment Added');
        }
      }
    }

    // Bundled tickets shared with a contact group of their own, and the child's copy its members get.
    const groupedChildren: Array<{ child: Record<string, any>; message: Omit<TicketNotificationParams, 'to'> }> = [];

    // If this ticket is a bundle master, default behavior is to notify all child requesters for public comments.
    if (isPublicComment && isFromAgent) {
      const bundleChildren = shouldSendTicketCommentNotification(suppression, 'contact')
        ? await fetchBundleChildTicketsForEmail(db, tenantId, payload.ticketId)
        : [];

      if (bundleChildren.length > 0) {
        const bundlePortalCtx = await resolvePortalLinkContext(db, tenantId);
        for (const child of bundleChildren) {
          const isChildContactAuthor = Boolean(
            commentAuthorContactId &&
            child.contact_name_id &&
            String(child.contact_name_id).trim() === commentAuthorContactId
          );
          const childPrimaryEmail = safeString(child.contact_email) || safeString(child.client_email);

          const childMeta = child.email_metadata || {};
          const childMessageId = childMeta.messageId;
          const headers: Record<string, string> = {};
          if (childMessageId) {
            headers['In-Reply-To'] = childMessageId;
            const refs = Array.isArray(childMeta.references) ? childMeta.references : [];
            headers['References'] = [...refs, childMessageId].join(' ');
          }

          const { portalUrl: childPortalUrl } = buildTicketLinks(bundlePortalCtx, child.ticket_id);

          const message: Omit<TicketNotificationParams, 'to'> = {
            tenantId,
            entityType: 'ticket',
            entityId: child.ticket_id,
            addressedAs: 'client',
            subject: `New Comment on Ticket: ${ticket.title}`,
            template: 'ticket-comment-added',
            context: {
              ticket: {
                ...baseTicketContext,
                id: child.ticket_number,
                clientName: safeString(child.client_name) || baseTicketContext.clientName,
                requesterName: safeString(child.contact_name) || baseTicketContext.requesterName,
                requesterEmail: safeString(child.contact_email) || safeString(child.client_email) || baseTicketContext.requesterEmail,
                requesterPhone: safeString(child.contact_phone) || baseTicketContext.requesterPhone,
                url: childPortalUrl
              },
              comment: commentContext
            },
            commentSource: payload.comment?.id ? { ticketId: payload.ticketId, commentId: payload.comment.id } : undefined,
            replyContext: {
              ticketId: child.ticket_id,
              threadId: childMeta.threadId
            },
            attachments: inlineCommentImageAttachments,
            ...commentQuote,
            headers: Object.keys(headers).length > 0 ? headers : undefined,
            recipientClientId: child.client_id || undefined
          };
          if (child.contact_group_id) groupedChildren.push({ child, message });
          if (isChildContactAuthor || !childPrimaryEmail) {
            continue;
          }
          await sendIfUnique({ ...message, to: childPrimaryEmail }, 'Ticket Comment Added (Bundled Child)');
        }
      }

      // LEVERAGE: pattern watcher-block-classification — internal-watcher classification and the per-watcher send loop are repeated at each ticket event handler.
      const internalWatcherEmails = await resolveInternalWatcherEmails(db, tenantId, activeWatcherEmails, { ticketId: payload.ticketId });
      await sendOneEmailPerWatcher(
        activeWatcherEmails,
        async (watcherEmail) => {
          const isInternalWatcher = internalWatcherEmails.has(normalizeRecipientEmail(watcherEmail));
          if (!shouldSendTicketCommentNotification(
            suppression,
            isInternalWatcher ? 'internal' : 'contact',
          )) {
            logger.debug('[TicketEmailSubscriber] Skipped ticket comment watcher email due to suppression', {
              eventId: event.id,
              ticketId: payload.ticketId,
              tenantId,
              watcherType: isInternalWatcher ? 'internal' : 'external',
            });
            return;
          }
          const watcherUrl = isInternalWatcher ? internalUrl : portalUrl;
          await sendIfUnique({
            tenantId,
            ...emailEntityContext,
            to: watcherEmail,
            addressedAs: isInternalWatcher ? 'msp' : 'client',
            subject: `New Comment on Ticket: ${ticket.title}`,
            template: 'ticket-comment-added',
            context: buildContext(watcherUrl),
            replyContext: {
              ticketId: ticket.ticket_id || payload.ticketId,
              commentId: payload.comment?.id,
              threadId: ticket.email_metadata?.threadId
            },
            // The watcher body already carries `cid:` image sources, so the parts must ride along.
            attachments: inlineCommentImageAttachments,
            ...commentQuote,
          }, 'Ticket Comment Added');
        },
        {
          excludeEmails: sentEmails,
        }
      );
    }

    // Send to assigned user if different from primary email AND not the comment author
    // The person who made the comment should not receive a notification about their own comment
    const isAssignedUserTheCommentAuthor = Boolean(
      commentAuthorUserId &&
      ticket.assigned_to === commentAuthorUserId
    );
    if (
      assignedEmail &&
      assignedEmail !== primaryEmail &&
      !isAssignedUserTheCommentAuthor &&
      shouldSendTicketCommentNotification(suppression, 'internal')
    ) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        to: assignedEmail,
        addressedAs: 'msp',
        subject: `New Comment on Ticket: ${ticket.title}`,
        template: 'ticket-comment-added',
        context: buildContext(internalUrl),
        replyContext: {
          ticketId: ticket.ticket_id || payload.ticketId,
          commentId: payload.comment?.id,
          threadId: ticket.email_metadata?.threadId
        },
        attachments: inlineCommentImageAttachments,
        ...commentQuote,
      }, 'Ticket Comment Added', ticket.assigned_to);
    }

    // Send to all additional resources, excluding the comment author
    const resourcesToNotify = shouldSendTicketCommentNotification(suppression, 'internal')
      ? additionalResources
      : [];
    for (const resource of resourcesToNotify) {
      // Skip if this resource is the comment author - they shouldn't be notified about their own comment
      const isResourceTheCommentAuthor = Boolean(
        commentAuthorUserId &&
        resource.user_id === commentAuthorUserId
      );
      if (!isResourceTheCommentAuthor) {
        await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          to: resource.email ?? '',
          addressedAs: 'msp',
          subject: `New Comment on Ticket: ${ticket.title}`,
          template: 'ticket-comment-added',
          context: buildContext(internalUrl),
          replyContext: {
            ticketId: ticket.ticket_id || payload.ticketId,
            commentId: payload.comment?.id,
            threadId: ticket.email_metadata?.threadId
          },
          attachments: inlineCommentImageAttachments,
          ...commentQuote,
        }, 'Ticket Comment Added', resource.user_id);
      }
    }

    // Customer reply on an unassigned open ticket: fall back to active internal members of the
    // ticket's assigned team (or, when unset, the board's default assigned team) who can read the
    // ticket. Runs before board notification rules so members covered here are not double-notified.
    const isCustomerReply = Boolean(
      isPublicComment &&
      commentAuthorType === 'client' &&
      shouldSendTicketCommentNotification(suppression, 'internal')
    );
    const isUnassignedOpenClientReply = Boolean(
      isCustomerReply &&
      !ticket.assigned_to &&
      !ticket.is_closed
    );

    const notifiedFallbackUserIds = new Set<string>();
    if (isUnassignedOpenClientReply) {
      const fallbackTeamId = ticket.assigned_team_id || ticket.board_default_team_id || null;
      if (fallbackTeamId) {
        const scopedDb = tenantDb(db, tenantId);
        const teamMembersQuery = scopedDb.table('team_members as tm');
        scopedDb.tenantJoin(teamMembersQuery, 'users as u', 'tm.user_id', 'u.user_id');
        const teamMembers = await teamMembersQuery
          .select(
            'tm.user_id as user_id',
            'u.email as email',
            'u.first_name as first_name',
            'u.last_name as last_name'
          )
          .where({
            'tm.team_id': fallbackTeamId,
            'u.is_inactive': false,
            'u.user_type': 'internal',
          });

        const seenCandidateIds = new Set<string>();
        const candidates: ResolvedRecipient[] = [];
        const normalizedAuthorEmail = commentAuthorEmail ? normalizeRecipientEmail(commentAuthorEmail) : '';
        for (const member of teamMembers as Array<{
          user_id?: string | null;
          email?: string | null;
          first_name?: string | null;
          last_name?: string | null;
        }>) {
          if (!member.user_id) continue;
          const email = safeString(member.email);
          if (!isValidEmail(email)) continue;
          if (commentAuthorUserId && member.user_id === commentAuthorUserId) continue;
          const normalizedEmail = normalizeRecipientEmail(email);
          if (normalizedAuthorEmail && normalizedEmail === normalizedAuthorEmail) continue;
          if (sentEmails.has(normalizedEmail)) continue;
          if (seenCandidateIds.has(member.user_id)) continue;
          seenCandidateIds.add(member.user_id);
          const displayName = [member.first_name, member.last_name].filter(Boolean).join(' ').trim() || email;
          candidates.push({
            userId: member.user_id,
            email,
            displayName,
          });
        }

        const visibleFallbackRecipients = candidates.length > 0
          ? await filterRecipientsWhoCanReadTicket(db, tenantId, payload.ticketId, candidates)
          : [];

        for (const recipient of visibleFallbackRecipients) {
          await sendIfUnique({
            tenantId,
            ...emailEntityContext,
            to: recipient.email,
            addressedAs: 'msp',
            subject: `New Comment on Ticket: ${ticket.title}`,
            template: 'ticket-comment-added',
            context: buildContext(internalUrl),
            replyContext: {
              ticketId: ticket.ticket_id || payload.ticketId,
              commentId: payload.comment?.id,
              threadId: ticket.email_metadata?.threadId
            },
            attachments: inlineCommentImageAttachments,
            ...commentQuote,
          }, 'Ticket Comment Added', recipient.userId);
          notifiedFallbackUserIds.add(recipient.userId);
        }

        if (visibleFallbackRecipients.length > 0) {
          logger.info('[TicketEmailSubscriber] Sent unassigned team fallback emails for customer ticket reply', {
            eventId: event.id,
            ticketId: payload.ticketId,
            teamId: fallbackTeamId,
            recipientCount: visibleFallbackRecipients.length,
          });
        }
      }
    }

    // Board notification rules on customer replies:
    // 1. Legacy `client_reply_unassigned` fires on unassigned open tickets.
    // 2. `customer_reply` fires on both assigned and unassigned tickets (rules can opt into
    //    `only_when_unassigned` via ticketContext filters).
    // Deliberately NOT deduped against watchers the way the created/status triggers are: a
    // client-authored comment sends watchers no standard email, so excluding them would silence a
    // watcher who is a rule recipient. `sentEmails` already keeps every address to one message.
    const boardReplyReplyContext = {
      ticketId: ticket.ticket_id || payload.ticketId,
      commentId: payload.comment?.id,
      threadId: ticket.email_metadata?.threadId,
    };
    const boardTicketContext = buildBoardNotificationTicketContext(ticket);
    const excludedBoardRuleUserIds = new Set<string>();
    if (commentAuthorUserId) excludedBoardRuleUserIds.add(commentAuthorUserId);
    if (ticket.assigned_to) excludedBoardRuleUserIds.add(ticket.assigned_to);
    for (const resource of additionalResources) {
      if (resource.user_id) excludedBoardRuleUserIds.add(resource.user_id);
    }
    for (const fallbackUserId of notifiedFallbackUserIds) {
      excludedBoardRuleUserIds.add(fallbackUserId);
    }

    if (isUnassignedOpenClientReply && ticket.board_id) {
      const { emailUsers: ruleUsers, emailAddresses: ruleAddresses } = await resolveBoardNotificationAudience(
        db,
        tenantId,
        { kind: 'client_reply_unassigned', boardId: ticket.board_id },
        {
          excludeUserIds: excludedBoardRuleUserIds,
          ticketContext: boardTicketContext,
        }
      );
      // Only principals go through the visibility filter. Plain addresses have no principal.
      const ruleRecipients = ruleUsers.length > 0
        ? await filterRecipientsWhoCanReadTicket(db, tenantId, payload.ticketId, ruleUsers)
        : [];
      const boardReplySubject = `Client Reply, Unassigned on ${boardName} • ${ticket.title}`;
      for (const recipient of ruleRecipients) {
        await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          to: recipient.email,
          addressedAs: 'msp',
          subject: boardReplySubject,
          template: 'ticket-board-client-reply-unassigned',
          context: buildContext(internalUrl),
          replyContext: boardReplyReplyContext,
          attachments: inlineCommentImageAttachments,
          ...commentQuote,
        }, 'Board Client Reply Unassigned', recipient.userId);
        excludedBoardRuleUserIds.add(recipient.userId);
      }

      // Address recipients: same template and subtype as users, no recipientUserId (no principal,
      // so no per-user preference). `issueReplyToken: false` keeps the thread headers but mints no
      // reply token, so a reply is matched by thread headers, which check the sender.
      let addressesSent = 0;
      for (const address of ruleAddresses) {
        const sentToAddress = await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          to: address.email,
          addressedAs: 'msp',
          subject: boardReplySubject,
          template: 'ticket-board-client-reply-unassigned',
          context: buildContext(internalUrl),
          replyContext: { ...boardReplyReplyContext, issueReplyToken: false },
          attachments: inlineCommentImageAttachments,
          ...commentQuote,
        }, 'Board Client Reply Unassigned');
        if (sentToAddress) addressesSent += 1;
      }
      if (addressesSent > 0) {
        // Never log the addresses themselves.
        logger.info('[TicketEmailSubscriber] Sent board notification rule emails to address recipients (client reply on unassigned ticket)', {
          eventId: event.id,
          ticketId: payload.ticketId,
          boardId: ticket.board_id,
          addressCount: addressesSent,
        });
      }
    }

    if (isCustomerReply && ticket.board_id) {
      const { emailUsers: ruleUsers, emailAddresses: ruleAddresses } = await resolveBoardNotificationAudience(
        db,
        tenantId,
        { kind: 'customer_reply', boardId: ticket.board_id },
        {
          excludeUserIds: excludedBoardRuleUserIds,
          ticketContext: boardTicketContext,
        }
      );
      // Only principals go through the visibility filter. Plain addresses have no principal.
      const ruleRecipients = ruleUsers.length > 0
        ? await filterRecipientsWhoCanReadTicket(db, tenantId, payload.ticketId, ruleUsers)
        : [];
      const customerReplySubject = `Customer Reply on ${boardName} • ${ticket.title}`;
      for (const recipient of ruleRecipients) {
        await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          to: recipient.email,
          addressedAs: 'msp',
          subject: customerReplySubject,
          template: 'ticket-board-customer-reply',
          context: buildContext(internalUrl),
          replyContext: boardReplyReplyContext,
          attachments: inlineCommentImageAttachments,
          ...commentQuote,
        }, 'Board Ticket Customer Reply', recipient.userId);
        excludedBoardRuleUserIds.add(recipient.userId);
      }

      let addressesSent = 0;
      for (const address of ruleAddresses) {
        const sentToAddress = await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          to: address.email,
          addressedAs: 'msp',
          subject: customerReplySubject,
          template: 'ticket-board-customer-reply',
          context: buildContext(internalUrl),
          replyContext: { ...boardReplyReplyContext, issueReplyToken: false },
          attachments: inlineCommentImageAttachments,
          ...commentQuote,
        }, 'Board Ticket Customer Reply');
        if (sentToAddress) addressesSent += 1;
      }
      if (addressesSent > 0) {
        // Never log the addresses themselves.
        logger.info('[TicketEmailSubscriber] Sent board notification rule emails to address recipients (customer reply)', {
          eventId: event.id,
          ticketId: payload.ticketId,
          boardId: ticket.board_id,
          addressCount: addressesSent,
        });
      }
    }

    if (isPublicComment && isFromAgent && shouldSendTicketCommentNotification(suppression, 'contact')) {
      const groups = await loadContactGroupRecipients(
        db, tenantId, [ticket, ...groupedChildren.map(({ child }) => child)],
      );
      await sendContactGroupCopies({
        db,
        tenantId,
        ticket,
        group: groups.get(ticket.ticket_id) ?? null,
        notification: 'comment',
        commentId: payload.comment?.id,
        isReached: hasReceivedComment,
        send: (member) => sendIfUnique({
          tenantId,
          ...emailEntityContext,
          contactId: member.contactId,
          recipientClientId: ticket.client_id || undefined,
          to: member.email,
          addressedAs: 'client',
          subject: `New Comment on Ticket: ${ticket.title}`,
          template: 'ticket-comment-added',
          context: buildContext(portalUrl),
          replyContext: {
            ticketId: ticket.ticket_id || payload.ticketId,
            commentId: payload.comment?.id,
            threadId: ticket.email_metadata?.threadId
          },
          attachments: inlineCommentImageAttachments,
          ...commentQuote,
          ...commentThreadHeaderParams,
        }, 'Ticket Comment Added'),
      });
      for (const { child, message } of groupedChildren) {
        await sendContactGroupCopies({
          db,
          tenantId,
          ticket: child,
          group: groups.get(child.ticket_id) ?? null,
          notification: 'comment',
          isReached: hasReceivedComment,
          send: (member) => sendIfUnique(
            { ...message, contactId: member.contactId, to: member.email },
            'Ticket Comment Added (Bundled Child)',
          ),
        });
      }
    }

    return reachedEmails;
  } catch (error) {
    logger.error('Error handling ticket comment added event:', {
      error,
      eventId: event.id,
      ticketId: payload.ticketId
    });
    throw error;
  }
}

/**
 * Emails the internal users mentioned by name in a new ticket comment (`@everyone` is in-app only),
 * except those its standard email already reached. Best-effort: a failure is logged and never
 * reaches the event handler, because a rethrow would redeliver the event and repeat those emails.
 */
async function sendTicketCommentMentionEmails(
  event: TicketCommentAddedEvent,
  reachedEmails: ReadonlySet<string>,
): Promise<void> {
  const { payload } = event;
  const { tenantId, ticketId, comment } = payload;
  try {
    if (!shouldSendTicketCommentNotification(resolveTicketNotificationSuppression(payload), 'internal')) return;
    const actor = readTicketNotificationActor(payload, tenantId, payload.userId);
    const mentionedIds = individualMentionIds(extractMentionUserIds(comment?.content)).filter((id) => id !== actor.userId);
    if (mentionedIds.length === 0) return;

    const db = await getConnection(tenantId);
    const scopedDb = tenantDb(db, tenantId);
    const ticket = await scopedDb.table('tickets')
      .select('ticket_id', 'ticket_number', 'title', 'board_id')
      .where({ ticket_id: ticketId })
      .first();
    if (!ticket) {
      logger.warn('[TicketEmailSubscriber] Skipping mention emails; ticket not found', { eventId: event.id, tenantId, ticketId });
      return;
    }

    // A mention only nominates: the email quotes the comment, so it needs ticket read like the in-app row.
    const userIds = await filterUserIdsWhoCanReadTicket(db, tenantId, ticketId, mentionedIds, { outOfScopeSeats: 'refuse' });
    if (userIds.length === 0) return;

    const batch = await prefetchMentionRecipients(db, tenantId, userIds, ticketId);
    const recipients = userIds.filter((userId) => {
      const target = batch.forUser(userId);
      return target && !reachedEmails.has(normalizeRecipientEmail(target.email));
    });
    if (recipients.length === 0) return;

    const authorName = await resolveTicketNotificationActorName(tenantId, actor, async () => {
      const author = actor.userId
        ? await scopedDb.table('users').select('first_name', 'last_name').where({ user_id: actor.userId }).first()
        : null;
      const displayName = author ? `${author.first_name ?? ''} ${author.last_name ?? ''}`.trim() : '';
      return displayName || usableDisplayName(comment?.author) || (actor.userId ? 'Someone' : 'System');
    });
    const { internalUrl } = await resolveNotificationLinks(db, tenantId, {
      type: 'ticket',
      ticketId,
      ticketNumber: ticket.ticket_number,
      commentId: comment?.id,
    });
    const audience = lazyAudience(() => readTicketCommentAudience(db, tenantId, comment?.id));
    const renderedComment = await renderMentionComment(db, tenantId, comment?.content, ticketId);

    await deliverUserMentionEmails(db, tenantId, recipients, {
      authorName,
      entityType: 'ticket',
      entityName: `#${ticket.ticket_number || 'New Ticket'}`,
      contextName: ticket.title,
      url: internalUrl,
      mailClass: 'ticket',
      entityId: ticket.ticket_id,
      boardId: ticket.board_id,
      ticketAudience: { ticketId, audience },
    }, batch, renderedComment);
  } catch (error) {
    logger.error('[TicketEmailSubscriber] Mention emails failed', { eventId: event.id, tenantId, ticketId, error });
  }
}

type ResolutionCommentRow = {
  comment_id?: string;
  note?: unknown;
  is_internal?: boolean | null;
  metadata?: unknown;
} | null | undefined;

/** One resolution comment as the close email prints it. */
function closeEmailResolutionHtml(comment: ResolutionCommentRow): string {
  if (!comment) return '';
  const formatting = formatBlockNoteContent(comment.note);
  return formatting.html || formatting.text || '';
}

/**
 * Close-email resolution bodies, split by recipient visibility. A resolution can
 * be marked internal, which makes it MSP-only: the contact, bundle child
 * requester and external watcher mails must then quote nothing rather than the
 * internal body.
 */
function resolveCloseEmailResolutions(
  latestResolution: ResolutionCommentRow,
  latestClientVisibleResolution: ResolutionCommentRow,
): { internalResolutionHtml: string; externalResolutionHtml: string } {
  return {
    internalResolutionHtml: closeEmailResolutionHtml(latestResolution),
    // Defence in depth: an internal row reaching this argument still yields an
    // empty external body.
    externalResolutionHtml: latestClientVisibleResolution?.is_internal
      ? ''
      : closeEmailResolutionHtml(latestClientVisibleResolution),
  };
}

/** Comment ids and event ids are written by the server; the ledger and the pairing take nothing else. */
const EMAIL_LEDGER_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The comments this close wrote and whose comment email it suppressed, as the event names them.
 * An empty list is the normal shape of a close that wrote nothing: the notification still goes
 * out, carrying no files of an earlier resolution.
 */
function readClosingCommentIds(payload: { closingCommentIds?: unknown }): string[] {
  const ids = Array.isArray(payload.closingCommentIds) ? payload.closingCommentIds : [];
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && EMAIL_LEDGER_UUID_PATTERN.test(id)))];
}

async function handleTicketClosed(event: TicketClosedEvent): Promise<void> {
  const { payload } = event;
  const { tenantId } = payload;
  const suppression = resolveTicketNotificationSuppression(payload);
  // Resolve userId from domain-specific field or base field, falling back to legacy
  const closerUserId = (payload as any).closedByUserId || payload.actorUserId || (payload as any).userId;
  // This close's identity for the delivery ledger. It is the event's own id, which survives every
  // redelivery of the same close and every queued retry of one of its messages; a later close of
  // the same ticket is a different event, and so a different set of deliveries.
  const closeEventId = typeof event.id === 'string' && EMAIL_LEDGER_UUID_PATTERN.test(event.id) ? event.id : undefined;

  try {
    const db = await getConnection(tenantId);

    // Get ticket details with all required fields
    const ticket = await fetchTicketForEmail(db, tenantId, payload.ticketId);

    if (!ticket) {
      logger.warn('Could not send ticket closed email - missing ticket:', {
        eventId: event.id,
        ticketId: payload.ticketId
      });
      return;
    }

    const safeString = (value?: unknown) => {
      if (typeof value === 'string') {
        return value.trim();
      }
      if (value === null || value === undefined) {
        return '';
      }
      return String(value).trim();
    };

    const emailTimeZone = await resolveEffectiveTimeZone(db, tenantId, closerUserId);
    // Shared context reused across recipients; use tenant default locale
    // (falls back to system default 'en').
    const emailLocale = await getTenantDefaultLocale(tenantId);

    const priorityName = safeString(ticket.priority_name) || 'Unspecified';
    const statusName = safeString(ticket.status_name) || 'Unknown';
    const metaLine = `Ticket #${ticket.ticket_number} · ${priorityName} Priority · ${statusName}`;
    const priorityColor = safeString(ticket.priority_color) || '#8A4DEA';

    const clientName = safeString(ticket.client_name) || 'Unassigned Client';

    const assignedToName = safeString(ticket.assigned_to_name) || 'Unassigned';
    const assignedEmail = safeString(ticket.assigned_to_email);
    const assignedToEmailDisplay = assignedToName === 'Unassigned'
      ? 'Not assigned'
      : assignedEmail || 'Not provided';
    const assignedDetails = assignedToName === 'Unassigned'
      ? 'Unassigned'
      : assignedEmail
        ? `${assignedToName} (${assignedEmail})`
        : assignedToName;

    const requesterName = safeString(ticket.contact_name) || 'Not specified';
    const requesterEmail = safeString(ticket.contact_email) || 'Not provided';
    const requesterPhone = safeString(ticket.contact_phone) || 'Not provided';
    const requesterContactParts: string[] = [];
    if (requesterEmail && requesterEmail !== 'Not provided') {
      requesterContactParts.push(requesterEmail);
    }
    if (requesterPhone && requesterPhone !== 'Not provided') {
      requesterContactParts.push(requesterPhone);
    }
    const requesterDetailsParts: string[] = [];
    if (requesterName && requesterName !== 'Not specified') {
      requesterDetailsParts.push(requesterName);
    }
    requesterDetailsParts.push(...requesterContactParts);
    const requesterContact = requesterContactParts.length > 0 ? requesterContactParts.join(' · ') : 'Not provided';
    const requesterDetails = requesterDetailsParts.length > 0 ? requesterDetailsParts.join(' · ') : 'Not specified';

    const boardName = safeString(ticket.board_name) || 'Not specified';
    const categoryName = safeString(ticket.category_name);
    const subcategoryName = safeString(ticket.subcategory_name);
    const categoryDetails = categoryName && subcategoryName
      ? `${categoryName} / ${subcategoryName}`
      : categoryName || subcategoryName || 'Not categorized';

    const locationSegments: string[] = [];
    const locationName = safeString(ticket.location_name);
    if (locationName) {
      locationSegments.push(locationName);
    }
    const addressLines = [displayAddressField(safeString(ticket.address_line1)), safeString(ticket.address_line2)].filter(Boolean);
    const cityState = [displayAddressField(safeString(ticket.city)), safeString(ticket.state_province)].filter(Boolean).join(', ');
    const postalCountry = [safeString(ticket.postal_code), displayCountry(undefined, safeString(ticket.country_code))].filter(Boolean).join(' ');
    const locationDetailsParts = [...addressLines];
    if (cityState) {
      locationDetailsParts.push(cityState);
    }
    if (postalCountry) {
      locationDetailsParts.push(postalCountry);
    }
    if (locationDetailsParts.length > 0) {
      locationSegments.push(locationDetailsParts.join(' · '));
    }
    const locationSummary = locationSegments.length > 0 ? locationSegments.join(' • ') : 'Not specified';

    const rawDescription = await resolveTicketRawDescription(ticket as Record<string, unknown>);
    // The close templates show the resolution and the detail blocks, not the
    // description, so its images are not inlined here (orphan parts otherwise).
    const descriptionParts = await buildTicketDescriptionEmailParts({
      db,
      tenantId,
      ticketId: payload.ticketId,
      rawDescription,
      inlineImages: false,
    });
    const description = descriptionParts.text;

    const optionalMeta = { tenantId, ticketId: payload.ticketId };
    const changes = await optionalEmailData('the close change list', '',
      () => formatChanges(db, payload.changes || {}, tenantId, emailTimeZone, emailLocale), optionalMeta);

    // Get closer's name
    const closedBy = await optionalEmailData('the closer name', 'System', async () => {
      if (!closerUserId) return 'System';
      const closer = await tenantDb(db, tenantId).table('users').where({ user_id: closerUserId }).first();
      return closer ? `${closer.first_name} ${closer.last_name}` : 'System';
    }, optionalMeta);

    // What THIS close wrote, named by the event (`closingCommentIds`), because a timestamp or
    // "the latest resolution" alone picks up a resolution that was posted earlier and already had
    // its own comment email. Re-read here, so a comment deleted or unpublished since the close is
    // no longer paired.
    const closingCommentIds = readClosingCommentIds(payload);
    const closingComments: ResolutionCommentRow[] = closingCommentIds.length > 0
      ? await tenantDb(db, tenantId).table('comments')
        .where({ ticket_id: payload.ticketId, publish_state: 'published' })
        .whereRaw('?', [mainStreamCommentSql(db, 'comments')])
        .whereIn('comment_id', closingCommentIds)
        .whereNull('deleted_at')
        .orderBy('created_at', 'asc')
      : [];
    const lastOf = (rows: ResolutionCommentRow[]) => (rows.length > 0 ? rows[rows.length - 1] : null);
    // A close can write both notes (a workflow does): staff read the latest of any visibility,
    // everyone outside the latest client-visible one.
    const pairedInternalComment = lastOf(closingComments);
    const pairedExternalComment = lastOf(closingComments.filter((comment) => !comment?.is_internal));
    // Nothing of this close to quote for an audience (the resolution predates it, or the close
    // wrote nothing that audience may read): the stored resolution text still belongs in the
    // Resolution box, but none of its files, links or images travel with this message.
    const storedResolutionQuery = () => tenantDb(db, tenantId).table('comments')
      .where({ ticket_id: payload.ticketId, is_resolution: true, publish_state: 'published' })
      .whereRaw('?', [mainStreamCommentSql(db, 'comments')])
      .whereNull('deleted_at')
      .orderBy('created_at', 'desc');
    const storedResolution = async (clientVisibleOnly: boolean): Promise<ResolutionCommentRow> => {
      const query = storedResolutionQuery();
      return clientVisibleOnly ? query.where('is_internal', false).first() : query.first();
    };
    // The close email is the only message a resolution written to close the ticket gets, so it
    // carries that resolution's images and files: its inline images become `cid:` parts here, and
    // the comment it quotes travels on every send so the files are prepared per recipient.
    const resolutionImages = (html: string, commentId?: string) => optionalEmailData(
      'the resolution inline images',
      { html, attachments: [] as EmailAttachment[], outcomes: [] },
      () => rewriteTicketImagesToCid({ db, tenantId, ticketId: payload.ticketId, html, cidScope: 'comment' }),
      { tenantId, ticketId: payload.ticketId, commentId },
    );
    const quoteResolution = (comment: ResolutionCommentRow) => (comment?.comment_id
      ? { ticketId: payload.ticketId, commentId: comment.comment_id, contextTarget: 'ticket.resolution' as const }
      : undefined);
    // Which comment each audience reads: the one this close wrote, else the resolution already on
    // the ticket. The visibility split is decided in one place, as before. The rendered comment is
    // also whose audience the message belongs to, paired or not.
    const internalSourceComment = pairedInternalComment ?? await storedResolution(false);
    const externalSourceComment = pairedExternalComment ?? await storedResolution(true);
    // A close that names nothing at all still has to carry a resolution written FOR a close: the
    // `closes_ticket` flag is what suppresses that comment's own email (see handleTicketCommentAdded),
    // so without this no message ever carries its files, inline images or one-off Cc/Bcc. Such rows
    // outlive the close they were written for — before this change the resolution was stored before
    // the status, so a refused or abandoned close leaves one behind on an open ticket — and the
    // close that finally lands (a status change in the portal, the REST API) wrote no comment to
    // name. A resolution NOT written to close the ticket had its own comment email, with its files
    // and its copied recipients, so it stays a quote-free text in the Resolution box. A close that
    // DID name what it wrote is trusted exactly: it never reaches back to an older resolution the
    // other audience happens to read.
    const writtenToCloseTicket = (comment: ResolutionCommentRow): ResolutionCommentRow =>
      (closingCommentIds.length === 0 && readCommentClosesTicket(comment?.metadata) ? comment : null);
    const quotedInternalComment = pairedInternalComment ?? writtenToCloseTicket(internalSourceComment);
    const quotedExternalComment = pairedExternalComment ?? writtenToCloseTicket(externalSourceComment);
    const { internalResolutionHtml, externalResolutionHtml } = resolveCloseEmailResolutions(
      internalSourceComment,
      externalSourceComment,
    );
    type CloseResolutionRendering = { html: string; attachments: EmailAttachment[]; quotedComment?: SendEmailParams['quotedComment'] };
    // Quoting is keyed on the comment row, never on the rendered body: a resolution typed as
    // nothing but an attached file renders to no text at all, and that file is exactly what has to
    // travel. A body this close did not write keeps its text and loses its images.
    const renderResolution = async (html: string, paired: ResolutionCommentRow): Promise<CloseResolutionRendering> => {
      if (!paired) return { html: stripTicketImagesFromHtml(html), attachments: [] };
      const inlined = await resolutionImages(html, paired.comment_id);
      return { html: inlined.html, attachments: inlined.attachments, quotedComment: quoteResolution(paired) };
    };
    const internalResolution = await renderResolution(internalResolutionHtml, quotedInternalComment);
    // One rewrite when both renderings quote the same comment: identical bodies, identical parts.
    const externalResolution = quotedExternalComment?.comment_id === quotedInternalComment?.comment_id && externalResolutionHtml === internalResolutionHtml
      ? internalResolution
      : await renderResolution(externalResolutionHtml, quotedExternalComment);
    const internalQuotedComment = internalResolution.quotedComment;
    const externalQuotedComment = externalResolution.quotedComment;
    // A comment written to close the ticket has its own comment email suppressed, so this message
    // is the one that carries its one-off Cc/Bcc — whether this close named it or an earlier,
    // abandoned close left it behind. A resolution that was not written to close the ticket had its
    // own comment email, and its copied recipients were mailed there.
    const closePairedResolutionComment = quotedExternalComment;
    // Only a close that really carries files claims a delivery row. There the claim earns its
    // keep — nobody should be mailed the same attachments or download links twice, and an unknown
    // provider outcome has to be reconciled rather than repeated. A close with nothing managed
    // attached keeps the plain retry behaviour every other ticket email has: EventEmailRetryQueue
    // can replay it, because what a replay risks duplicating is only the notification.
    const quotedCloseCommentIds = [...new Set(
      [quotedInternalComment?.comment_id, quotedExternalComment?.comment_id]
        .filter((id): id is string => typeof id === 'string'),
    )];
    const closeCarriesManagedFiles = quotedCloseCommentIds.length > 0 && Boolean(
      await tenantDb(db, tenantId).table('ticket_comment_attachments')
        .whereIn('comment_id', quotedCloseCommentIds)
        .first(),
    );
    const closeDeliveryEventId = closeCarriesManagedFiles ? closeEventId : undefined;

    const { internalUrl, portalUrl } = await resolveTicketLinks(db, tenantId, ticket.ticket_id, ticket.ticket_number);

    // One hour-block lookup per client per event, shared by the master ticket
    // and every bundled child (bundle children normally share the master's client).
    const hourBlockByClient = new Map<string, Promise<number>>();
    const resolveHourBlockMinutes: HourBlockMinutesResolver = (clientId) => {
      let lookup = hourBlockByClient.get(clientId);
      if (!lookup) {
        lookup = getAvailableHourBlockMinutes(db, tenantId, clientId);
        hourBlockByClient.set(clientId, lookup);
      }
      return lookup;
    };

    // Fetch each ticket's data once; format it after the actual recipient and locale are known.
    const masterDetailRows = await fetchTicketEmailDetailRows(
      db, tenantId, [ticket.ticket_id],
    ).catch((error): Map<string, TicketDetailRows> | null => {
      logger.warn('[TicketEmailSubscriber] Failed to fetch ticket email detail rows; sending without details:', {
        ticketId: ticket.ticket_id,
        tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return null;
    });
    const detailBlocksByTicketAndLocale = new Map<string, Promise<TicketEmailDetailBlocks>>();
    const detailsForTicket = (
      ticketId: string,
      clientId: string | null | undefined,
      rows: Map<string, TicketDetailRows> | null,
    ): TicketDetailsForLocale => (locale) => {
      const key = JSON.stringify([ticketId, locale]);
      let blocks = detailBlocksByTicketAndLocale.get(key);
      if (!blocks) {
        blocks = rows
          ? buildTicketEmailDetailBlocksFromRows(
            ticketId, clientId, rows, emailTimeZone, locale, resolveHourBlockMinutes,
          ).catch((error) => {
            logger.warn('[TicketEmailSubscriber] Failed to build ticket email detail blocks; sending without details:', {
              ticketId,
              tenantId,
              error: error instanceof Error ? error.message : 'Unknown error',
            });
            return emptyTicketEmailDetailBlocks(locale);
          })
          : Promise.resolve(emptyTicketEmailDetailBlocks(locale));
        detailBlocksByTicketAndLocale.set(key, blocks);
      }
      return blocks;
    };
    const masterDetailsForLocale = detailsForTicket(ticket.ticket_id, ticket.client_id, masterDetailRows);
    const baseTicketContext = {
      id: ticket.ticket_number,
      title: ticket.title,
      description,
      descriptionHtml: descriptionParts.html,
      priority: priorityName,
      priorityColor,
      status: statusName,
      metaLine,
      clientName,
      assignedToName,
      assignedToEmail: assignedToEmailDisplay,
      assignedDetails,
      requesterName,
      requesterEmail,
      requesterPhone,
      requesterContact,
      requesterDetails,
      board: boardName,
      category: categoryName || 'Not categorized',
      subcategory: subcategoryName || 'Not specified',
      categoryDetails,
      locationSummary,
      changes,
      closedBy,
      ...emptyTicketEmailDetailBlocks(emailLocale),
      // Client-safe by default: every context that spreads this base is
      // external except internalContext, which overrides the body below.
      resolution: externalResolution.html
    };

    const externalContext = {
      ticket: {
        ...baseTicketContext,
        url: portalUrl
      }
    };
    const internalContext = {
      ticket: {
        ...baseTicketContext,
        resolution: internalResolution.html,
        url: internalUrl
      }
    };

    // The internal rendering shows one comment, whatever its visibility, so its audience is that
    // comment's — the one this close wrote when there is one, else the resolution already on the
    // ticket. A recipient whose audience does not admit it gets the client-visible rendering
    // instead, still with the MSP link. Every other rendering is client-safe already.
    const internalCloseAudience: TicketEmailAudience = [
      {
        audience: internalSourceComment?.comment_id
          ? lazyAudience(() => readTicketCommentAudience(db, tenantId, internalSourceComment.comment_id!))
          : 'requester',
      },
      // Swapped to the client-visible resolution: its body, its inline images and its files,
      // never the internal resolution's.
      { audience: 'requester', content: {
        context: { ticket: { ...externalContext.ticket, url: internalUrl } },
        attachments: externalResolution.attachments,
        quotedComment: externalQuotedComment,
      } },
    ];

    // Send to contact email if available, otherwise client email
    const primaryEmail = safeString(ticket.contact_email) || safeString(ticket.client_email);
    const primaryContactId =
      safeString(ticket.contact_email) && ticket.contact_name_id ? String(ticket.contact_name_id).trim() : undefined;
    const emailEntityContext = {
      entityType: 'ticket',
      entityId: ticket.ticket_id || payload.ticketId
    };
    const activeWatcherEmails = extractActiveWatcherEmails(ticket.attributes);
    const sentEmails = new Set<string>();
    const reachedEmails = new Set<string>();
    const sendIfUnique = async (
      params: TicketNotificationParams,
      subtypeName: string,
      recipientUserId?: string | null
    ): Promise<boolean> => {
      const email = params.to?.trim();
      if (!isValidEmail(email)) {
        return false;
      }

      const key = normalizeRecipientEmail(email);
      if (sentEmails.has(key)) {
        return false;
      }

      sentEmails.add(key);
      // The flag reports whether a message really went out, so the Cc/Bcc
      // fallback below never treats a gated send as "the requester was reached".
      // Which resolution this copy quotes decides which files it carries.
      const internalRendering = params.context === internalContext;
      const sent = await sendNotificationIfEnabled({
        ...params,
        detailBlocksForLocale: params.detailBlocksForLocale ?? masterDetailsForLocale,
        audienceContent: internalRendering ? internalCloseAudience : TICKET_FACTS_AUDIENCE,
        attachments: params.attachments ?? (internalRendering ? internalResolution.attachments : externalResolution.attachments),
        quotedComment: params.quotedComment ?? (internalRendering ? internalQuotedComment : externalQuotedComment),
        // One delivery per actual recipient of a close that carries files, under the close's own
        // identity: a replay finds the `sent` rows and mails nobody twice, a confirmed failure is
        // retried, and an already-sent comment email can never suppress the close itself.
        ...(closeDeliveryEventId ? {
          delivery: {
            ledger: TICKET_CLOSE_EMAIL_LEDGER,
            key: { close_event_id: closeDeliveryEventId, recipient: email },
            extra: { recipient_role: 'to' },
            trackCopies: true,
          },
        } : {}),
        mailClass: 'ticket',
        boardId: params.boardId ?? ticket.board_id,
      }, subtypeName, recipientUserId ?? undefined);
      if (sent) reachedEmails.add(key);
      return sent;
    };

    // The requester is the `To` of the close message, so they never belong in
    // its Cc/Bcc.
    const {
      cc: oneOffCc,
      bcc: oneOffBcc,
      hasAny: hasOneOffRecipients,
      headerParams: oneOffHeaderParams,
    } = selectOneOffEmailRecipients(
      readCommentEmailRecipients(closePairedResolutionComment?.metadata),
      [primaryEmail]
    );
    // Anyone carried on the close message has had it; watchers, the assigned
    // agent and additional agents in those lists get no second copy.
    const markOneOffRecipientsSent = () => {
      for (const entry of [...oneOffCc, ...oneOffBcc]) {
        sentEmails.add(normalizeRecipientEmail(entry.email));
        reachedEmails.add(normalizeRecipientEmail(entry.email));
      }
    };
    const closeReplyContext = {
      ticketId: ticket.ticket_id || payload.ticketId,
      threadId: ticket.email_metadata?.threadId
    };

    let primaryCloseEmailSent = false;
    if (!shouldSendContactFacingTicketEmail(suppression)) {
      logger.debug('[TicketEmailSubscriber] Skipped ticket closed contact notification due to suppression', {
        eventId: event.id,
        ticketId: payload.ticketId,
        tenantId,
      });
    } else if (!primaryEmail) {
      logger.warn('Could not send ticket closed email - missing contact and client email:', {
        eventId: event.id,
        ticketId: payload.ticketId
      });
    } else {
      // Send to primary recipient - external user, no userId
      primaryCloseEmailSent = await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        contactId: primaryContactId,
        recipientClientId: ticket.client_id || undefined,
        to: primaryEmail,
        addressedAs: 'client',
        subject: `Ticket Closed: ${ticket.title}`,
        template: 'ticket-closed',
        context: externalContext,
        replyContext: closeReplyContext,
        // Real Cc/Bcc headers from the resolution that closed the ticket, so
        // the requester sees who was copied and reply-all reaches them.
        ...oneOffHeaderParams,
      }, 'Ticket Closed');
      if (primaryCloseEmailSent) {
        markOneOffRecipientsSent();
      }
    }

    // No requester mail went out (no address, or suppressed) but the agent still
    // chose recipients for this resolution, so they get the close message
    // directly. A message with several Bcc addresses and an empty To is
    // rejected by some providers, so a Bcc-only list becomes one message per
    // address. The same notification gate applies: a tenant with closed-ticket
    // emails switched off mails nobody, copied recipients included.
    if (hasOneOffRecipients && !primaryCloseEmailSent) {
      const fallbackBase = {
        tenantId,
        ...emailEntityContext,
        subject: `Ticket Closed: ${ticket.title}`,
        template: 'ticket-closed',
        addressedAs: 'client' as const,
        context: externalContext,
        replyContext: closeReplyContext,
        ...(ticket.client_id ? { recipientClientId: ticket.client_id } : {}),
      };

      if (oneOffCc.length > 0) {
        // The first Cc address carries the `To`, so the send still keys on a
        // single address.
        const [firstCc, ...remainingCc] = oneOffCc;
        const sent = await sendIfUnique({
          ...fallbackBase,
          to: firstCc.email,
          ...(remainingCc.length > 0 ? { cc: remainingCc } : {}),
          ...(oneOffBcc.length > 0 ? { bcc: oneOffBcc } : {}),
        }, 'Ticket Closed');
        if (sent) {
          markOneOffRecipientsSent();
        }
      } else {
        for (const entry of oneOffBcc) {
          await sendIfUnique({ ...fallbackBase, to: entry.email }, 'Ticket Closed');
        }
      }
    }

    // Bundled tickets shared with a contact group of their own, and the child's copy its members get.
    const groupedChildren: Array<{ child: Record<string, any>; message: Omit<TicketNotificationParams, 'to'> }> = [];

    // If this ticket is a bundle master, default behavior is to notify all child requesters on closure.
    if (!shouldSendContactFacingTicketEmail(suppression)) {
      logger.debug('[TicketEmailSubscriber] Skipped bundle child requester close notifications due to suppression', {
        eventId: event.id,
        ticketId: payload.ticketId,
        tenantId,
      });
    } else {
      const bundleChildren = await fetchBundleChildTicketsForEmail(db, tenantId, payload.ticketId);

      if (bundleChildren.length > 0) {
        const bundlePortalCtx = await resolvePortalLinkContext(db, tenantId);
        // Same supplemental rule as the master: one batched fetch for every
        // child; if it fails, children are still sent without details.
        const childDetailRows = await fetchTicketEmailDetailRows(
          db, tenantId, bundleChildren.map((child) => child.ticket_id),
        ).catch((error): Map<string, TicketDetailRows> | null => {
          logger.warn('[TicketEmailSubscriber] Failed to fetch bundled child detail rows; sending without details:', {
            ticketIds: bundleChildren.map((child) => child.ticket_id),
            tenantId,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
          return null;
        });
        for (const child of bundleChildren) {
          const childPrimaryEmail = safeString(child.contact_email) || safeString(child.client_email);

          const childMeta = child.email_metadata || {};
          const childMessageId = childMeta.messageId;
          const headers: Record<string, string> = {};
          if (childMessageId) {
            headers['In-Reply-To'] = childMessageId;
            const refs = Array.isArray(childMeta.references) ? childMeta.references : [];
            headers['References'] = [...refs, childMessageId].join(' ');
          }

          const { portalUrl: childPortalUrl } = buildTicketLinks(bundlePortalCtx, child.ticket_id);
          const message: Omit<TicketNotificationParams, 'to'> = {
            tenantId,
            entityType: 'ticket',
            entityId: child.ticket_id,
            detailBlocksForLocale: detailsForTicket(child.ticket_id, child.client_id, childDetailRows),
            addressedAs: 'client',
            subject: `Ticket Closed: ${ticket.title}`,
            template: 'ticket-closed',
            context: {
              ticket: {
                ...baseTicketContext,
                id: child.ticket_number,
                clientName: safeString(child.client_name) || baseTicketContext.clientName,
                requesterName: safeString(child.contact_name) || baseTicketContext.requesterName,
                requesterEmail: safeString(child.contact_email) || safeString(child.client_email) || baseTicketContext.requesterEmail,
                requesterPhone: safeString(child.contact_phone) || baseTicketContext.requesterPhone,
                url: childPortalUrl
              }
            },
            replyContext: {
              ticketId: child.ticket_id,
              threadId: childMeta.threadId
            },
            headers: Object.keys(headers).length > 0 ? headers : undefined,
            recipientClientId: child.client_id || undefined
          };
          if (child.contact_group_id) groupedChildren.push({ child, message });
          if (!childPrimaryEmail) continue;
          await sendIfUnique({ ...message, to: childPrimaryEmail }, 'Ticket Closed (Bundled Child)');
        }
      }
    }

    // Send to assigned user if different from primary email
    if (!shouldSendInternalTicketEmail(suppression)) {
      logger.debug('[TicketEmailSubscriber] Skipped ticket closed internal email notifications due to suppression', {
        eventId: event.id,
        ticketId: payload.ticketId,
        tenantId,
      });
    } else if (assignedEmail && assignedEmail !== primaryEmail) {
      await sendIfUnique({
        tenantId,
        ...emailEntityContext,
        to: assignedEmail,
        addressedAs: 'msp',
        subject: `Ticket Closed: ${ticket.title}`,
        template: 'ticket-closed',
        context: internalContext,
        replyContext: {
          ticketId: ticket.ticket_id || payload.ticketId,
          threadId: ticket.email_metadata?.threadId
        },
      }, 'Ticket Closed', ticket.assigned_to);
    }

    // Get and notify all additional resources
    const additionalResources = await fetchAdditionalTicketResources(db, tenantId, payload.ticketId);

    if (shouldSendInternalTicketEmail(suppression)) {
      // Send to all additional resources
      for (const resource of additionalResources) {
        if (isValidEmail(resource.email)) {
          await sendIfUnique({
            tenantId,
            ...emailEntityContext,
            to: resource.email ?? '',
            addressedAs: 'msp',
            subject: `Ticket Closed: ${ticket.title}`,
            template: 'ticket-closed',
            context: internalContext,
            replyContext: {
              ticketId: ticket.ticket_id || payload.ticketId,
              threadId: ticket.email_metadata?.threadId
            },
          }, 'Ticket Closed', resource.user_id);
        }
      }
    }

    // LEVERAGE: pattern watcher-block-classification — internal-watcher classification and the per-watcher send loop are repeated at each ticket event handler.
    const internalWatcherEmails = await resolveInternalWatcherEmails(db, tenantId, activeWatcherEmails, { ticketId: payload.ticketId });
    await sendOneEmailPerWatcher(
      activeWatcherEmails,
      async (watcherEmail) => {
        const isInternalWatcher = internalWatcherEmails.has(normalizeRecipientEmail(watcherEmail));
        if (!shouldSendTicketClosedWatcherEmail(suppression, isInternalWatcher)) {
          logger.debug('[TicketEmailSubscriber] Skipped ticket closed watcher email due to suppression', {
            eventId: event.id,
            ticketId: payload.ticketId,
            tenantId,
            watcherType: isInternalWatcher ? 'internal' : 'external',
          });
          return;
        }

        const watcherContext = isInternalWatcher
          ? internalContext
          : externalContext;
        await sendIfUnique({
          tenantId,
          ...emailEntityContext,
          to: watcherEmail,
          addressedAs: isInternalWatcher ? 'msp' : 'client',
          subject: `Ticket Closed: ${ticket.title}`,
          template: 'ticket-closed',
          context: watcherContext,
          replyContext: {
            ticketId: ticket.ticket_id || payload.ticketId,
            threadId: ticket.email_metadata?.threadId
          },
        }, 'Ticket Closed');
      },
      {
        excludeEmails: sentEmails,
      }
    );

    if (shouldSendContactFacingTicketEmail(suppression)) {
      const groups = await loadContactGroupRecipients(
        db, tenantId, [ticket, ...groupedChildren.map(({ child }) => child)],
      );
      await sendContactGroupCopies({
        db,
        tenantId,
        ticket,
        group: groups.get(ticket.ticket_id) ?? null,
        notification: 'closed',
        isReached: (email) => reachedEmails.has(email),
        send: (member) => sendIfUnique({
          tenantId,
          ...emailEntityContext,
          contactId: member.contactId,
          recipientClientId: ticket.client_id || undefined,
          to: member.email,
          addressedAs: 'client',
          subject: `Ticket Closed: ${ticket.title}`,
          template: 'ticket-closed',
          context: externalContext,
          replyContext: closeReplyContext,
        }, 'Ticket Closed'),
      });
      for (const { child, message } of groupedChildren) {
        await sendContactGroupCopies({
          db,
          tenantId,
          ticket: child,
          group: groups.get(child.ticket_id) ?? null,
          notification: 'closed',
          isReached: (email) => reachedEmails.has(email),
          send: (member) => sendIfUnique(
            { ...message, contactId: member.contactId, to: member.email },
            'Ticket Closed (Bundled Child)',
          ),
        });
      }
    }

  } catch (error) {
    logger.error('Error handling ticket closed event:', {
      error,
      eventId: event.id,
      ticketId: payload.ticketId
    });
    throw error;
  }
}

/**
 * Handle all ticket events
 */
export async function handleTicketEvent(event: BaseEvent): Promise<void> {
  console.log('[TicketEmailSubscriber] Handling ticket event:', {
    eventId: event.id,
    eventType: event.eventType,
    timestamp: event.timestamp
  });

  const eventSchema = EventSchemas[event.eventType];
  if (!eventSchema) {
    logger.warn('[TicketEmailSubscriber] Unknown event type:', {
      eventType: event.eventType,
      eventId: event.id
    });
    return;
  }

  const validatedEvent = eventSchema.parse(event);

  // Durable inbound outbox events are at-least-once with a bounded duplicate
  // window for external (email) effects: fenced reservation -> send -> fenced
  // completion. A crash between reservation and completion leaves an expired
  // reclaimable reservation, so redelivery retries the send (possibly duplicating
  // it within the window); the attempt cap dead-letters a poisoned send. See
  // inboundEmailConsumerDedupe.ts.
  const tenantId = (validatedEvent.payload as { tenantId?: unknown } | null)?.tenantId;
  const isCandidate = typeof tenantId === 'string' && tenantId
    && INBOUND_OUTBOX_EVENT_TYPES.has(event.eventType);
  if (isCandidate) {
    let db: Knex;
    try {
      db = await getConnection(tenantId);
    } catch (error) {
      logger.warn('[TicketEmailSubscriber] Tenant connection unavailable; delivering normally', {
        eventId: event.id,
        eventType: event.eventType,
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      await dispatchTicketEmailHandlers(validatedEvent as any);
      return;
    }
    const outcome = await withInboundOutboxDelivery({
      event: { id: event.id, eventType: event.eventType, payload: (validatedEvent as any).payload },
      consumer: INBOUND_OUTBOX_EMAIL_CONSUMER,
      db,
      owner: newInboundDeliveryOwner(),
      effect: () => dispatchTicketEmailHandlers(validatedEvent as any),
    });
    if (outcome.status === 'skipped') {
      logger.info('[TicketEmailSubscriber] Skipping already-delivered inbound outbox event', {
        eventId: event.id,
        eventType: event.eventType,
        tenantId,
        consumer: INBOUND_OUTBOX_EMAIL_CONSUMER,
      });
    } else if (outcome.status === 'failed') {
      logger.warn('[TicketEmailSubscriber] Inbound outbox delivery failed; recovery will retry', {
        eventId: event.id,
        eventType: event.eventType,
        tenantId,
        consumer: INBOUND_OUTBOX_EMAIL_CONSUMER,
      });
    }
    return;
  }

  await dispatchTicketEmailHandlers(validatedEvent as any);
}

async function dispatchTicketEmailHandlers(validatedEvent: any): Promise<void> {
  switch (validatedEvent.eventType) {
    case 'TICKET_CREATED':
      await handleTicketCreated(validatedEvent as TicketCreatedEvent);
      break;
    case 'TICKET_STATUS_CHANGED':
      await handleTicketStatusChanged(validatedEvent);
      break;
    case 'TICKET_UPDATED':
      await handleTicketUpdated(validatedEvent as TicketUpdatedEvent);
      break;
    case 'TICKET_CLOSED':
      await handleTicketClosed(validatedEvent as TicketClosedEvent);
      break;
    case 'TICKET_ASSIGNED':
      await handleTicketAssigned(validatedEvent as TicketAssignedEvent);
      break;
    case 'TICKET_COMMENT_ADDED': {
      const event = validatedEvent as TicketCommentAddedEvent;
      const reachedEmails = await handleTicketCommentAdded(event);
      if (reachedEmails) await sendTicketCommentMentionEmails(event, reachedEmails);
      break;
    }
    default:
      logger.warn('[TicketEmailSubscriber] Unhandled ticket event type:', {
        eventType: validatedEvent.eventType,
      });
  }
}

export const ticketEmailSubscriberTestHarness = {
  buildTicketSummaryEmailContext,
  resolveTicketNotificationSuppression,
  resolveAccumulatedTicketNotificationSuppression,
  splitAccumulatedChangesForContact,
  isContactSuppressedEvent,
  handleAccumulatedTicketUpdates,
  shouldSendContactFacingTicketEmail,
  shouldSendInternalTicketEmail,
  shouldSendTicketCommentNotification,
  shouldSendTicketWatcherEmail,
  shouldSendTicketClosedWatcherEmail,
  resolveCloseEmailResolutions,
  handleTicketCreated,
  handleTicketStatusChanged,
  handleTicketUpdated,
  handleTicketAssigned,
  handleTicketCommentAdded,
  sendTicketCommentMentionEmails,
  handleTicketClosed,
  handleTicketEvent,
  formatAccumulatedChanges,
  resolveChangeItems,
  resolveAccumulatedChangeGroups,
  flattenChangeGroups,
  resolveUpdatedByDisplay,
};

/**
 * Register email notification subscriber
 */
export async function registerTicketEmailSubscriber(): Promise<void> {
  try {
    console.log('[TicketEmailSubscriber] Starting registration');
    
    // Subscribe to all ticket events with a single handler
    const ticketEventTypes = [
      'TICKET_CREATED',
      'TICKET_STATUS_CHANGED',
      'TICKET_UPDATED',
      'TICKET_CLOSED',
      'TICKET_ASSIGNED',
      'TICKET_COMMENT_ADDED'
    ] as const;

    const channel = getEmailEventChannel();
    console.log(`[TicketEmailSubscriber] Using channel "${channel}" for ticket email events`);

    for (const eventType of ticketEventTypes) {
      // @ts-ignore - EventType union
      await getEventBus().subscribe(eventType, handleTicketEvent, { channel });
      console.log(`[TicketEmailSubscriber] Successfully subscribed to ${eventType} events on channel "${channel}"`);
    }

    console.log('[TicketEmailSubscriber] Registered handler for all ticket events');
  } catch (error) {
    logger.error('Failed to register email notification subscribers:', error);
    throw error;
  }
}

/**
 * Unregister email notification subscriber
 */
export async function unregisterTicketEmailSubscriber(): Promise<void> {
  try {
    const ticketEventTypes = [
      'TICKET_CREATED',
      'TICKET_STATUS_CHANGED',
      'TICKET_UPDATED',
      'TICKET_CLOSED',
      'TICKET_ASSIGNED',
      'TICKET_COMMENT_ADDED'
    ] as const;

    const channel = getEmailEventChannel();

    for (const eventType of ticketEventTypes) {
      // @ts-ignore - EventType union
      await getEventBus().unsubscribe(eventType, handleTicketEvent, { channel });
    }

    logger.info(`[TicketEmailSubscriber] Successfully unregistered from ticket events on channel "${channel}"`);
  } catch (error) {
    logger.error('Failed to unregister email notification subscribers:', error);
    throw error;
  }
}

/**
 * Initialize the notification accumulator for batching ticket update notifications
 * Call this during app startup to enable notification batching
 */
export async function initializeNotificationAccumulator(config?: {
  accumulationWindowMs?: number;
  flushIntervalMs?: number;
}): Promise<void> {
  try {
    const accumulator = NotificationAccumulator.getInstance(config);
    await accumulator.initialize(handleAccumulatedTicketUpdates);
    logger.info('[TicketEmailSubscriber] Notification accumulator initialized');
  } catch (error) {
    logger.error('[TicketEmailSubscriber] Failed to initialize notification accumulator:', error);
    // Don't throw - the system will fall back to immediate sending
  }
}

/**
 * Shutdown the notification accumulator, flushing any pending notifications
 * Call this during app shutdown
 */
export async function shutdownNotificationAccumulator(): Promise<void> {
  try {
    const accumulator = NotificationAccumulator.getInstance();
    if (accumulator.isReady()) {
      await accumulator.shutdown();
      logger.info('[TicketEmailSubscriber] Notification accumulator shut down');
    }
  } catch (error) {
    logger.error('[TicketEmailSubscriber] Error shutting down notification accumulator:', error);
  }
}
