/**
 * Transactional, provider-generic ticket creation for RMM alerts. Adapted from
 * the Huntress incident creator (which verified the live tickets schema):
 * tickets have no description/source_reference columns — the body and
 * provenance live in the attributes JSONB — and entered_at is the creation
 * timestamp.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { TicketModel } from '../../models/ticketModel';
import { resolveTicketPriorityFields } from '../../lib/tickets/boardFieldRules';
import { recordBoardFieldFallback } from '../../lib/tickets/boardFieldFallbackTrace';
import { recordTicketContactGroupChange, resolveTicketContactGroupForCreate } from '../../lib/tickets/ticketContactGroup';
import { SharedNumberingService } from '../../services/numberingService';
import { applyBoardDefaultWatchers } from '../../lib/tickets/boardDefaultWatchers';
import { TicketWatcherService } from '../../services/tickets/ticketWatcherService';
import type {
  NormalizedRmmAlertEvent,
  NormalizedRmmAlertSeverity,
  RmmAlertRuleActions,
} from './contracts';
import { findForeignRmmMappingContactId, resolveRmmTicketContactId } from './resolveContact';
import { recordDroppedRequester } from '../../lib/tickets/droppedRequesterTrace';
import { associateAssetWithTicket } from '../../services/assets/assetTicketAssociation';
import {
  assertBillingProfileForClient,
  resolveAssetBillingProfileId,
} from '../../models/assetBillingProfileModel';

/**
 * The profile when it belongs to this client and is active, otherwise null —
 * an alert ticket falls back to the client default rather than failing or
 * billing someone else's profile.
 */
async function profileForClient(
  trx: Knex.Transaction,
  tenantId: string,
  clientId: string,
  billingProfileId: string | null
): Promise<string | null> {
  if (!billingProfileId) return null;
  try {
    return await assertBillingProfileForClient(trx, tenantId, clientId, billingProfileId);
  } catch {
    return null;
  }
}

export interface CreateAlertTicketParams {
  event: NormalizedRmmAlertEvent;
  actions: RmmAlertRuleActions;
  clientId: string;
  assetId?: string | null;
  /** FR-F3: the RMM organization mapping's billing profile, when it has one. */
  mappingBillingProfileId?: string | null;
  organizationName?: string | null;
  mappingDefaultContactId?: string | null;
}

export interface CreatedAlertTicket {
  ticket_id: string;
  ticket_number: string;
}

export async function createTicketForAlert(
  trx: Knex.Transaction,
  params: CreateAlertTicketParams
): Promise<CreatedAlertTicket> {
  const { event, actions } = params;
  const tenantId = event.tenantId;

  const boardId = await resolveBoardId(trx, tenantId, actions.boardId);
  if (!boardId) {
    throw new Error('No board available for alert ticket (no rule boardId and no default board)');
  }

  // Status resolution is board-scoped (statuses.status_type/board_id) — reuse
  // the canonical lookup so alert tickets land in the same opening status as
  // manually created ones.
  const defaultStatusId = await TicketModel.getDefaultStatusId(tenantId, trx, boardId);
  if (!defaultStatusId) {
    throw new Error('No default ticket status configured for tenant');
  }

  // R6: an alert never loses its ticket. The configured or severity-matched priority is used when
  // it fits the board, otherwise the board's default (R7) — a rule that names an ITIL priority
  // still works on a board with the tenant's own priorities, and the other way round.
  const configuredPriorityId =
    actions.priorityOverride ?? (await resolvePriorityForSeverity(trx, tenantId, event.severity));
  const { priority_id: priorityId } = await resolveTicketPriorityFields(trx, tenantId, {
    boardId,
    priorityId: configuredPriorityId,
    policy: 'fallback',
  });
  const contactId = await resolveRmmTicketContactId(trx, tenantId, {
    clientId: params.clientId,
    mappingDefaultContactId: params.mappingDefaultContactId,
    assetId: params.assetId,
  });

  // Nobody chooses a group for an alert, so the client's default applies.
  const contactGroupId = await resolveTicketContactGroupForCreate(trx, tenantId, { clientId: params.clientId, boardId });

  const title = renderTemplate(actions.ticketTemplate?.titleTemplate, params) ?? defaultTitle(event);
  const description = renderTemplate(actions.ticketTemplate?.descriptionTemplate, params) ?? defaultDescription(event);

  // Delegate to the same service the UI/API create path uses so alert tickets
  // share the tenant's configured numbering (prefix + optional date format +
  // single sequence), rather than a private max()+default-prefix scheme.
  const ticketNumber = await SharedNumberingService.getNextNumber('TICKET', { knex: trx, tenant: tenantId });
  const now = new Date().toISOString();
  const db = tenantDb(trx, tenantId);

  // LEVERAGE: pattern ticket-create-composition — raw ticket insert bypasses TicketModel.createTicket, so board default watchers must be seeded by hand
  const attributes = await applyBoardDefaultWatchers(trx, tenantId, boardId, {
    description,
    source_reference: event.externalAlertId,
  });

  // FR-F3: the RMM organization's profile wins, then the device's own, then
  // its location's default. Null leaves today's client-default behaviour.
  //
  // Each candidate is checked against the client the ticket is raised for:
  // the client comes from the device (FR-G5 lets a device be moved by hand and
  // keeps it there), so a mapping still pointing at the previous client would
  // otherwise bill the work to a profile that client no longer owns.
  const billingProfileId =
    (await profileForClient(trx, tenantId, params.clientId, params.mappingBillingProfileId ?? null)) ??
    (params.assetId
      ? await profileForClient(
          trx,
          tenantId,
          params.clientId,
          await resolveAssetBillingProfileId(trx, tenantId, params.assetId)
        )
      : null);

  const [ticket] = await db.table('tickets')
    .insert({
      tenant: tenantId,
      ticket_number: ticketNumber,
      title,
      client_id: params.clientId,
      contact_name_id: contactId,
      contact_group_id: contactGroupId,
      billing_profile_id: billingProfileId,
      status_id: defaultStatusId,
      priority_id: priorityId ?? null,
      board_id: boardId,
      assigned_to: actions.assignToUserId ?? null,
      attributes: JSON.stringify(attributes),
      source: event.provider,
      entered_at: now,
      updated_at: now,
    })
    .returning(['ticket_id', 'ticket_number']);

  await TicketWatcherService.seedFromAttributes(trx, tenantId, ticket.ticket_id);

  const droppedContactId = await findForeignRmmMappingContactId(trx, tenantId, params.clientId, params.mappingDefaultContactId);
  if (droppedContactId) {
    await recordDroppedRequester(trx, tenantId, { ticketId: ticket.ticket_id, contactId: droppedContactId });
  }

  // R6/D7: this creator inserts its own row, so the fall-back's trace is written here — through the
  // same function the create funnel uses. A rule that names a priority of the other family is what
  // an admin most needs to see on the ticket, because the alert arrives with the board's default
  // instead of the severity that was configured.
  await recordBoardFieldFallback(trx, tenantId, {
    ticketId: ticket.ticket_id,
    configured: { priority_id: configuredPriorityId },
    used: { priority_id: priorityId ?? null },
  });
  await recordTicketContactGroupChange(trx, tenantId, { ticketId: ticket.ticket_id, from: null, to: contactGroupId });

  if (params.assetId) {
    await associateAssetWithTicket(trx, tenantId, params.assetId, ticket.ticket_id, now);
  }

  await addAlertInternalNote(trx, tenantId, ticket.ticket_id, initialNote(event));

  return ticket as CreatedAlertTicket;
}

/** System-authored internal note (comment_threads row first; thread_id is NOT NULL). */
export async function addAlertInternalNote(
  trx: Knex.Transaction,
  tenantId: string,
  ticketId: string,
  note: string
): Promise<void> {
  const now = new Date().toISOString();
  const generated = await trx.raw('SELECT gen_random_uuid() AS comment_id, gen_random_uuid() AS thread_id');
  const ids = generated.rows?.[0] as { comment_id: string; thread_id: string } | undefined;
  if (!ids?.comment_id || !ids?.thread_id) {
    throw new Error('Failed to generate comment/thread identifiers');
  }

  const db = tenantDb(trx, tenantId);

  await db.table('comment_threads').insert({
    tenant: tenantId,
    thread_id: ids.thread_id,
    ticket_id: ticketId,
    project_task_id: null,
    root_comment_id: ids.comment_id,
    is_internal: true,
    reply_count: 0,
    last_activity_at: now,
    created_at: now,
    created_by: null,
  });

  await db.table('comments').insert({
    tenant: tenantId,
    comment_id: ids.comment_id,
    thread_id: ids.thread_id,
    ticket_id: ticketId,
    user_id: null,
    note,
    is_internal: true,
    is_resolution: false,
    is_system_generated: true,
    created_at: now,
  });
}

async function resolveBoardId(
  trx: Knex.Transaction,
  tenantId: string,
  ruleBoardId?: string
): Promise<string | null> {
  if (ruleBoardId) return ruleBoardId;
  const defaultBoard = await tenantDb(trx, tenantId).table('boards')
    .where({ is_default: true })
    .andWhere((qb) => qb.where('is_inactive', false).orWhereNull('is_inactive'))
    .first('board_id');
  return defaultBoard?.board_id ?? null;
}

const SEVERITY_PRIORITY_NAMES: Record<NormalizedRmmAlertSeverity, string[]> = {
  critical: ['urgent', 'critical'],
  major: ['high'],
  moderate: ['medium', 'normal'],
  minor: ['low'],
  none: ['low'],
};

async function resolvePriorityForSeverity(
  trx: Knex.Transaction,
  tenantId: string,
  severity: NormalizedRmmAlertSeverity
): Promise<string | null> {
  const candidates = SEVERITY_PRIORITY_NAMES[severity] ?? [];
  // Tenants rarely use the bare names ("P1 - Critical" is typical), so fall
  // back to a substring match after the exact pass.
  for (const exact of [true, false]) {
    for (const name of candidates) {
      const priority = await tenantDb(trx, tenantId).table('priorities')
        // A project-task priority is never a ticket priority, whatever it is named.
        .where({ item_type: 'ticket' })
        .whereRaw(
          exact ? 'LOWER(priority_name) = ?' : 'LOWER(priority_name) LIKE ?',
          [exact ? name : `%${name}%`]
        )
        .orderBy('order_number', 'asc')
        .first('priority_id');
      if (priority) return priority.priority_id;
    }
  }
  return null;
}

const TEMPLATE_PLACEHOLDERS: Record<string, (params: CreateAlertTicketParams) => string> = {
  device: ({ event }) => event.deviceName ?? event.externalDeviceId ?? 'Unknown device',
  message: ({ event }) => event.message ?? '',
  severity: ({ event }) => event.severity,
  organization: ({ organizationName, event }) => organizationName ?? event.externalOrganizationId ?? '',
};

// LEVERAGE: pattern template-token-render — another {{key}} renderer; packages/tickets/src/lib/titleTokens.ts (listTokens/substituteTokens) is the shared engine
function renderTemplate(template: string | undefined, params: CreateAlertTicketParams): string | null {
  if (!template) return null;
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) => {
    const resolve = TEMPLATE_PLACEHOLDERS[key.toLowerCase()];
    return resolve ? resolve(params) : match;
  });
}

function defaultTitle(event: NormalizedRmmAlertEvent): string {
  const condition = event.alertClass ?? event.activityType ?? 'Alert';
  const device = event.deviceName ?? event.externalDeviceId ?? 'unknown device';
  const suffix = event.message && event.message.length < 60 ? `: ${event.message}` : '';
  return `[${providerLabel(event.provider)} Alert] ${condition} on ${device}${suffix}`;
}

function defaultDescription(event: NormalizedRmmAlertEvent): string {
  return [
    `Alert from ${providerLabel(event.provider)}.`,
    '',
    `Severity: ${event.severity}`,
    `Device: ${event.deviceName ?? event.externalDeviceId ?? 'unknown'}`,
    event.activityType ? `Activity type: ${event.activityType}` : null,
    event.alertClass ? `Alert class: ${event.alertClass}` : null,
    `Triggered at: ${event.occurredAt}`,
    '',
    event.message ?? '',
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

function initialNote(event: NormalizedRmmAlertEvent): string {
  return [
    `Ticket created automatically from a ${providerLabel(event.provider)} alert.`,
    `External alert ID: ${event.externalAlertId}`,
    event.externalDeviceId ? `External device ID: ${event.externalDeviceId}` : null,
    `Severity: ${event.severity}`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

// LEVERAGE: pattern rmm-provider-registration — hand-maintained provider label map
const PROVIDER_LABELS: Record<string, string> = {
  ninjaone: 'NinjaOne',
  tacticalrmm: 'Tactical RMM',
  xcitium: 'Xcitium',
  action1: 'Action1',
  datto: 'Datto RMM',
  levelio: 'Level',
  unifi: 'UniFi',
  huntress: 'Huntress',
  tanium: 'Tanium',
};

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}
