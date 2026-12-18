'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, localDateForInstant, resolveEffectiveTimeZone, withTransaction } from '@alga-psa/db';
import { getAuthorizedDocumentById } from '@alga-psa/shared/lib/documentAccess';
import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import type { IUser } from '@alga-psa/types';
import { isDocumentFieldRedacted } from '@alga-psa/shared/lib/documentAuthorization';
import { toCalendarDateString } from '@alga-psa/core';
import { deriveClientContractStatus, getTenantLocalToday } from '@alga-psa/shared/billingClients';
import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { commercialTimeEntrySql } from '@alga-psa/types';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTicketReadScope, type TicketReadScope } from '@alga-psa/authorization/ticketScopeAuthorization';
import { resolveDocumentReadScope, type DocumentReadScope } from '@alga-psa/shared/lib/documentAuthorization';
import { toClientSinceDate } from '../lib/clientSince';
import { getContactAvatarUrlsBatchAsync } from '../lib/documentsHelpers';
import { getContactCountsByLocation } from '../models/contactLocation';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type {
  ClientAttentionFlag,
  ClientAttentionSeverity,
  ClientPulse,
  ClientPulseDocuments,
  ClientPulseInstallBase,
  ClientPulseMoney,
  ClientPulseNotes,
  ClientPulsePeople,
  ClientPulseRecord,
  ClientPulseService,
  ClientPulseTicketSla,
  ClientPulseWarranty,
  ClientPulseWip,
} from '../lib/commandCenterTypes';
import { listClientBillingProfiles } from '@alga-psa/shared/billingClients/billingProfiles';
import {
  clientArByCurrency,
  whereInvoiceIsReceivable,
  whereInvoiceIsUnpaid,
  whereSettledPayment,
} from '@alga-psa/shared/billingClients/billingProfileAr';
import {
  ticketProjectAttributionJoin,
  ticketProjectIdExpression,
} from '@alga-psa/shared/billingClients/ticketProjectAttribution';

type ClientPulseLocations = ClientPulse['locations'];
type ClientPulseActionError = ActionMessageError | ActionPermissionError;

function clientPulseActionErrorFrom(error: unknown): ClientPulseActionError | null {
  if (!(error instanceof Error)) {
    return null;
  }
  if (error.message.includes('Permission denied')) {
    return permissionError(error.message);
  }
  if (error.message === 'Client not found') {
    return actionError('Client not found', 'msp/clients:errors.client.notFound');
  }
  return null;
}

const DAY_MS = 86_400_000;
const DRAFT_INVOICE_PREVIEW_LIMIT = 5;
const NOTE_PREVIEW_LINE_LIMIT = 2;
const DELIVERED_STOCK_UNIT_STATUS = 'delivered';
const TERMINAL_RMA_STATUSES = ['closed'];
const TERMINAL_SALES_ORDER_STATUSES = ['fulfilled', 'invoiced', 'closed', 'cancelled'];

function toIsoString(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function daysSince(value: unknown, nowMs: number): number | null {
  const iso = toIsoString(value);
  if (!iso) return null;
  return Math.floor((nowMs - new Date(iso).getTime()) / DAY_MS);
}

function startOfUtcDayMs(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function daysPastDue(value: unknown, nowMs: number): number {
  const iso = toIsoString(value);
  if (!iso) return 0;
  const due = startOfUtcDayMs(new Date(iso));
  const today = startOfUtcDayMs(new Date(nowMs));
  return Math.floor((today - due) / DAY_MS);
}

function toNumber(value: unknown): number {
  return Number(value ?? 0);
}

function timestampMs(value: unknown): number | null {
  const iso = toIsoString(value);
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function formatUserName(row: { first_name?: string | null; last_name?: string | null; username?: string | null; email?: string | null }): string | null {
  const fullName = [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
  return fullName || row.username || row.email || null;
}

function calculateTicketSla(
  ticket: {
    sla_policy_id?: string | null;
    sla_started_at?: unknown;
    sla_paused_at?: unknown;
    sla_response_at?: unknown;
    sla_response_due_at?: unknown;
    sla_resolution_at?: unknown;
    sla_resolution_due_at?: unknown;
    entered_at?: unknown;
  },
  nowMs: number,
): ClientPulseTicketSla | null {
  if (!ticket.sla_policy_id) return null;

  const isPaused = ticket.sla_paused_at !== null && ticket.sla_paused_at !== undefined;
  const pendingResponse = !ticket.sla_response_at && ticket.sla_response_due_at;
  const pendingResolution = !ticket.sla_resolution_at && ticket.sla_resolution_due_at;
  const dueAt = pendingResponse ? ticket.sla_response_due_at : pendingResolution ? ticket.sla_resolution_due_at : null;
  if (!dueAt) return null;

  const dueMs = timestampMs(dueAt);
  if (dueMs == null) return null;

  const remainingMs = dueMs - nowMs;
  const remainingMinutes = Math.round(remainingMs / 60000);

  if (isPaused) {
    return { status: 'paused', remainingMinutes };
  }

  if (remainingMinutes < 0) {
    return {
      status: pendingResponse ? 'response_breached' : 'resolution_breached',
      remainingMinutes,
    };
  }

  const startMs = timestampMs(ticket.sla_started_at) ?? timestampMs(ticket.entered_at);
  const totalMs = startMs == null ? 0 : dueMs - startMs;
  const elapsedPercent = totalMs > 0 ? ((totalMs - remainingMs) / totalMs) * 100 : 0;
  if (elapsedPercent >= 80) {
    return { status: 'at_risk', remainingMinutes };
  }

  return { status: 'on_track', remainingMinutes };
}

function minTimestampValue(values: unknown[]): unknown | null {
  let oldest: unknown | null = null;
  let oldestMs: number | null = null;
  for (const value of values) {
    const ms = timestampMs(value);
    if (ms == null) continue;
    if (oldestMs == null || ms < oldestMs) {
      oldest = value;
      oldestMs = ms;
    }
  }
  return oldest;
}

function combineWarrantyRows(rows: Array<{ tracked_count?: unknown; expired_count?: unknown; expiring_soon_count?: unknown } | null>): ClientPulseWarranty | null {
  const warranty = rows.reduce<ClientPulseWarranty>(
    (acc, row) => ({
      trackedCount: acc.trackedCount + toNumber(row?.tracked_count),
      expiredCount: acc.expiredCount + toNumber(row?.expired_count),
      expiringSoonCount: acc.expiringSoonCount + toNumber(row?.expiring_soon_count),
    }),
    { trackedCount: 0, expiredCount: 0, expiringSoonCount: 0 },
  );

  return warranty.trackedCount > 0 ? warranty : null;
}

function parseClientProperties(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function defaultContactIdFrom(properties: Record<string, unknown>): string | null {
  const value = properties.primary_contact_id;
  return typeof value === 'string' && value ? value : null;
}

function defaultContactGroupIdFrom(properties: Record<string, unknown>): string | null {
  const value = properties.primary_contact_group_id;
  return typeof value === 'string' && value ? value : null;
}

function sortAttention(flags: ClientAttentionFlag[]): ClientAttentionFlag[] {
  const severityRank: Record<ClientAttentionSeverity, number> = {
    amber: 0,
    blue: 1,
    gray: 2,
  };

  return flags
    .map((flag, index) => ({ flag, index }))
    .sort((left, right) => {
      const severityDelta = severityRank[left.flag.severity] - severityRank[right.flag.severity];
      if (severityDelta !== 0) return severityDelta;

      const leftScore = left.flag.amountCents ?? left.flag.daysAgo ?? 0;
      const rightScore = right.flag.amountCents ?? right.flag.daysAgo ?? 0;
      if (leftScore !== rightScore) return rightScore - leftScore;

      return left.index - right.index;
    })
    .map(({ flag }) => flag);
}

async function fetchPeople(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  defaultContactId: string | null,
): Promise<ClientPulsePeople> {
  const [countRow, rows] = await Promise.all([
    trx('contacts')
      .where({ tenant, client_id: clientId, is_inactive: false })
      .count<{ count: string }>('contact_name_id as count')
      .first(),
    trx('contacts')
      .where({ tenant, client_id: clientId, is_inactive: false })
      .select('contact_name_id', 'full_name', 'role', 'email')
      .orderByRaw('CASE WHEN contact_name_id = ? THEN 0 ELSE 1 END', [defaultContactId ?? '00000000-0000-0000-0000-000000000000'])
      .orderByRaw('LOWER(full_name) ASC NULLS LAST')
      .limit(3),
  ]);

  // Phones live in contact_phone_numbers; pick each contact's default
  // (falling back to the first by display order).
  const contactIds = rows.map((row: any) => row.contact_name_id);
  const [phoneRows, avatarUrls] = await Promise.all([
    contactIds.length
      ? trx('contact_phone_numbers')
        .where({ tenant })
        .whereIn('contact_name_id', contactIds)
        .select('contact_name_id', 'phone_number', 'extension', 'is_default', 'display_order')
        .orderBy([
          { column: 'is_default', order: 'desc' },
          { column: 'display_order', order: 'asc' },
        ])
      : Promise.resolve([]),
    contactIds.length
      ? getContactAvatarUrlsBatchAsync(contactIds, tenant)
      : Promise.resolve(new Map<string, string | null>()),
  ]);
  const phoneByContact = new Map<string, { number: string; extension: string | null }>();
  for (const phoneRow of phoneRows as any[]) {
    if (!phoneByContact.has(phoneRow.contact_name_id)) {
      phoneByContact.set(phoneRow.contact_name_id, { number: phoneRow.phone_number, extension: phoneRow.extension ?? null });
    }
  }

  return {
    totalCount: toNumber(countRow?.count),
    top: rows.map((row: any) => ({
      contact_name_id: row.contact_name_id,
      full_name: row.full_name ?? '',
      role: row.role ?? null,
      email: row.email ?? null,
      phone: phoneByContact.get(row.contact_name_id)?.number ?? null,
      phone_extension: phoneByContact.get(row.contact_name_id)?.extension ?? null,
      is_default: Boolean(defaultContactId && row.contact_name_id === defaultContactId),
      avatarUrl: avatarUrls.get(row.contact_name_id) ?? null,
    })),
  };
}

async function fetchLocations(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  canReadAssets: boolean,
): Promise<ClientPulseLocations> {
  const rows = await trx('client_locations')
    .where({ tenant, client_id: clientId, is_active: true })
    .select(
      'location_id',
      'location_name',
      'address_line1',
      'city',
      'phone',
      'phone_extension',
      'country_code',
      'email',
      'is_default',
      'is_billing_address',
      'is_shipping_address',
    )
    .orderBy('is_default', 'desc')
    .orderBy('location_name', 'asc');

  // One batched, tenant-scoped count for the page so the tile states who works where without the
  // reader having to open Manage Locations.
  const contactCounts = await getContactCountsByLocation(trx, tenant, rows.map((row: any) => row.location_id));

  // Site audits are scoped to a location, so "when was this site last walked"
  // belongs on the location row. One grouped query, and only for a reader who
  // may see assets at all.
  const lastAuditByLocation = new Map<string, string | null>();
  if (canReadAssets && rows.length > 0) {
    const auditRows = await trx('asset_audits')
      .where({ tenant, client_id: clientId, status: 'completed' })
      .whereIn('location_id', rows.map((row: any) => row.location_id))
      .groupBy('location_id')
      .select('location_id', trx.raw('MAX(completed_at) as last_audit_at'));
    for (const row of auditRows as any[]) {
      lastAuditByLocation.set(row.location_id, toIsoString(row.last_audit_at));
    }
  }

  return rows.map((row: any) => ({
    location_id: row.location_id,
    location_name: row.location_name ?? null,
    address_line1: row.address_line1 ?? null,
    city: row.city ?? null,
    phone: row.phone ?? null,
    phone_extension: row.phone_extension ?? null,
    country_code: row.country_code ?? null,
    email: row.email ?? null,
    is_default: Boolean(row.is_default),
    is_billing: Boolean(row.is_billing_address),
    is_shipping: Boolean(row.is_shipping_address),
    contact_count: contactCounts.get(row.location_id) ?? 0,
    ...(canReadAssets ? { last_audit_at: lastAuditByLocation.get(row.location_id) ?? null } : {}),
  }));
}

/** Plain text of one BlockNote block: inline nodes carry .text; links nest one level. */
function blockNoteBlockText(block: unknown): string {
  const content = (block as { content?: unknown })?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map((node: any) => {
      if (typeof node?.text === 'string') return node.text;
      if (Array.isArray(node?.content)) {
        return node.content.map((child: any) => (typeof child?.text === 'string' ? child.text : '')).join('');
      }
      return '';
    })
    .join('')
    .trim();
}

async function fetchNotes(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  notesDocumentId: string | null,
  legacyNotes: string | null,
): Promise<ClientPulseNotes> {
  const empty: ClientPulseNotes = { hasNotes: false, previewLines: [], lastEditedAt: null };
  const legacyPreview = (): ClientPulseNotes => {
    const previewLines = (legacyNotes ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, NOTE_PREVIEW_LINE_LIMIT);
    return previewLines.length
      ? { hasNotes: true, previewLines, lastEditedAt: null }
      : empty;
  };
  if (!notesDocumentId) return legacyPreview();

  if (!await hasPermission(user, 'document', 'read', trx)) return empty;
  const document = await getAuthorizedDocumentById(trx, tenant, user, notesDocumentId, () => resolveMeetingDocumentBrowserActor(user, tenant));
  // A denied or redacted document must not reveal its preview or a legacy copy.
  if (!document || isDocumentFieldRedacted(document, 'content')) return empty;

  const contentRow = await trx('document_block_content')
    .where({ tenant, document_id: notesDocumentId })
    .select('block_data', 'updated_at')
    .first();
  if (!contentRow) return legacyPreview();

  let blocks: unknown = contentRow.block_data;
  if (typeof blocks === 'string') {
    try {
      blocks = JSON.parse(blocks);
    } catch {
      return legacyPreview();
    }
  }
  if (!Array.isArray(blocks)) return legacyPreview();

  const previewLines: string[] = [];
  let hasNotes = false;
  for (const block of blocks) {
    const text = blockNoteBlockText(block);
    if (!text) continue;
    hasNotes = true;
    if (previewLines.length < NOTE_PREVIEW_LINE_LIMIT) previewLines.push(text);
    else break;
  }

  // A saved-but-blank doc reads as "no notes" — an empty preview with a
  // timestamp would imply content that isn't there (D6).
  if (!hasNotes) return legacyPreview();

  return {
    hasNotes,
    previewLines,
    lastEditedAt: toIsoString(contentRow.updated_at),
  };
}

async function fetchRecord(
  trx: Knex.Transaction,
  tenant: string,
  clientRow: any,
  defaultContactId: string | null,
  defaultContactGroupId: string | null,
): Promise<ClientPulseRecord> {
  const [defaultContact, defaultContactGroup, inboundDomains, taxRegion] = await Promise.all([
    defaultContactId
      ? trx('contacts')
        .where({ tenant, contact_name_id: defaultContactId, client_id: clientRow.client_id })
        .select('contact_name_id', 'full_name')
        .first()
      : Promise.resolve(null),
    defaultContactGroupId && !defaultContactId
      ? trx('contact_groups')
        .where({ tenant, group_id: defaultContactGroupId, client_id: clientRow.client_id })
        .select('group_id', 'name')
        .first()
      : Promise.resolve(null),
    trx('client_inbound_email_domains')
      .where({ tenant, client_id: clientRow.client_id })
      .orderBy('domain', 'asc')
      .pluck('domain'),
    trx('client_tax_rates as ctr')
      .join('tax_rates as tr', function joinTaxRates() {
        this.on('ctr.tax_rate_id', '=', 'tr.tax_rate_id').andOn('ctr.tenant', '=', 'tr.tenant');
      })
      .join('tax_regions as treg', function joinTaxRegions() {
        this.on('tr.region_code', '=', 'treg.region_code').andOn('tr.tenant', '=', 'treg.tenant');
      })
      .where({
        'ctr.tenant': tenant,
        'ctr.client_id': clientRow.client_id,
        'ctr.is_default': true,
      })
      .whereNull('ctr.location_id')
      .select('treg.region_name')
      .first(),
  ]);

  return {
    clientName: clientRow.client_name ?? null,
    url: clientRow.url ?? null,
    accountManagerName: formatUserName(clientRow),
    defaultContactName: defaultContact?.full_name ?? null,
    defaultContactGroupName: defaultContactGroup?.name ?? null,
    // Only when the contact resolved — the query is what proves it still
    // belongs to this client, and a stale id would open the wrong drawer.
    defaultContactId: defaultContact?.contact_name_id ?? null,
    defaultContactGroupId: defaultContactGroup?.group_id ?? null,
    inboundDomains: inboundDomains.map((domain) => String(domain)),
    taxRegion: taxRegion?.region_name ?? null,
    // Calendar date, not a timestamp: the card reads the year off it, and a
    // UTC re-parse would lose a January 1 for anyone east of Greenwich.
    clientSince: toClientSinceDate(clientRow.client_since ?? clientRow.created_at) ?? null,
    isInactive: Boolean(clientRow.is_inactive),
  };
}

async function fetchService(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  nowMs: number,
  readable: TicketReadScope,
): Promise<{ service: ClientPulseService; flags: ClientAttentionFlag[] }> {
  // Every ticket figure on this card (open, overdue, unassigned, waiting, SLA flags) is computed over the
  // tickets the viewer may read: the same narrowing as the ticket list, applied to these queries.
  const openQuery = trx('tickets as t')
    .leftJoin('priorities as p', function joinPriorities() {
      this.on('t.priority_id', '=', 'p.priority_id').andOn('t.tenant', '=', 'p.tenant');
    })
    .leftJoin('users as assigned_user', function joinAssignedUser() {
      this.on('t.assigned_to', '=', 'assigned_user.user_id').andOn('t.tenant', '=', 'assigned_user.tenant');
    })
    // Open-ness comes from the ticket's STATUS, not the denormalized
    // tickets.is_closed column. That column is stale on ~24% of production
    // tickets (545/2261 as of 2026-08, every one saying "open" while its status
    // says closed), which had this panel reporting roughly double the open count
    // the tickets board shows for the same client. Same predicate as
    // getBoardListStats, so the two screens cannot disagree.
    .leftJoin('statuses as s', function joinStatuses() {
      this.on('t.status_id', '=', 's.status_id').andOn('t.tenant', '=', 's.tenant');
    })
    .where({ 't.tenant': tenant, 't.client_id': clientId })
    .whereRaw('s.is_closed IS NOT TRUE')
    .select(
      't.ticket_id',
      't.ticket_number',
      't.title',
      't.entered_at',
      't.due_date',
      't.assigned_to',
      't.sla_policy_id',
      't.sla_started_at',
      't.sla_paused_at',
      't.sla_response_at',
      't.sla_response_due_at',
      't.sla_resolution_at',
      't.sla_resolution_due_at',
      'p.priority_name',
      'p.color as priority_color',
      'p.order_number as priority_order',
      'assigned_user.first_name as assigned_first_name',
      'assigned_user.last_name as assigned_last_name',
      'assigned_user.username as assigned_username',
      'assigned_user.email as assigned_email',
    );
  const openRows = await readable.apply(openQuery, 't');

  const overdueRows = openRows.filter((row: any) => row.due_date && new Date(row.due_date).getTime() < nowMs);
  const oldestOpen = openRows.reduce<unknown | null>((oldest, row: any) => {
    if (!row.entered_at) return oldest;
    if (!oldest) return row.entered_at;
    return new Date(row.entered_at).getTime() < new Date(oldest as any).getTime() ? row.entered_at : oldest;
  }, null);
  const openRowsWithSla = openRows.map((row: any) => ({ row, sla: calculateTicketSla(row, nowMs) }));
  const slaByTicketId = new Map(openRowsWithSla.map(({ row, sla }) => [row.ticket_id, sla]));
  const unassignedRows = openRows.filter((row: any) => row.assigned_to == null);

  const topOpen = [...openRows]
    .sort((left: any, right: any) => {
      const leftPriority = left.priority_order == null ? Number.MIN_SAFE_INTEGER : Number(left.priority_order);
      const rightPriority = right.priority_order == null ? Number.MIN_SAFE_INTEGER : Number(right.priority_order);
      if (leftPriority !== rightPriority) return rightPriority - leftPriority;
      return new Date(left.entered_at ?? 0).getTime() - new Date(right.entered_at ?? 0).getTime();
    })
    .slice(0, 3)
    .map((row: any) => ({
      ticket_id: row.ticket_id,
      ticket_number: String(row.ticket_number ?? ''),
      title: row.title ?? '',
      priority_name: row.priority_name ?? null,
      priority_color: row.priority_color ?? null,
      entered_at: toIsoString(row.entered_at) ?? new Date(0).toISOString(),
      is_overdue: Boolean(row.due_date && new Date(row.due_date).getTime() < nowMs),
      assigned_to_name: formatUserName({
        first_name: row.assigned_first_name,
        last_name: row.assigned_last_name,
        username: row.assigned_username,
        email: row.assigned_email,
      }),
      sla: slaByTicketId.get(row.ticket_id) ?? null,
    }));

  const flags: ClientAttentionFlag[] = [];
  if (overdueRows.length > 0) {
    const mostOverdue = [...overdueRows].sort((left: any, right: any) =>
      new Date(left.due_date).getTime() - new Date(right.due_date).getTime()
    )[0];
    flags.push({
      kind: 'ticket_overdue',
      severity: 'blue',
      count: overdueRows.length,
      refType: 'ticket',
      refId: mostOverdue.ticket_id,
      refLabel: `#${mostOverdue.ticket_number}`,
      daysAgo: daysSince(mostOverdue.due_date, nowMs),
    });
  }

  const breachedSlaRows = openRowsWithSla.filter(({ sla }) =>
    sla?.status === 'response_breached' || sla?.status === 'resolution_breached'
  );
  if (breachedSlaRows.length > 0) {
    const longestBreached = [...breachedSlaRows].sort((left, right) =>
      toNumber(left.sla?.remainingMinutes) - toNumber(right.sla?.remainingMinutes)
    )[0];
    const breachedDueAt = longestBreached.sla?.status === 'response_breached'
      ? longestBreached.row.sla_response_due_at
      : longestBreached.row.sla_resolution_due_at;
    flags.push({
      kind: 'sla_breached',
      severity: 'amber',
      count: breachedSlaRows.length,
      refType: 'ticket',
      refId: longestBreached.row.ticket_id,
      refLabel: `#${longestBreached.row.ticket_number}`,
      daysAgo: Math.max(0, daysSince(breachedDueAt, nowMs) ?? 0),
    });
  }

  const atRiskSlaRows = openRowsWithSla.filter(({ sla }) => sla?.status === 'at_risk');
  if (atRiskSlaRows.length > 0) {
    const closestDue = [...atRiskSlaRows].sort((left, right) =>
      toNumber(left.sla?.remainingMinutes) - toNumber(right.sla?.remainingMinutes)
    )[0];
    flags.push({
      kind: 'sla_at_risk',
      severity: 'blue',
      count: atRiskSlaRows.length,
      refType: 'ticket',
      refId: closestDue.row.ticket_id,
      refLabel: `#${closestDue.row.ticket_number}`,
    });
  }

  if (unassignedRows.length > 0) {
    const oldestUnassigned = [...unassignedRows].sort((left: any, right: any) =>
      new Date(left.entered_at ?? 0).getTime() - new Date(right.entered_at ?? 0).getTime()
    )[0];
    flags.push({
      kind: 'ticket_unassigned',
      severity: 'blue',
      count: unassignedRows.length,
      refType: 'ticket',
      refId: oldestUnassigned.ticket_id,
      refLabel: `#${oldestUnassigned.ticket_number}`,
      daysAgo: daysSince(oldestUnassigned.entered_at, nowMs),
    });
  }

  const latestComments = trx('comments as c')
    .where('c.tenant', tenant)
    .select(
      'c.tenant',
      'c.ticket_id',
      'c.author_type',
      'c.created_at',
      trx.raw('ROW_NUMBER() OVER (PARTITION BY c.tenant, c.ticket_id ORDER BY c.created_at DESC, c.comment_id DESC) as rn'),
    )
    .as('lc');

  const waitingQuery = trx.from(latestComments)
    .join('tickets as t', function joinTickets() {
      this.on('lc.ticket_id', '=', 't.ticket_id').andOn('lc.tenant', '=', 't.tenant');
    })
    // Status-backed, matching fetchService above and getBoardListStats.
    .leftJoin('statuses as s', function joinWaitingStatuses() {
      this.on('t.status_id', '=', 's.status_id').andOn('t.tenant', '=', 's.tenant');
    })
    .where({ 't.tenant': tenant, 't.client_id': clientId })
    .whereRaw('s.is_closed IS NOT TRUE')
    .andWhere('lc.rn', 1)
    .andWhere('lc.author_type', 'client')
    .select('t.ticket_id', 't.ticket_number', 'lc.created_at')
    .orderBy('lc.created_at', 'asc');
  const waitingRows = await readable.apply(waitingQuery, 't');

  if (waitingRows.length > 0) {
    const longestWaiting = waitingRows[0] as any;
    flags.push({
      kind: 'client_waiting',
      severity: 'blue',
      count: waitingRows.length,
      refType: 'ticket',
      refId: longestWaiting.ticket_id,
      refLabel: `#${longestWaiting.ticket_number}`,
      daysAgo: daysSince(longestWaiting.created_at, nowMs),
    });
  }

  return {
    service: {
      openCount: openRows.length,
      oldestOpenDays: daysSince(oldestOpen, nowMs),
      overdueCount: overdueRows.length,
      unassignedCount: unassignedRows.length,
      topOpen,
    },
    flags,
  };
}

async function fetchMoney(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  nowMs: number,
  userId: string,
  defaultCurrency: string,
): Promise<{ money: ClientPulseMoney; flags: ClientAttentionFlag[] }> {
  // The aggregate carries `tenant` so the join below can match on the
  // distribution key: without it Citus cannot push the join down to a single
  // shard and opens a connection to another node mid-transaction, which is how
  // this query started failing in production once that node hit its ceiling.
  const zone = await resolveEffectiveTimeZone(trx, tenant, userId);
  const today = localDateForInstant(new Date(nowMs), zone).toString();
  const netPayments = trx('invoice_payments')
    .modify(whereSettledPayment, today, zone)
    .where({ tenant })
    .groupBy('tenant', 'invoice_id')
    .select('tenant', 'invoice_id')
    .sum({ paid_amount: 'amount' })
    .as('ip');

  const [invoiceRows, draftRows, draftTotals, contractAssignments, tenantToday, timeWipRow, ticketMaterials, projectMaterials] = await Promise.all([
    trx('invoices as i')
      .leftJoin(netPayments, function joinNetPayments() {
        this.on('ip.invoice_id', '=', 'i.invoice_id').andOn('ip.tenant', '=', 'i.tenant');
      })
      .where({ 'i.tenant': tenant, 'i.client_id': clientId })
      .andWhere(function finalizedPredicate() {
        this.whereNotNull('i.finalized_at').orWhere('i.status', '!=', 'draft');
      })
      // A voided invoice keeps finalized_at and its gross total and loses its
      // applied credit, and 'cancelled' passes the draft test above — so
      // without this the card dunned for money the business had written off,
      // and disagreed with the AR aging report about the same client.
      .modify((builder) => whereInvoiceIsReceivable(builder, 'i'))
      .modify((builder) => whereInvoiceIsUnpaid(builder, 'i'))
      .andWhere(function nonPrepaymentPredicate() {
        this.whereNull('i.is_prepayment').orWhere('i.is_prepayment', false);
      })
      .select(
        'i.invoice_id',
        'i.invoice_number',
        trx.raw("to_char(i.due_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') as due_date"),
        'i.total_amount',
        'i.credit_applied',
        'i.currency_code',
        'i.billing_profile_id',
        'ip.paid_amount',
      ),
    trx('invoices')
      .where({ tenant, client_id: clientId, status: 'draft' })
      .whereNull('finalized_at')
      .select('invoice_id', 'invoice_number', 'total_amount', 'created_at', 'currency_code')
      .orderBy('created_at', 'desc')
      .limit(DRAFT_INVOICE_PREVIEW_LIMIT),
    // Full aggregate — the preview above is capped, but the flag and the
    // "+N more" line must report the true count and total.
    trx('invoices')
      .where({ tenant, client_id: clientId, status: 'draft' })
      .whereNull('finalized_at')
      .select('currency_code')
      .count('invoice_id as count')
      .sum('total_amount as total')
      .groupBy('currency_code')
      .orderBy('currency_code'),
    trx('client_contracts as cc')
      .join('contracts as c', function joinContracts() {
        this.on('cc.contract_id', '=', 'c.contract_id').andOn('cc.tenant', '=', 'c.tenant');
      })
      .where({ 'cc.tenant': tenant, 'cc.client_id': clientId, 'cc.is_active': true, 'c.owner_client_id': clientId })
      .select('cc.contract_id', 'cc.is_active', 'cc.start_date', 'cc.end_date', 'c.status as contract_status'),
    getTenantLocalToday(trx, tenant),
    trx('time_entries as te')
      .leftJoin('tickets as wt', function joinWipTickets() {
        this.on('te.work_item_id', '=', 'wt.ticket_id').andOn('te.tenant', '=', 'wt.tenant');
      })
      .leftJoin('project_tasks as pt', function joinWipProjectTasks() {
        this.on('te.work_item_id', '=', 'pt.task_id').andOn('te.tenant', '=', 'pt.tenant');
      })
      .leftJoin('project_phases as pp', function joinWipProjectPhases() {
        this.on('pt.phase_id', '=', 'pp.phase_id').andOn('pt.tenant', '=', 'pp.tenant');
      })
      // Shared ticket→project resolver, so WIP time reaches the same project
      // every other consumer bills it under. Client attribution is unchanged:
      // ticket time still matches through the ticket's client below — which
      // makes this rollup's numbers identical either way. It is here so the one
      // resolver is the only path from a ticket to a project: the next clause
      // added to this query cannot quietly reintroduce the task-only join.
      .joinRaw(ticketProjectAttributionJoin('te'))
      .leftJoin('projects as pr', function joinWipProjects() {
        this.on(trx.raw(ticketProjectIdExpression('pp')) as unknown as string, '=', 'pr.project_id')
          .andOn('te.tenant', '=', 'pr.tenant');
      })
      .where({ 'te.tenant': tenant, 'te.invoiced': false })
      .where('te.billable_duration', '>', 0)
      // Operational (seat technician) time is never unbilled work (S28 / F068).
      .whereRaw(commercialTimeEntrySql('te'))
      .andWhere(function matchWipClient() {
        this.where(function matchTicketTime() {
          this.where('te.work_item_type', 'ticket').where('wt.client_id', clientId);
        }).orWhere(function matchProjectTaskTime() {
          this.where('te.work_item_type', 'project_task').where('pr.client_id', clientId);
        });
      })
      .select(
        trx.raw('COALESCE(SUM(te.billable_duration), 0) as total_minutes'),
        trx.raw('COUNT(te.entry_id)::int as entry_count'),
        trx.raw('MIN(te.work_date) as oldest_work_date'),
      )
      .first(),
    trx('ticket_materials')
      .where({ tenant, client_id: clientId, is_billed: false })
      .select(
        'currency_code',
        trx.raw('COALESCE(SUM(ROUND(quantity::numeric * rate::numeric)), 0) as total_cents'),
        trx.raw('COUNT(ticket_material_id)::int as material_count'),
        trx.raw('MIN(created_at) as oldest_created_at'),
      )
      .groupBy('currency_code'),
    trx('project_materials')
      .where({ tenant, client_id: clientId, is_billed: false })
      .select(
        'currency_code',
        trx.raw('COALESCE(SUM(ROUND(quantity::numeric * rate::numeric)), 0) as total_cents'),
        trx.raw('COUNT(project_material_id)::int as material_count'),
        trx.raw('MIN(created_at) as oldest_created_at'),
      )
      .groupBy('currency_code'),
  ]);

  const activeContractIds = new Set<string>();
  for (const assignment of contractAssignments as Array<{
    contract_id: string;
    is_active: boolean;
    start_date: string | Date | null;
    end_date: string | Date | null;
    contract_status: string;
  }>) {
    const status = deriveClientContractStatus({
      isActive: assignment.is_active,
      startDate: toCalendarDateString(assignment.start_date),
      endDate: toCalendarDateString(assignment.end_date),
      contractStatus: assignment.contract_status,
      now: tenantToday,
    });
    if (status === 'active') activeContractIds.add(assignment.contract_id);
  }

  // Aging is bucketed per billing profile and rolled up (F113, F115). The
  // client totals below are the sum of the rows, computed from the same
  // invoices — so a segmented client comparing the two can never find a gap.
  const profiles = await listClientBillingProfiles(trx, tenant, clientId, { includeInactive: true });
  const byCurrency = clientArByCurrency(
    profiles, invoiceRows, Date.parse(today), defaultCurrency,
  ).map(({ currencyCode, aging, outstandingTotalCents, unpaidInvoiceCount, rows, isSegmented }) => ({
    currencyCode, aging, outstandingTotalCents, unpaidInvoiceCount,
    ...(isSegmented ? { agingByProfile: rows } : {}),
  }));

  const draftInvoices = (draftRows as any[]).map((row) => ({
    invoice_id: row.invoice_id,
    invoice_number: row.invoice_number ?? null,
    currencyCode: row.currency_code,
    totalCents: toNumber(row.total_amount),
    created_at: toIsoString(row.created_at) ?? new Date(0).toISOString(),
  }));

  const draftInvoiceCount = draftTotals.reduce((sum, row) => sum + toNumber(row.count), 0);
  const draftAmounts = draftTotals.map(row => ({
    currencyCode: row.currency_code, amountCents: toNumber(row.total),
  }));
  const totalWipMinutes = toNumber((timeWipRow as any)?.total_minutes);
  const unbilledEntryCount = toNumber((timeWipRow as any)?.entry_count);
  const materials = [...ticketMaterials, ...projectMaterials];
  const materialTotals = new Map<string, number>();
  let unbilledMaterialCount = 0;
  for (const row of materials) {
    const code = row.currency_code;
    materialTotals.set(code, (materialTotals.get(code) ?? 0) + toNumber(row.total_cents));
    unbilledMaterialCount += toNumber(row.material_count);
  }
  const materialsByCurrency = [...materialTotals].sort(([a], [b]) => a.localeCompare(b))
    .map(([currencyCode, amountCents]) => ({ currencyCode, amountCents }));
  const unbilledMaterialsCents = materialsByCurrency.length > 1 ? null : materialsByCurrency[0]?.amountCents ?? 0;
  const oldestUnbilledAt = minTimestampValue([
    (timeWipRow as any)?.oldest_work_date,
    ...materials.map(row => row.oldest_created_at),
  ]);
  const wip: ClientPulseWip = {
    unbilledHours: Math.round((totalWipMinutes / 60) * 10) / 10,
    unbilledEntryCount,
    unbilledMaterialsCents,
    materialsByCurrency,
    unbilledMaterialCount,
    oldestUnbilledDays: daysSince(oldestUnbilledAt, nowMs),
  };

  const flags: ClientAttentionFlag[] = [];
  if (draftInvoiceCount > 0 && draftInvoices.length > 0) {
    const newest = draftInvoices[0];
    flags.push({
      kind: 'draft_invoices',
      severity: 'amber',
      count: draftInvoiceCount,
      amountsByCurrency: draftAmounts,
      ...(draftAmounts.length === 1 ? { amountCents: draftAmounts[0].amountCents } : {}),
      refType: 'invoice',
      refId: newest.invoice_id,
      refLabel: newest.invoice_number,
    });
  }

  if (wip.oldestUnbilledDays != null && wip.oldestUnbilledDays > 14) {
    flags.push({
      kind: 'wip_aging',
      severity: 'amber',
      count: unbilledEntryCount + unbilledMaterialCount,
      amountsByCurrency: materialsByCurrency,
      ...(unbilledMaterialsCents ? { amountCents: unbilledMaterialsCents } : {}),
      daysAgo: wip.oldestUnbilledDays,
    });
  }

  return {
    money: {
      ...byCurrency[0],
      byCurrency,
      draftInvoices,
      draftInvoiceCount,
      activeContractCount: activeContractIds.size,
      wip,
    },
    flags,
  };
}

async function fetchInstallBase(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  canReadAssets: boolean,
  nowMs: number,
): Promise<{ installBase: ClientPulseInstallBase; flags: ClientAttentionFlag[] }> {
  const now = new Date(nowMs);
  const warrantySoon = new Date(nowMs + 90 * DAY_MS);
  const [soldCountRow, recentRows, rmaRows, assetCountRow, partialSoRows, unitWarrantyRow, assetWarrantyRow, lastAuditRow] = await Promise.all([
    trx('stock_units')
      .where({ tenant, client_id: clientId, status: DELIVERED_STOCK_UNIT_STATUS })
      .count<{ count: string }>('unit_id as count')
      .first(),
    trx('stock_units as u')
      .join('service_catalog as sc', function joinServiceCatalog() {
        this.on('sc.service_id', '=', 'u.service_id').andOn('sc.tenant', '=', 'u.tenant');
      })
      .where({ 'u.tenant': tenant, 'u.client_id': clientId, 'u.status': DELIVERED_STOCK_UNIT_STATUS })
      .select(
        'u.unit_id',
        'sc.service_name as product_name',
        'u.serial_number',
        'u.status',
        'u.delivered_at',
        'u.asset_id',
      )
      .orderByRaw('u.delivered_at DESC NULLS LAST')
      .limit(3),
    trx('rma_cases')
      .where({ tenant, client_id: clientId })
      .whereNotIn('status', TERMINAL_RMA_STATUSES)
      .select('rma_id', 'rma_reference', 'status', 'opened_at')
      .orderBy('opened_at', 'asc'),
    canReadAssets
      ? trx('assets')
        .where({ tenant, client_id: clientId })
        .count<{ count: string }>('asset_id as count')
        .first()
      : Promise.resolve(null),
    trx('sales_orders as so')
      .join('sales_order_lines as sol', function joinLines() {
        this.on('sol.so_id', '=', 'so.so_id').andOn('sol.tenant', '=', 'so.tenant');
      })
      .where({ 'so.tenant': tenant, 'so.client_id': clientId })
      .whereNotIn('so.status', TERMINAL_SALES_ORDER_STATUSES)
      .groupBy('so.so_id', 'so.so_number', 'so.created_at')
      .select(
        'so.so_id',
        'so.so_number',
        'so.created_at',
        trx.raw('COUNT(sol.so_line_id)::int as lines_total'),
        trx.raw('COUNT(*) FILTER (WHERE sol.quantity_fulfilled >= sol.quantity_ordered)::int as lines_fulfilled'),
      )
      .havingRaw('COUNT(*) FILTER (WHERE sol.quantity_fulfilled >= sol.quantity_ordered) > 0')
      .havingRaw('COUNT(*) FILTER (WHERE sol.quantity_fulfilled >= sol.quantity_ordered) < COUNT(sol.so_line_id)')
      .orderBy('so.created_at', 'desc')
      .limit(3),
    trx('stock_units')
      .where({ tenant, client_id: clientId, status: DELIVERED_STOCK_UNIT_STATUS })
      .whereNotNull('warranty_expires_at')
      .select(
        trx.raw('COUNT(unit_id)::int as tracked_count'),
        trx.raw('COUNT(*) FILTER (WHERE warranty_expires_at < ?)::int as expired_count', [now]),
        trx.raw('COUNT(*) FILTER (WHERE warranty_expires_at >= ? AND warranty_expires_at < ?)::int as expiring_soon_count', [now, warrantySoon]),
      )
      .first(),
    canReadAssets
      ? trx('assets')
        .where({ tenant, client_id: clientId })
        .whereNotNull('warranty_end_date')
        .select(
          trx.raw('COUNT(asset_id)::int as tracked_count'),
          trx.raw('COUNT(*) FILTER (WHERE warranty_end_date < ?)::int as expired_count', [now]),
          trx.raw('COUNT(*) FILTER (WHERE warranty_end_date >= ? AND warranty_end_date < ?)::int as expiring_soon_count', [now, warrantySoon]),
        )
        .first()
      : Promise.resolve(null),
    // The client's most recent closed walk, for the tile's "Last audit" stat.
    // idx_asset_audits_tenant_client_started narrows the (tenant, client_id)
    // rows; the completed_at ordering is sorted on top of that handful.
    canReadAssets
      ? trx('asset_audits')
        .where({ tenant, client_id: clientId, status: 'completed' })
        .select('audit_id', 'completed_at', 'missing_count')
        .orderByRaw('completed_at DESC NULLS LAST')
        .first()
      : Promise.resolve(null),
  ]);

  const flags: ClientAttentionFlag[] = [];
  for (const row of partialSoRows as any[]) {
    flags.push({
      kind: 'so_partial',
      severity: 'gray',
      count: 1,
      refType: 'sales_order',
      refId: row.so_id,
      refLabel: row.so_number,
      linesFulfilled: toNumber(row.lines_fulfilled),
      linesTotal: toNumber(row.lines_total),
    });
  }

  if ((rmaRows as any[]).length > 0) {
    const oldest = (rmaRows as any[])[0];
    flags.push({
      kind: 'rma_open',
      severity: 'gray',
      count: (rmaRows as any[]).length,
      refType: 'rma',
      refId: oldest.rma_id,
      refLabel: oldest.rma_reference ?? null,
      daysAgo: daysSince(oldest.opened_at, nowMs),
    });
  }

  return {
    installBase: {
      managedAssetCount: canReadAssets ? toNumber((assetCountRow as any)?.count) : null,
      soldUnitCount: toNumber(soldCountRow?.count),
      openRmaCount: (rmaRows as any[]).length,
      recentUnits: (recentRows as any[]).map((row) => ({
        unit_id: row.unit_id,
        product_name: row.product_name ?? '',
        serial_number: row.serial_number ?? null,
        status: row.status,
        delivered_at: toIsoString(row.delivered_at),
        asset_id: row.asset_id ?? null,
      })),
      warranty: combineWarrantyRows([unitWarrantyRow as any, assetWarrantyRow as any]),
      // Absent for a reader without asset:read; null when the client has never
      // had a completed audit — "Never audited" is a fact, an empty stat is not.
      ...(canReadAssets
        ? {
          lastAudit: lastAuditRow
            ? {
              audit_id: (lastAuditRow as any).audit_id,
              completed_at: toIsoString((lastAuditRow as any).completed_at),
              missing_count: toNumber((lastAuditRow as any).missing_count),
            }
            : null,
        }
        : {}),
    },
    flags,
  };
}

/**
 * The client's documents card. `readable` is the subject's document read scope (null when nothing narrows it),
 * so the count and the recent titles are of documents the subject may open: a co-managed seat technician sees
 * client-visible documents only, the same set the client's Documents tab lists.
 */
async function fetchDocuments(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  readable: DocumentReadScope | null,
): Promise<ClientPulseDocuments> {
  const baseQuery = () => {
    const query = trx('documents as d')
      .join('document_associations as da', function joinDocumentAssociations() {
        this.on('d.document_id', '=', 'da.document_id').andOn('d.tenant', '=', 'da.tenant');
      })
      .where({
        'd.tenant': tenant,
        'da.tenant': tenant,
        'da.entity_id': clientId,
        'da.entity_type': 'client',
      });
    readable?.apply(query, 'd');
    return query;
  };

  const [countRow, recentRows] = await Promise.all([
    baseQuery()
      .countDistinct<{ count: string }>('d.document_id as count')
      .first(),
    baseQuery()
      .distinct('d.document_id', 'd.document_name', 'd.updated_at')
      .orderBy('d.updated_at', 'desc')
      .limit(3),
  ]);

  return {
    totalCount: toNumber(countRow?.count),
    recent: (recentRows as any[]).map((row) => ({
      document_id: row.document_id,
      document_name: row.document_name,
      updated_at: toIsoString(row.updated_at) ?? new Date(0).toISOString(),
    })),
  };
}

/**
 * One optional section, isolated: when it fails the screen loses that card
 * instead of the whole snapshot.
 *
 * The savepoint is what makes that possible. A bare try/catch would not be
 * enough — a failed statement aborts the enclosing Postgres transaction, so
 * every later section's query would fail too and the caller would still get
 * nothing. For the same reason the sections run one at a time: ROLLBACK TO
 * SAVEPOINT also discards every savepoint opened after it, and interleaved
 * sections would tear down each other's. They share the transaction's single
 * connection either way, so nothing is lost by sequencing them.
 */
async function optionalSection<T>(
  trx: Knex.Transaction,
  section: string,
  fetch: () => Promise<T>,
): Promise<T | null> {
  const savepoint = `client_pulse_${section}`;
  await trx.raw(`SAVEPOINT ${savepoint}`);
  try {
    const result = await fetch();
    await trx.raw(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    await trx.raw(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await trx.raw(`RELEASE SAVEPOINT ${savepoint}`);
    console.error(`[getClientPulse] ${section} section unavailable; serving the pulse without it:`, error);
    return null;
  }
}

/**
 * Aggregated, RBAC-shaped snapshot powering the client command center.
 * Contract: ee/docs/plans/2026-07-02-client-command-center/PRD.md (D5/D6/D8).
 *
 * Base gate client:read (throws). Optional sections included only when the
 * caller holds the matching permission (see ClientPulsePermissions).
 */
export const getClientPulse = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<ClientPulse | ClientPulseActionError> => {
  try {
    if (!(await hasPermission(user, 'client', 'read'))) {
      throw new Error('Permission denied: cannot read client');
    }

    const [canReadTickets, canReadBilling, canReadInventory, canReadAssets, canReadDocuments] = await Promise.all([
      hasPermission(user, 'ticket', 'read'),
      hasPermission(user, 'billing', 'read'),
      hasPermission(user, 'inventory', 'read'),
      hasPermission(user, 'asset', 'read'),
      hasPermission(user, 'document', 'read'),
    ]);

    const permissions = {
      tickets: canReadTickets,
      billing: canReadBilling,
      inventory: canReadInventory,
      assets: canReadAssets,
      documents: canReadDocuments,
    };

    const nowMs = Date.now();
    const generatedAt = new Date(nowMs).toISOString();
    const { knex: db } = await createTenantKnex();

    return await withTransaction(db, async (trx: Knex.Transaction) => {
    // Client scope gate: runs before any client, child or section query. An out-of-scope client is
    // indistinguishable from a missing one; a failure here propagates, so no data is served.
    const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
    if (!(await clientScope.permits('client', clientId))) {
      throw new Error('Client not found');
    }

    const clientRow = await trx('clients as c')
      .leftJoin('users as u', function joinAccountManager() {
        this.on('c.account_manager_id', '=', 'u.user_id').andOn('c.tenant', '=', 'u.tenant');
      })
      .where({ 'c.tenant': tenant, 'c.client_id': clientId })
      .select(
        'c.client_id',
        'c.client_name',
        'c.created_at',
        'c.client_since',
        'c.default_currency_code',
        'c.url',
        'c.account_manager_id',
        'c.is_inactive',
        'c.properties',
        'c.notes',
        'c.notes_document_id',
        'u.first_name',
        'u.last_name',
        'u.username',
        'u.email',
      )
      .first();

    if (!clientRow) {
      throw new Error('Client not found');
    }

    const clientProperties = parseClientProperties(clientRow.properties);
    const defaultContactId = defaultContactIdFrom(clientProperties);
    const defaultContactGroupId = defaultContactGroupIdFrom(clientProperties);

    const [
      people,
      locations,
      record,
      notes,
    ] = await Promise.all([
      fetchPeople(trx, tenant, clientId, defaultContactId),
      fetchLocations(trx, tenant, clientId, canReadAssets),
      fetchRecord(trx, tenant, clientRow, defaultContactId, defaultContactGroupId),
      fetchNotes(trx, tenant, user, clientRow.notes_document_id ?? null, clientRow.notes ?? null),
    ]);

    // Each optional section degrades on its own (see optionalSection): one
    // broken rollup costs the client screen a card, not the whole page.
    const serviceResult = canReadTickets
      ? await optionalSection(trx, 'service', async () =>
          fetchService(trx, tenant, clientId, nowMs, await createTicketReadScope(trx, tenant, user as IUserWithRoles)))
      : null;
    const moneyResult = canReadBilling
      ? await optionalSection(trx, 'money', () => fetchMoney(trx, tenant, clientId, nowMs, user.user_id, clientRow.default_currency_code || 'USD'))
      : null;
    const installBaseResult = canReadInventory
      ? await optionalSection(trx, 'install_base', () => fetchInstallBase(trx, tenant, clientId, canReadAssets, nowMs))
      : null;
    const documents = canReadDocuments
      ? await optionalSection(trx, 'documents', async () => fetchDocuments(trx, tenant, clientId, await resolveDocumentReadScope(trx, tenant, user as IUserWithRoles)))
      : null;

    const attention = sortAttention([
      ...(serviceResult?.flags ?? []),
      ...(moneyResult?.flags ?? []),
      ...(installBaseResult?.flags ?? []),
    ]);

    return {
      generatedAt,
      permissions,
      attention,
      ...(serviceResult ? { service: serviceResult.service } : {}),
      ...(moneyResult ? { money: moneyResult.money } : {}),
      ...(installBaseResult ? { installBase: installBaseResult.installBase } : {}),
      people,
      locations,
      ...(documents ? { documents } : {}),
      notes,
      record,
    };
    });
  } catch (error) {
    const expected = clientPulseActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
