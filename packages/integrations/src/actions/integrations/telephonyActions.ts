'use server';

import { authorizeTicketRecordMutation, isActiveInternalMspPrincipal } from '@alga-psa/authorization/ticketRecordAuthorization';
import { createTicketReadScope, narrowTicketQueryToReadable } from '@alga-psa/authorization/ticketReadAuthorization';
import { WorkflowEventPublisher } from '@alga-psa/shared/workflow/adapters/workflowEventPublisher';
import { callClient, loadMergedClients, type MergedClients } from '@alga-psa/shared/lib/callClients';
import { contactSuppressedTicketCreation } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { hasPermission } from '@alga-psa/auth/rbac';
import { authorizeTicketRecordAccess, type TicketRecordRow } from '@alga-psa/authorization/ticketRecordAuthorization';
import logger from '@alga-psa/core/logger';
import { withAuth } from '@alga-psa/auth/withAuth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import type { IClient } from '@alga-psa/types';
import { getTelephonyAvailability, getTelephonyProviderAvailability } from '../../lib/telephonyAvailability';
import type { TelephonyAvailability } from '../../lib/telephonyAvailability';
import {
  getTelephonyProviderRegistryEntry,
  TELEPHONY_PROVIDER_REGISTRY,
} from '../../lib/telephony/providerRegistry';
import { callAccess } from '../../lib/telephony/callAccess';
import { loadTelephonyProviderEe } from '../../lib/telephony/providerEeLoader';

export interface TelephonyProviderAvailabilitySummary {
  enabled: boolean;
  reason: string;
  message?: string;
}

export interface TelephonyProviderCard {
  provider: string;
  status: 'not_configured' | 'active' | 'disabled' | 'error';
  autoCreateTickets: boolean;
  /**
   * Which kinds of call the automatic ticket is for
   * ('answered_incoming' | 'missed' | 'outgoing'). null (or absent) means
   * every matched call, which is what the toggle alone has always meant.
   */
  autoTicketDirections?: string[] | null;
  subscriptionId: string | null;
  subscriptionExpiresAt: string | null;
  lastError: string | null;
  lastNotificationAt: string | null;
  /** Teams Phone additionally needs a Teams-capable Microsoft profile. */
  prerequisiteMet: boolean;
  /** Per-provider entitlement (edition + tier), from getTelephonyProviderAvailability. */
  providerAvailability?: TelephonyProviderAvailabilitySummary;
}

export interface TelephonyCallSummary {
  callRecordId: string;
  provider: string;
  direction: string;
  counterpartyNumber: string | null;
  counterpartyLabel: string | null;
  startedAt: string | null;
  durationSeconds: number | null;
  matchStatus: string;
  matchedContactId: string | null;
  matchedContactName: string | null;
  matchedClientId: string | null;
  matchedClientName: string | null;
  interactionId: string | null;
  ticketId: string | null;
  hasTicket?: boolean;
  candidates: Array<{ contactId?: string | null; clientId?: string | null; contactName?: string | null }>;
}

export interface TelephonyLinkableTicket {
  ticketId: string;
  ticketNumber: string | null;
  title: string;
  statusName: string | null;
}

export interface TelephonyOverview {
  success: boolean;
  error?: string;
  available: boolean;
  reason?: string;
  /** Config rights over the providers (settings surface only). */
  canManage: boolean;
  /** May attribute calls — resolving mints an interaction, so this follows interaction create rights. */
  canResolve: boolean;
  canReadQueue: boolean;
  canResolveChats?: boolean;
  canCreateCallTicket?: boolean;
  canLinkCallTicket?: boolean;
  providers: TelephonyProviderCard[];
  recentCalls: TelephonyCallSummary[];
  unresolvedCalls: TelephonyCallSummary[];
}

export interface TelephonyThreecxCallLinkState {
  /** The 3CX provider is active and its PBX API connection is verified. */
  connected: boolean;
  /** The current user's PBX extension, when the extension map knows it. */
  extension: string | null;
}

/** Same shape as 3CX: an active provider plus the user's own extension. */
export type TelephonyYeastarCallLinkState = TelephonyThreecxCallLinkState;

export interface TelephonyCallLinkState {
  success: boolean;
  error?: string;
  /** The tenant has a configured, active Teams integration/profile. */
  teamsIntegrationActive: boolean;
  /** Teams Phone call-record capture is active as well. */
  teamsPhoneConnected: boolean;
  threecx: TelephonyThreecxCallLinkState;
  zoomPhoneConnected?: boolean;
  yeastar: TelephonyYeastarCallLinkState;
}

export type TelephonyCallIntentProvider = 'teams-phone' | '3cx' | 'yeastar' | 'zoom-phone';

export interface CreateTelephonyCallIntentResult {
  success: boolean;
  error?: string;
  /** The call may still be placed, but will not be filed on the ticket. */
  otherClient?: boolean;
  intentId?: string;
}

async function canManageTelephony(user: unknown, conn?: Parameters<typeof hasPermission>[3]): Promise<boolean> {
  return hasPermission(user as any, 'system_settings', 'update', conn);
}

function isClientPortalUser(user: any): boolean {
  return user?.user_type === 'client';
}

async function readTeamsCallLinkState(tenant: string, knexOverride?: any): Promise<TelephonyCallLinkState> {
  const knex = knexOverride ?? (await createTenantKnex(tenant)).knex;
  const db = tenantDb(knex, tenant);
  const [integration, provider] = await Promise.all([
    db.table('teams_integrations')
      .first('install_status', 'selected_profile_id'),
    db.table('telephony_providers')
      .where({ provider: 'teams-phone' })
      .first('status'),
  ]);

  const teamsIntegrationActive = integration?.install_status === 'active'
    && Boolean(integration?.selected_profile_id);

  return {
    success: true,
    teamsIntegrationActive,
    teamsPhoneConnected: teamsIntegrationActive && provider?.status === 'active',
    threecx: { connected: false, extension: null },
    yeastar: { connected: false, extension: null },
  };
}

async function readThreecxCallLinkState(tenant: string, userId: string): Promise<TelephonyThreecxCallLinkState> {
  const availability = await getTelephonyProviderAvailability('3cx', { tenantId: tenant });
  if (availability.enabled === false) {
    return { connected: false, extension: null };
  }
  const ee = await import('@alga-psa/ee-threecx/lib');
  const loaded = await ee.getThreecxProviderConfig(tenant);
  if (!loaded || loaded.row.status !== 'active' || loaded.config.pbx.status !== 'connected') {
    return { connected: false, extension: null };
  }
  return { connected: true, extension: ee.extensionForUser(loaded.config, userId) };
}

async function zoomPhoneConnectedForTenant(tenant: string) {
  const availability = await getTelephonyProviderAvailability('zoom-phone', { tenantId: tenant });
  if (!availability.enabled) return false;
  const { knex } = await createTenantKnex(tenant);
  return Boolean(await tenantDb(knex, tenant).table('telephony_providers')
    .where({ provider: 'zoom-phone', status: 'active' }).first('provider_id'));
}

async function readYeastarCallLinkState(tenant: string, userId: string): Promise<TelephonyYeastarCallLinkState> {
  const availability = await getTelephonyProviderAvailability('yeastar', { tenantId: tenant });
  if (availability.enabled === false) {
    return { connected: false, extension: null };
  }
  const ee = await import('@alga-psa/ee-yeastar/lib');
  const loaded = await ee.getYeastarProviderConfig(tenant);
  if (!loaded || loaded.row.status !== 'active' || loaded.config.pbx.status !== 'connected') {
    return { connected: false, extension: null };
  }
  return { connected: true, extension: ee.extensionForUser(loaded.config, userId) };
}

/**
 * Lightweight workspace-wide read used by CallLink. Entitlement alone is not
 * enough: dead Teams links stay hidden until the tenant integration is active,
 * and ticket Call actions additionally require the Teams Phone provider.
 */
export const getTelephonyCallLinkState = withAuth(async (user, { tenant }): Promise<TelephonyCallLinkState> => {
  const none: TelephonyThreecxCallLinkState = { connected: false, extension: null };
  if (isClientPortalUser(user)) {
    return {
      success: false,
      error: 'Forbidden',
      teamsIntegrationActive: false,
      teamsPhoneConnected: false,
      threecx: none,
      yeastar: none,
    };
  }

  const availability = await getTelephonyAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return {
      success: true,
      teamsIntegrationActive: false,
      teamsPhoneConnected: false,
      threecx: none,
      yeastar: none,
    };
  }

  const [teams, threecx, yeastar, zoomPhoneConnected] = await Promise.all([
    readTeamsCallLinkState(tenant),
    readThreecxCallLinkState(tenant, (user as any).user_id),
    readYeastarCallLinkState(tenant, (user as any).user_id),
    zoomPhoneConnectedForTenant(tenant),
  ]);
  return { ...teams, threecx, yeastar, zoomPhoneConnected };
});

/**
 * Record that a user launched an outbound call from a ticket. This is
 * intentionally not an interaction yet: the later call record consumes
 * the intent and creates the completed Call interaction with real timestamps.
 */
export const createTelephonyCallIntent = withAuth(async (
  user,
  { tenant },
  input: { provider?: TelephonyCallIntentProvider; ticketId: string; phoneNumber: string },
): Promise<CreateTelephonyCallIntentResult> => {
  if (isClientPortalUser(user)) {
    return { success: false, error: 'Forbidden' };
  }

  const availability = await getTelephonyAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return { success: false, error: availability.message };
  }

  const { knex } = await createTenantKnex(tenant);
  const [canReadTicket, canCreateInteraction] = await Promise.all([
    hasPermission(user as any, 'ticket', 'read', knex),
    hasPermission(user as any, 'interaction', 'create', knex),
  ]);
  if (!canReadTicket || !canCreateInteraction) {
    return { success: false, error: 'Permission denied: Cannot call from this ticket' };
  }

  const provider: TelephonyCallIntentProvider = input.provider ?? 'teams-phone';
  // The intent is later matched on provider_user_id: the Microsoft account id
  // for Teams (what Graph puts in organizer), the Alga user id for PBX providers.
  let providerUserId: string | null = null;
  if (provider === 'zoom-phone') {
    if (!await zoomPhoneConnectedForTenant(tenant)) return { success: false, error: 'Zoom Phone is not connected.' };
    providerUserId = user.user_id;
  } else if (provider === 'yeastar') {
    const yeastar = await readYeastarCallLinkState(tenant, (user as any).user_id);
    if (!yeastar.connected) {
      return { success: false, error: 'Yeastar is not connected.' };
    }
    if (!yeastar.extension) {
      return { success: false, error: 'Your user is not mapped to a Yeastar extension.' };
    }
    providerUserId = (user as any).user_id;
  } else if (provider === '3cx') {
    const threecx = await readThreecxCallLinkState(tenant, (user as any).user_id);
    if (!threecx.connected) {
      return { success: false, error: '3CX is not connected.' };
    }
    if (!threecx.extension) {
      return { success: false, error: 'Your user is not mapped to a 3CX extension.' };
    }
    providerUserId = (user as any).user_id;
  } else {
    const state = await readTeamsCallLinkState(tenant, knex);
    if (!state.teamsPhoneConnected) {
      return { success: false, error: 'Teams Phone is not connected.' };
    }
  }

  const db = tenantDb(knex, tenant);
  // The intent copies the ticket's client and contact onto the call, so coarse
  // `ticket:read` RBAC is not enough: a technician whose rules narrow tickets
  // away must not be able to call from one and file the call against it. The
  // per-record check returns the authorization columns, so this is also the read.
  let ticket: TicketRecordRow;
  try {
    ticket = await authorizeTicketRecordAccess({
      trx: knex,
      tenant,
      user: user as any,
      ticketId: input.ticketId,
      action: 'read',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Ticket not found';
    return { success: false, error: message === 'Ticket not found' ? 'Ticket not found.' : message };
  }
  if (!ticket.client_id) {
    return { success: false, error: 'Set a client on the ticket before calling.' };
  }

  const { matchCallParty, normalizeToE164, numberBelongsToAnotherClient, resolveTenantPhoneCountryCode } = await import('@alga-psa/telephony');
  const defaultCountryCode = await resolveTenantPhoneCountryCode(knex, tenant);
  const normalizedPhone = normalizeToE164(input.phoneNumber, { defaultCountryCode });
  if (!normalizedPhone) {
    return { success: false, error: 'Enter a valid phone number before calling.' };
  }

  const party = await matchCallParty({ knex, tenantId: tenant, phoneNumber: normalizedPhone, defaultCountryCode });
  if (numberBelongsToAnotherClient(party, ticket.client_id)) {
    return { success: false, otherClient: true, error: 'This number belongs to another client.' };
  }

  if (provider === 'teams-phone') {
    const accountLink = await db.table('user_auth_accounts')
      .where({ user_id: (user as any).user_id, provider: 'microsoft' })
      .first('provider_account_id');
    providerUserId = accountLink?.provider_account_id ?? null;
  }
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (2 * 60 * 60 * 1000));

  // Keep the partial pending-number index bounded without a separate cleanup
  // job; every new call attempt retires expired intents tenant-wide.
  await db.table('telephony_call_intents')
    .where({ status: 'pending' })
    .andWhere('expires_at', '<', now)
    .update({ status: 'expired', updated_at: now });

  const [created] = await db.table('telephony_call_intents')
    .insert({
      tenant,
      provider,
      user_id: (user as any).user_id,
      provider_user_id: providerUserId,
      ticket_id: ticket.ticket_id,
      client_id: ticket.client_id,
      contact_id: ticket.contact_name_id ?? null,
      phone_number_raw: input.phoneNumber,
      phone_number_e164: normalizedPhone,
      status: 'pending',
      expires_at: expiresAt,
      created_at: now,
      updated_at: now,
    } as any)
    .returning('intent_id');

  return { success: true, intentId: (created as any).intent_id };
});

/**
 * Provider configuration (enable/disable, auto-ticket policy) stays a settings
 * surface: never the client portal, and only an admin who may change
 * integration settings.
 */
async function requireTelephonyAdmin(user: unknown): Promise<string | null> {
  if (isClientPortalUser(user)) {
    return 'Forbidden';
  }
  if (!(await canManageTelephony(user))) {
    return 'Permission denied: telephony settings require system settings update permission.';
  }
  return null;
}

/**
 * The call log and the attribution queue are operational surfaces for the
 * techs and dispatchers who work them, not settings. Matched calls become Call
 * interactions, so the interaction resource is what scopes them: read to see
 * the log, create to resolve (resolving mints an interaction). The client
 * portal never passes — the log carries counterparty numbers and tenant-wide
 * client attribution — and a settings admin passes implicitly.
 */
async function requireTelephonyOperator(user: unknown, action: 'read' | 'create'): Promise<string | null> {
  if (isClientPortalUser(user)) {
    return 'Forbidden';
  }
  if (await canManageTelephony(user)) {
    return null;
  }
  if (!(await hasPermission(user as any, 'interaction', action))) {
    return `Permission denied: Cannot ${action} interactions`;
  }
  return null;
}

function toIso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function counterpartyOf(row: any): { number: string | null } {
  return {
    number: row.direction === 'outbound'
      ? row.callee_number_e164 ?? row.callee_number_raw ?? null
      : row.caller_number_e164 ?? row.caller_number_raw ?? null,
  };
}

type CallAccess = Awaited<ReturnType<typeof callAccess>>;

function toSummary(row: any, access: CallAccess, merged: MergedClients): TelephonyCallSummary {
  // Preserve the filing receipt while hiding links to moved or deleted tickets.
  const sameClient = row.ticket_client_id && (row.ticket_client_id === row.matched_client_id
    || row.ticket_client_id === callClient(row, merged));
  const candidates = Array.isArray(row.match_candidates)
    ? row.match_candidates
    : typeof row.match_candidates === 'string'
      ? JSON.parse(row.match_candidates || '[]')
      : [];

  return {
    callRecordId: row.call_record_id,
    provider: row.provider,
    direction: row.direction,
    counterpartyNumber: counterpartyOf(row).number,
    counterpartyLabel: (access.contact && row.contact_full_name) || (access.client && row.client_name) || null,
    startedAt: toIso(row.started_at),
    durationSeconds: row.duration_seconds ?? null,
    matchStatus: row.match_status,
    matchedContactId: access.contact ? row.matched_contact_id ?? null : null,
    matchedContactName: access.contact ? row.contact_full_name ?? null : null,
    matchedClientId: access.client ? row.matched_client_id ?? null : null,
    matchedClientName: access.client ? row.client_name ?? null : null,
    interactionId: row.interaction_id ?? null,
    hasTicket: Boolean(row.ticket_id),
    ticketId: access.ticket && sameClient ? row.ticket_id ?? null : null,
    candidates: access.canReadQueue ? candidates : [],
  };
}

async function listCalls(db: ReturnType<typeof tenantDb>, access: CallAccess, options: { unresolvedOnly?: boolean; limit?: number } = {}) {
  if (options.unresolvedOnly && !access.canReadQueue) return [];
  const query = access.calls();
  db.tenantJoin(query, 'contacts as c', 'tcr.matched_contact_id', 'c.contact_name_id', { type: 'left' });
  db.tenantJoin(query, 'clients as cl', 'tcr.matched_client_id', 'cl.client_id', { type: 'left' });
  db.tenantJoin(query, 'tickets as call_ticket', 'tcr.ticket_id', 'call_ticket.ticket_id', { type: 'left' });
  db.tenantJoin(query, 'interactions as call_interaction', 'tcr.interaction_id', 'call_interaction.interaction_id', { type: 'left' });

  if (options.unresolvedOnly) {
    // "Needs a human" is the absence of an interaction, not just an unmatched
    // status: a contact with no client matches the ladder but cannot be filed
    // on any timeline, and would otherwise never appear in the queue.
    query.whereNull('tcr.interaction_id').andWhere((builder: any) => {
      builder.whereIn('tcr.match_status', ['unmatched', 'ambiguous']).orWhereNull('tcr.matched_client_id');
    });
  }

  return query
    .select(
      'tcr.call_record_id',
      'tcr.provider',
      'tcr.direction',
      'tcr.caller_number_raw',
      'tcr.caller_number_e164',
      'tcr.callee_number_raw',
      'tcr.callee_number_e164',
      'tcr.started_at',
      'tcr.duration_seconds',
      'tcr.match_status',
      'tcr.matched_contact_id',
      'tcr.matched_client_id',
      'tcr.match_candidates',
      'tcr.interaction_id',
      'tcr.ticket_id',
      'call_ticket.client_id as ticket_client_id',
      'call_interaction.client_id as interaction_client_id',
      'c.client_id as contact_client_id',
      'c.full_name as contact_full_name',
      'cl.client_name as client_name',
    )
    .orderBy('tcr.started_at', 'desc')
    .limit(options.limit ?? 20);
}

type EeTelephonyModule = typeof import('@alga-psa/ee-microsoft-teams/lib');

async function loadEeTelephony(): Promise<EeTelephonyModule> {
  return import('@alga-psa/ee-microsoft-teams/lib') as Promise<EeTelephonyModule>;
}

function toProviderAvailabilitySummary(availability: TelephonyAvailability): TelephonyProviderAvailabilitySummary {
  return availability.enabled
    ? { enabled: true, reason: availability.reason }
    : { enabled: false, reason: availability.reason, message: availability.message };
}

export const getTelephonyOverview = withAuth(async (user, { tenant }): Promise<TelephonyOverview> => {
  const refusal = (error: string): TelephonyOverview => ({
    success: false,
    error,
    available: false,
    canManage: false,
    canResolve: false,
    canReadQueue: false,
    providers: [],
    recentCalls: [],
    unresolvedCalls: [],
  });

  // Operational readers (techs working the attribution queue) hold interaction
  // permissions, not settings ones; canManage only signals config rights.
  if (isClientPortalUser(user)) {
    return refusal('Forbidden');
  }
  const canManage = await canManageTelephony(user);
  if (!canManage && !(await hasPermission(user as any, 'interaction', 'read'))) {
    return refusal('Permission denied: Cannot read interactions');
  }
  const canResolve = canManage || (await hasPermission(user as any, 'interaction', 'create'));

  const availability = await getTelephonyAvailability({ tenantId: tenant });

  if (availability.enabled === false) {
    return {
      success: true,
      available: false,
      reason: availability.reason,
      error: availability.message,
      canManage,
      canResolve,
      canReadQueue: false,
      providers: [],
      recentCalls: [],
      unresolvedCalls: [],
    };
  }

  const providers = await Promise.all(
    TELEPHONY_PROVIDER_REGISTRY.map(async (entry): Promise<TelephonyProviderCard> => {
      const providerAvailability = await getTelephonyProviderAvailability(entry.id, { tenantId: tenant });
      const adapter = await loadTelephonyProviderEe(entry.id);
      const state = await adapter.getProviderState(tenant);
      return {
        provider: entry.id,
        status: state.status,
        autoCreateTickets: state.autoCreateTickets,
        autoTicketDirections: state.autoTicketDirections ?? null,
        subscriptionId: state.subscriptionId,
        subscriptionExpiresAt: state.subscriptionExpiresAt,
        lastError: state.lastError,
        lastNotificationAt: state.lastNotificationAt,
        prerequisiteMet: state.prerequisiteMet,
        providerAvailability: toProviderAvailabilitySummary(providerAvailability),
      };
    }),
  );

  const { knex } = await createTenantKnex(tenant);
  const access = await callAccess(knex, tenant, user);
  const db = tenantDb(knex, tenant);
  // A redacted summary can be visible even when access.call() would
  // refuse the underlying call. Both ticket actions need that record.
  const { canReadCall } = access;
  const [merged, recent, unresolved, canCreateCallTicket, canLinkCallTicket] = await Promise.all([
    loadMergedClients(db),
    listCalls(db, access, { limit: 10 }),
    listCalls(db, access, { unresolvedOnly: true, limit: 25 }),
    canReadCall && hasPermission(user, 'ticket', 'create', knex),
    canReadCall && Boolean(access.ticket) && hasPermission(user, 'ticket', 'update', knex),
  ]);

  return {
    success: true,
    available: true,
    canManage,
    canReadQueue: access.canReadQueue,
    canResolve: canResolve && access.canReadQueue,
    canResolveChats: canResolve,
    canCreateCallTicket,
    canLinkCallTicket,
    providers,
    recentCalls: recent.map(row => toSummary(row, access, merged)),
    unresolvedCalls: unresolved.map(row => toSummary(row, access, merged)),
  };
});

/**
 * Entitlement + authorization for every mutating telephony action, scoped to
 * the target provider: the class-wide edition/tenant check plus the provider's
 * own tier gate (Pro for 3CX). Stops activation and subscription creation on a
 * tenant that is not entitled to that provider.
 */
async function requireManageableProvider(
  user: unknown,
  tenant: string,
  provider: string,
): Promise<{ error: string } | { entry: (typeof TELEPHONY_PROVIDER_REGISTRY)[number] }> {
  const entry = getTelephonyProviderRegistryEntry(provider);
  if (!entry) {
    return { error: `Unknown telephony provider: ${provider}` };
  }
  const availability = await getTelephonyProviderAvailability(entry.id, { tenantId: tenant });
  if (availability.enabled === false) {
    return { error: availability.message };
  }
  const denied = await requireTelephonyAdmin(user);
  if (denied) {
    return { error: denied };
  }
  return { entry };
}

export const setTelephonyProviderEnabled = withAuth(async (
  user,
  { tenant },
  input: { provider: string; enabled: boolean },
): Promise<{ success: boolean; error?: string; apiKey?: string }> => {
  const gate = await requireManageableProvider(user, tenant, input.provider);
  if ('error' in gate) {
    return { success: false, error: gate.error };
  }

  const adapter = await loadTelephonyProviderEe(gate.entry.id);
  try {
    if (input.enabled) {
      const result = await adapter.activateProvider(tenant);
      // The full key is returned only on the activation that generated it
      // (3CX); Teams activation has no key and returns nothing to surface.
      const apiKey =
        result && typeof result === 'object' && 'apiKey' in result
          ? ((result as { apiKey?: string | null }).apiKey ?? undefined)
          : undefined;
      return apiKey ? { success: true, apiKey } : { success: true };
    }
    await adapter.deactivateProvider(tenant);
    return { success: true };
  } catch (error) {
    if (gate.entry.id === 'zoom-phone') return { success: false, error: 'requestFailed' };
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

export const setTelephonyAutoCreateTickets = withAuth(async (
  user,
  { tenant },
  input: { provider: string; autoCreateTickets: boolean },
): Promise<{ success: boolean; error?: string }> => {
  const gate = await requireManageableProvider(user, tenant, input.provider);
  if ('error' in gate) {
    return { success: false, error: gate.error };
  }

  const adapter = await loadTelephonyProviderEe(gate.entry.id);
  await adapter.setAutoCreateTickets(tenant, input.autoCreateTickets);
  return { success: true };
});

/**
 * Which calls the automatic ticket is for, per provider. null restores "every
 * matched call"; an empty list means none. Existing tenants read null until an
 * admin ticks a box, so nothing changes under them.
 */
export const setTelephonyAutoTicketDirections = withAuth(async (
  user,
  { tenant },
  input: { provider: string; directions: string[] | null },
): Promise<{ success: boolean; error?: string }> => {
  const gate = await requireManageableProvider(user, tenant, input.provider);
  if ('error' in gate) {
    return { success: false, error: gate.error };
  }

  const adapter = await loadTelephonyProviderEe(gate.entry.id);
  await adapter.setAutoTicketDirections(tenant, input.directions);
  return { success: true };
});

/** @deprecated Kept for existing callers; dispatches through the registry. */
export const setTelephonyAutoTicketPolicy = setTelephonyAutoCreateTickets;

export interface ThreecxTemplateDownload {
  success: boolean;
  error?: string;
  filename?: string;
  contentType?: string;
  contentDisposition?: string;
  xml?: string;
}

/**
 * Renders the tenant's 3CX CRM template for download. Requires the same
 * telephony-admin permission as the toggles, and stamps config.templateVersion
 * so the card can tell an admin their console template is out of date.
 */
export const downloadThreecxTemplate = withAuth(async (
  user,
  { tenant },
): Promise<ThreecxTemplateDownload> => {
  const gate = await requireManageableProvider(user, tenant, '3cx');
  if ('error' in gate) {
    return { success: false, error: gate.error };
  }

  const { buildTenantPortalSlug } = await import('@alga-psa/db');
  const { createTenantKnex } = await import('@alga-psa/db');
  const { resolveTenantPhoneCountryCode } = await import('@alga-psa/telephony');
  const ee = await import('@alga-psa/ee-threecx/lib');

  const tenantSlug = buildTenantPortalSlug(tenant);
  const baseUrl = (process.env.NEXT_PUBLIC_BASE_URL ?? '').trim();
  const { knex } = await createTenantKnex(tenant);
  const country = await resolveTenantPhoneCountryCode(knex, tenant);

  const templateVersion = ee.THREECX_TEMPLATE_VERSION;
  const xml = ee.renderThreecxTemplate({ baseUrl, tenantSlug, templateVersion, country });
  await ee.stampThreecxTemplateVersion(tenant, templateVersion);

  const filename = ee.threecxTemplateFilename(tenantSlug);
  return {
    success: true,
    filename,
    contentType: 'application/xml',
    contentDisposition: `attachment; filename="${filename}"`,
    xml,
  };
});

export interface ThreecxCardUser {
  userId: string;
  name: string;
  email: string;
}

export interface ThreecxCardState {
  success: boolean;
  error?: string;
  available: boolean;
  reason?: string;
  canManage: boolean;
  status: 'not_configured' | 'active' | 'disabled' | 'error';
  autoCreateTickets: boolean;
  /** Which calls the automatic ticket is for; null means every matched call. */
  autoTicketDirections?: string[] | null;
  keyLastFour: string | null;
  keyRotatedAt: string | null;
  templateVersion: number;
  /** The version the current build renders; the card flags a stale upload. */
  currentTemplateVersion: number;
  endpointBaseUrl: string;
  pbx: import('@alga-psa/ee-threecx/lib').ThreecxPbxState;
  extensions: import('@alga-psa/ee-threecx/lib').ThreecxExtensionMapping[];
  extensionsSyncedAt: string | null;
  cdr: import('@alga-psa/ee-threecx/lib').ThreecxCdrConfig;
  phonebook: import('@alga-psa/ee-threecx/lib').ThreecxPhonebookConfig;
  /** Internal users for the extension picker. */
  users: ThreecxCardUser[];
}

const EMPTY_THREECX_PBX: import('@alga-psa/ee-threecx/lib').ThreecxPbxState = {
  baseUrl: null,
  clientId: null,
  hasClientSecret: false,
  status: 'not_configured',
  lastCheckedAt: null,
  lastError: null,
  capabilities: { xapi: false, callControl: false },
};

const EMPTY_THREECX_CDR: import('@alga-psa/ee-threecx/lib').ThreecxCdrConfig = {
  enabled: false,
  lookbackDays: 30,
  watermark: null,
  lastRunAt: null,
  lastRunAdded: 0,
};

const EMPTY_THREECX_PHONEBOOK: import('@alga-psa/ee-threecx/lib').ThreecxPhonebookConfig = {
  enabled: false,
  schedule: 'daily',
  lastPushAt: null,
  lastImportAt: null,
  lastPushCounts: null,
  lastImportCounts: null,
  lastError: null,
};

function threecxEndpointBaseUrl(tenantSlug: string): string {
  const baseUrl = (process.env.NEXT_PUBLIC_BASE_URL ?? '').trim().replace(/\/$/, '');
  return `${baseUrl}/api/telephony/3cx/${tenantSlug}/`;
}

/** Read model for the 3CX settings card: provider state plus the endpoint URL. */
export const getThreecxCardState = withAuth(async (user, { tenant }): Promise<ThreecxCardState> => {
  const empty = (over: Partial<ThreecxCardState> = {}): ThreecxCardState => ({
    success: true,
    available: false,
    canManage: false,
    status: 'not_configured',
    autoCreateTickets: false,
    autoTicketDirections: null,
    keyLastFour: null,
    keyRotatedAt: null,
    templateVersion: 0,
    currentTemplateVersion: 0,
    endpointBaseUrl: '',
    pbx: EMPTY_THREECX_PBX,
    extensions: [],
    extensionsSyncedAt: null,
    cdr: EMPTY_THREECX_CDR,
    phonebook: EMPTY_THREECX_PHONEBOOK,
    users: [],
    ...over,
  });

  if (isClientPortalUser(user)) {
    return empty({ success: false, error: 'Forbidden' });
  }

  const canManage = await canManageTelephony(user);
  const availability = await getTelephonyProviderAvailability('3cx', { tenantId: tenant });
  if (availability.enabled === false) {
    return empty({ canManage, available: false, reason: availability.reason });
  }

  const { buildTenantPortalSlug } = await import('@alga-psa/db');
  const ee = await import('@alga-psa/ee-threecx/lib');
  const state = await ee.getThreecxProviderState(tenant);
  const tenantSlug = buildTenantPortalSlug(tenant);
  const users = canManage ? await listTelephonyCardUsers(tenant) : [];

  return {
    success: true,
    available: true,
    canManage,
    status: state.status,
    autoCreateTickets: state.autoCreateTickets,
    autoTicketDirections: state.autoTicketDirections ?? null,
    keyLastFour: state.keyLastFour,
    keyRotatedAt: state.keyRotatedAt,
    templateVersion: state.templateVersion,
    currentTemplateVersion: ee.THREECX_TEMPLATE_VERSION,
    endpointBaseUrl: threecxEndpointBaseUrl(tenantSlug),
    pbx: state.pbx,
    extensions: state.extensions,
    extensionsSyncedAt: state.extensionsSyncedAt,
    cdr: state.cdr,
    phonebook: state.phonebook,
    users,
  };
});

/** The internal users both PBX cards offer in their extension pickers. */
async function listTelephonyCardUsers(tenant: string): Promise<ThreecxCardUser[]> {
  const { knex } = await createTenantKnex(tenant);
  const rows = await tenantDb(knex, tenant)
    .table('users')
    .where({ user_type: 'internal', is_inactive: false })
    .orderBy('first_name', 'asc')
    .select('user_id', 'first_name', 'last_name', 'email');
  return rows.map((row: any) => ({
    userId: row.user_id,
    name: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.email || row.user_id,
    email: row.email ?? '',
  }));
}

type ThreecxMutationResult = { success: boolean; error?: string };

/** Runs one EE 3CX mutation behind the settings gate and folds errors into the result. */
async function runThreecxAdminMutation(
  user: unknown,
  tenant: string,
  mutate: (ee: typeof import('@alga-psa/ee-threecx/lib')) => Promise<unknown>,
  actionId: string,
): Promise<ThreecxMutationResult> {
  const gate = await requireManageableProvider(user, tenant, '3cx');
  if ('error' in gate) {
    return { success: false, error: gate.error };
  }
  try {
    const ee = await import('@alga-psa/ee-threecx/lib');
    await mutate(ee);
    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The PBX client already wrote the primary error line (status, excerpt,
    // capability) for PBX failures; this line adds the action id at warn.
    // Anything else has no earlier line, so it is the primary one.
    const pbxFailure = error instanceof Error && error.name === 'ThreecxPbxError';
    const details = {
      tenantId: tenant,
      actionId,
      status: pbxFailure ? (error as any).status : undefined,
      bodyExcerpt: pbxFailure ? (error as any).body : undefined,
      capability: pbxFailure ? (error as any).capability : undefined,
      error: message,
    };
    if (pbxFailure) {
      logger.warn('[3CX] Admin action failed', details);
    } else {
      logger.error('[3CX] Admin action failed', details);
    }
    return { success: false, error: message };
  }
}

export const saveThreecxPbxCredentials = withAuth(async (
  user,
  { tenant },
  input: { baseUrl: string; clientId: string; clientSecret?: string | null },
): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.saveThreecxPbxCredentials(tenant, input), 'saveThreecxPbxCredentials'));

export const testThreecxPbxConnection = withAuth(async (user, { tenant }): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.testThreecxPbxConnection(tenant), 'testThreecxPbxConnection'));

export const clearThreecxPbxCredentials = withAuth(async (user, { tenant }): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.clearThreecxPbxCredentials(tenant), 'clearThreecxPbxCredentials'));

export const syncThreecxExtensions = withAuth(async (user, { tenant }): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.syncThreecxExtensions(tenant), 'syncThreecxExtensions'));

export const setThreecxExtensionUser = withAuth(async (
  user,
  { tenant },
  input: { dn: string; userId: string | null },
): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.setThreecxExtensionUser(tenant, input), 'setThreecxExtensionUser'));

export const setThreecxCallHistoryImport = withAuth(async (
  user,
  { tenant },
  input: { enabled: boolean; lookbackDays?: number },
): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.setThreecxCallHistoryImport(tenant, input), 'setThreecxCallHistoryImport'));

export const setThreecxPhonebookSync = withAuth(async (
  user,
  { tenant },
  input: { enabled: boolean; schedule: 'daily' | 'hourly' },
): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.setThreecxPhonebookSync(tenant, input), 'setThreecxPhonebookSync'));

export const runThreecxPhonebookPush = withAuth(async (user, { tenant }): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.pushThreecxPhonebook(tenant), 'pushThreecxPhonebook'));

export const runThreecxPhonebookImport = withAuth(async (user, { tenant }): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.importThreecxPhonebook(tenant), 'importThreecxPhonebook'));

export type ThreecxContactQueueItem = Awaited<
  ReturnType<typeof import('@alga-psa/ee-threecx/lib').listThreecxContactQueue>
>[number];

export const listThreecxContactQueue = withAuth(async (
  user,
  { tenant },
): Promise<{ success: boolean; error?: string; items: ThreecxContactQueueItem[] }> => {
  const gate = await requireManageableProvider(user, tenant, '3cx');
  if ('error' in gate) {
    return { success: false, error: gate.error, items: [] };
  }
  try {
    const ee = await import('@alga-psa/ee-threecx/lib');
    return { success: true, items: await ee.listThreecxContactQueue(tenant) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error), items: [] };
  }
});

export const mapThreecxContactToClient = withAuth(async (
  user,
  { tenant },
  input: { contactId: string; clientId: string | null },
): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.mapThreecxContactToClient(tenant, input), 'mapThreecxContactToClient'));

export const completeThreecxPendingContact = withAuth(async (
  user,
  { tenant },
  input: { pendingId: string; firstName: string; lastName: string; email: string; number: string; clientId: string | null },
): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.completeThreecxPendingContact(tenant, user as Parameters<typeof ee.completeThreecxPendingContact>[1], input), 'completeThreecxPendingContact'));

export const dismissThreecxPendingContact = withAuth(async (
  user,
  { tenant },
  input: { pendingId: string },
): Promise<ThreecxMutationResult> =>
  runThreecxAdminMutation(user, tenant, (ee) => ee.dismissThreecxPendingContact(tenant, input), 'dismissThreecxPendingContact'));

/**
 * Click-to-call through the PBX. The call always originates from the caller's
 * own mapped extension; the intent (when a ticket is given) lets the later
 * report-call journal against that ticket.
 */
export const placeThreecxCall = withAuth(async (
  user,
  { tenant },
  input: { phoneNumber: string; ticketId?: string | null; contactId?: string | null; clientId?: string | null },
): Promise<{ success: boolean; message?: string; notFiled?: boolean }> => {
  if (isClientPortalUser(user)) {
    return { success: false, message: 'Forbidden' };
  }
  const { knex } = await createTenantKnex(tenant);
  if (!(await hasPermission(user as any, 'interaction', 'create', knex))) {
    return { success: false, message: 'Permission denied: Cannot create interactions' };
  }
  const threecx = await readThreecxCallLinkState(tenant, (user as any).user_id);
  if (!threecx.connected) {
    return { success: false, message: '3CX is not connected.' };
  }
  if (!threecx.extension) {
    return { success: false, message: 'Your user is not mapped to a 3CX extension.' };
  }

  const { normalizeToE164, resolveTenantPhoneCountryCode } = await import('@alga-psa/telephony');
  const defaultCountryCode = await resolveTenantPhoneCountryCode(knex, tenant);
  const destination = normalizeToE164(input.phoneNumber, { defaultCountryCode });
  if (!destination) {
    return { success: false, message: 'Enter a valid phone number before calling.' };
  }

  let notFiled = false;
  if (input.ticketId) {
    const intent = await createTelephonyCallIntent({ provider: '3cx', ticketId: input.ticketId, phoneNumber: input.phoneNumber });
    if (!intent.success && !intent.otherClient) {
      return { success: false, message: intent.error };
    }
    notFiled = !intent.success;
  }

  try {
    const ee = await import('@alga-psa/ee-threecx/lib');
    const client = await ee.createThreecxPbxClient(tenant);
    await client.xapiPost('/Users/Pbx.MakeCall', { dn: threecx.extension, destination: destination.replace(/^\+/, '') });
    return { success: true, ...(notFiled && { notFiled }) };
  } catch (error) {
    const message =
      error instanceof Error && 'body' in error && typeof (error as any).body === 'string' && (error as any).body
        ? `${error.message}: ${String((error as any).body).slice(0, 200)}`
        : error instanceof Error
          ? error.message
          : String(error);
    return { success: false, message };
  }
});

/**
 * Answers the call ringing on the caller's own mapped extension. The
 * extension in the request must be the user's; nobody answers someone
 * else's phone through the API.
 */
export const answerThreecxCall = withAuth(async (
  user,
  { tenant },
  input: { dn: string; participantId: string },
): Promise<{ success: boolean; message?: string }> => {
  if (isClientPortalUser(user)) {
    return { success: false, message: 'Forbidden' };
  }
  const threecx = await readThreecxCallLinkState(tenant, (user as any).user_id);
  if (!threecx.connected) {
    return { success: false, message: '3CX is not connected.' };
  }
  if (!threecx.extension || threecx.extension !== input.dn) {
    return { success: false, message: 'This call is not ringing on your extension.' };
  }
  try {
    const ee = await import('@alga-psa/ee-threecx/lib');
    await ee.answerThreecxCall(tenant, input);
    return { success: true };
  } catch (error) {
    const body = error instanceof Error && 'body' in error && typeof (error as any).body === 'string' ? String((error as any).body) : '';
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, message: body ? `${message}: ${body.slice(0, 200)}` : message };
  }
});

// ---------------------------------------------------------------------------
// Yeastar
// ---------------------------------------------------------------------------

export interface YeastarCardUser {
  userId: string;
  name: string;
  email: string;
}

export interface YeastarCardState {
  success: boolean;
  error?: string;
  available: boolean;
  reason?: string;
  canManage: boolean;
  status: 'not_configured' | 'active' | 'disabled' | 'error';
  autoCreateTickets: boolean;
  /** Which calls the automatic ticket is for; null means every matched call. */
  autoTicketDirections?: string[] | null;
  /** The URL the admin pastes into the PBX's Webhook Event Push. */
  webhookUrl: string;
  hasWebhookSecret: boolean;
  webhookVerifiedAt: string | null;
  pbx: import('@alga-psa/ee-yeastar/lib').YeastarPbxState;
  extensions: import('@alga-psa/ee-yeastar/lib').YeastarExtensionMapping[];
  extensionsSyncedAt: string | null;
  /** Internal users for the extension picker. */
  users: YeastarCardUser[];
}

const EMPTY_YEASTAR_PBX: import('@alga-psa/ee-yeastar/lib').YeastarPbxState = {
  baseUrl: null,
  clientId: null,
  hasClientSecret: false,
  status: 'not_configured',
  reachable: null,
  lastCheckedAt: null,
  lastError: null,
};

async function yeastarWebhookUrl(tenantSlug: string): Promise<string> {
  const { YEASTAR_ROUTE_SEGMENTS, yeastarRouteUrl } = await import('@alga-psa/ee-yeastar/lib');
  const baseUrl = (process.env.NEXT_PUBLIC_BASE_URL ?? '').trim();
  return yeastarRouteUrl(baseUrl, tenantSlug, YEASTAR_ROUTE_SEGMENTS.events);
}

/** Read model for the Yeastar settings card. */
export const getYeastarCardState = withAuth(async (user, { tenant }): Promise<YeastarCardState> => {
  const empty = (over: Partial<YeastarCardState> = {}): YeastarCardState => ({
    success: true,
    available: false,
    canManage: false,
    status: 'not_configured',
    autoCreateTickets: false,
    autoTicketDirections: null,
    webhookUrl: '',
    hasWebhookSecret: false,
    webhookVerifiedAt: null,
    pbx: EMPTY_YEASTAR_PBX,
    extensions: [],
    extensionsSyncedAt: null,
    users: [],
    ...over,
  });

  if (isClientPortalUser(user)) {
    return empty({ success: false, error: 'Forbidden' });
  }

  const canManage = await canManageTelephony(user);
  const availability = await getTelephonyProviderAvailability('yeastar', { tenantId: tenant });
  if (availability.enabled === false) {
    return empty({ canManage, available: false, reason: availability.reason });
  }

  const { buildTenantPortalSlug } = await import('@alga-psa/db');
  const ee = await import('@alga-psa/ee-yeastar/lib');
  const state = await ee.getYeastarProviderState(tenant);
  const tenantSlug = buildTenantPortalSlug(tenant);
  const users = canManage ? await listTelephonyCardUsers(tenant) : [];

  return {
    success: true,
    available: true,
    canManage,
    status: state.status,
    autoCreateTickets: state.autoCreateTickets,
    autoTicketDirections: state.autoTicketDirections ?? null,
    webhookUrl: await yeastarWebhookUrl(tenantSlug),
    hasWebhookSecret: state.hasWebhookSecret,
    webhookVerifiedAt: state.webhookVerifiedAt,
    pbx: state.pbx,
    extensions: state.extensions,
    extensionsSyncedAt: state.extensionsSyncedAt,
    users,
  };
});

type YeastarMutationResult = { success: boolean; error?: string };

/** Runs one EE Yeastar mutation behind the settings gate and folds errors into the result. */
async function runYeastarAdminMutation(
  user: unknown,
  tenant: string,
  mutate: (ee: typeof import('@alga-psa/ee-yeastar/lib')) => Promise<unknown>,
  actionId: string,
): Promise<YeastarMutationResult> {
  const gate = await requireManageableProvider(user, tenant, 'yeastar');
  if ('error' in gate) {
    return { success: false, error: gate.error };
  }
  try {
    const ee = await import('@alga-psa/ee-yeastar/lib');
    await mutate(ee);
    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The PBX client already wrote the primary line (status, errcode, excerpt)
    // for PBX failures; this one adds the action id at warn.
    const pbxFailure = error instanceof Error && error.name === 'YeastarPbxError';
    const details = {
      tenantId: tenant,
      actionId,
      status: pbxFailure ? (error as any).status : undefined,
      errcode: pbxFailure ? (error as any).errcode : undefined,
      bodyExcerpt: pbxFailure ? (error as any).body : undefined,
      error: message,
    };
    if (pbxFailure) {
      logger.warn('[Yeastar] Admin action failed', details);
    } else {
      logger.error('[Yeastar] Admin action failed', details);
    }
    return { success: false, error: message };
  }
}

export const saveYeastarPbxCredentials = withAuth(async (
  user,
  { tenant },
  input: { baseUrl: string; clientId: string; clientSecret?: string | null },
): Promise<YeastarMutationResult> =>
  runYeastarAdminMutation(user, tenant, (ee) => ee.saveYeastarPbxCredentials(tenant, input), 'saveYeastarPbxCredentials'));

export const testYeastarPbxConnection = withAuth(async (user, { tenant }): Promise<YeastarMutationResult> => {
  const result = await runYeastarAdminMutation(
    user,
    tenant,
    (ee) => ee.testYeastarPbxConnection(tenant),
    'testYeastarPbxConnection',
  );
  if (!result.success) {
    return result;
  }
  // A connected PBX is the first chance to fill the extension map; a failure
  // here is the sync's problem, not the connection test's verdict.
  await runYeastarAdminMutation(user, tenant, async (ee) => {
    const state = await ee.getYeastarProviderState(tenant);
    if (state.pbx.status === 'connected') {
      await ee.syncYeastarExtensions(tenant);
    }
  }, 'syncYeastarExtensionsAfterTest');
  return result;
});

export const clearYeastarPbxCredentials = withAuth(async (user, { tenant }): Promise<YeastarMutationResult> =>
  runYeastarAdminMutation(user, tenant, (ee) => ee.clearYeastarPbxCredentials(tenant), 'clearYeastarPbxCredentials'));

export const saveYeastarWebhookSecret = withAuth(async (
  user,
  { tenant },
  input: { webhookSecret: string },
): Promise<YeastarMutationResult> =>
  runYeastarAdminMutation(
    user,
    tenant,
    (ee) => ee.saveYeastarWebhookSecret(tenant, input.webhookSecret),
    'saveYeastarWebhookSecret',
  ));

export const syncYeastarExtensions = withAuth(async (user, { tenant }): Promise<YeastarMutationResult> =>
  runYeastarAdminMutation(user, tenant, (ee) => ee.syncYeastarExtensions(tenant), 'syncYeastarExtensions'));

export const setYeastarExtensionUser = withAuth(async (
  user,
  { tenant },
  input: { extension: string; userId: string | null },
): Promise<YeastarMutationResult> =>
  runYeastarAdminMutation(user, tenant, (ee) => ee.setYeastarExtensionUser(tenant, input), 'setYeastarExtensionUser'));

/**
 * Click-to-call through the PBX. The call always originates from the caller's
 * own mapped extension; the intent (when a ticket is given) lets the later
 * call-end event journal against that ticket.
 */
export const placeYeastarCall = withAuth(async (
  user,
  { tenant },
  input: { phoneNumber: string; ticketId?: string | null },
): Promise<{ success: boolean; message?: string; notFiled?: boolean }> => {
  if (isClientPortalUser(user)) {
    return { success: false, message: 'Forbidden' };
  }
  const { knex } = await createTenantKnex(tenant);
  if (!(await hasPermission(user as any, 'interaction', 'create', knex))) {
    return { success: false, message: 'Permission denied: Cannot create interactions' };
  }
  const yeastar = await readYeastarCallLinkState(tenant, (user as any).user_id);
  if (!yeastar.connected) {
    return { success: false, message: 'Yeastar is not connected.' };
  }
  if (!yeastar.extension) {
    return { success: false, message: 'Your user is not mapped to a Yeastar extension.' };
  }

  const { normalizeToE164, resolveTenantPhoneCountryCode } = await import('@alga-psa/telephony');
  const defaultCountryCode = await resolveTenantPhoneCountryCode(knex, tenant);
  const destination = normalizeToE164(input.phoneNumber, { defaultCountryCode });
  if (!destination) {
    return { success: false, message: 'Enter a valid phone number before calling.' };
  }

  let notFiled = false;
  if (input.ticketId) {
    const intent = await createTelephonyCallIntent({
      provider: 'yeastar',
      ticketId: input.ticketId,
      phoneNumber: input.phoneNumber,
    });
    if (!intent.success && !intent.otherClient) {
      return { success: false, message: intent.error };
    }
    notFiled = !intent.success;
  }

  try {
    const ee = await import('@alga-psa/ee-yeastar/lib');
    // Remembered before the dial so the record exists however fast the PBX
    // comes back: the call-end event reports these bare digits, and the
    // tenant's numbering plan may read them as another country's number. Every
    // dial is recorded, including this one from a contact page with no ticket.
    await ee.rememberYeastarDial(tenant, { userId: (user as any).user_id, e164: destination });
    // `call/dial` places the call as if the extension dialled it, so the callee
    // goes through the PBX outbound route, which matches digit patterns. Send
    // bare digits, like the 3CX path above: a leading `+` is not something a
    // dial plan matches by default.
    await ee.dialYeastarCall(tenant, { caller: yeastar.extension, callee: destination.replace(/^\+/, '') });
    return { success: true, ...(notFiled && { notFiled }) };
  } catch (error) {
    const message =
      error instanceof Error && 'body' in error && typeof (error as any).body === 'string' && (error as any).body
        ? `${error.message}: ${String((error as any).body).slice(0, 200)}`
        : error instanceof Error
          ? error.message
          : String(error);
    return { success: false, message };
  }
});

export interface TelephonyChatSummary {
  chatRecordId: string;
  provider: string;
  partyNumber: string | null;
  partyEmail: string | null;
  partyName: string | null;
  startedAt: string | null;
  matchStatus: string;
  candidates: Array<{ contactId?: string | null; clientId?: string | null; contactName?: string | null }>;
  preview: string;
}

/** Chats the matcher could not place, for the attribution panel. */
export const listTelephonyChats = withAuth(async (
  user,
  { tenant },
): Promise<{ success: boolean; error?: string; chats: TelephonyChatSummary[] }> => {
  const availability = await getTelephonyAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return { success: true, chats: [] };
  }
  const denied = await requireTelephonyOperator(user, 'read');
  if (denied) {
    return { success: false, error: denied, chats: [] };
  }
  const { listUnattributedChats } = await import('@alga-psa/telephony');
  const rows = await listUnattributedChats({ tenantId: tenant, limit: 50 });
  return {
    success: true,
    chats: rows.map((row: any) => ({
      chatRecordId: row.chat_record_id,
      provider: row.provider,
      partyNumber: row.party_number_e164 ?? row.party_number_raw ?? null,
      partyEmail: row.party_email ?? null,
      partyName: row.party_name ?? null,
      startedAt: toIso(row.started_at),
      matchStatus: row.match_status,
      candidates: Array.isArray(row.match_candidates) ? row.match_candidates : [],
      preview: String(row.messages ?? '').slice(0, 160),
    })),
  };
});

export const resolveTelephonyChat = withAuth(async (
  user,
  { tenant },
  input: { chatRecordId: string; contactId?: string | null; clientId?: string | null },
): Promise<{ success: boolean; error?: string; interactionId?: string | null }> => {
  const availability = await getTelephonyAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return { success: false, error: availability.message };
  }
  const denied = await requireTelephonyOperator(user, 'create');
  if (denied) {
    return { success: false, error: denied };
  }
  const { resolveChatMatch } = await import('@alga-psa/telephony');
  try {
    const outcome = await resolveChatMatch({
      tenantId: tenant,
      chatRecordId: input.chatRecordId,
      contactId: input.contactId ?? null,
      clientId: input.clientId ?? null,
      user,
    });
    if (outcome.status === 'not_found') {
      return { success: false, error: 'Chat not found.' };
    }
    return { success: true, interactionId: outcome.interactionId };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

/** Rotates the 3CX API key and returns the full new key once. */
export const rotateThreecxApiKey = withAuth(async (
  user,
  { tenant },
): Promise<{ success: boolean; error?: string; apiKey?: string }> => {
  const gate = await requireManageableProvider(user, tenant, '3cx');
  if ('error' in gate) {
    return { success: false, error: gate.error };
  }

  const ee = await import('@alga-psa/ee-threecx/lib');
  try {
    const result = await ee.rotateThreecxApiKey(tenant);
    return { success: true, apiKey: result.apiKey };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

export const resolveTelephonyCall = withAuth(async (
  user,
  { tenant },
  input: { callRecordId: string; contactId?: string | null; clientId?: string | null },
): Promise<{ success: boolean; error?: string; interactionId?: string | null }> => {
  // Resolving stamps contact/client attribution onto a call and mints an
  // interaction — dispatcher work, gated on interaction create rights rather
  // than the settings gate the provider toggles keep.
  const availability = await getTelephonyAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return { success: false, error: availability.message };
  }
  const denied = await requireTelephonyOperator(user, 'create');
  if (denied) {
    return { success: false, error: denied };
  }

  const { knex } = await createTenantKnex(tenant);
  const access = await callAccess(knex, tenant, user);
  if (!access.canReadQueue || !await access.call(input.callRecordId)) {
    return { success: false, error: 'Call not found.' };
  }
  const { resolveCallMatch } = await import('@alga-psa/telephony');
  try {
    const outcome = await resolveCallMatch({
      tenantId: tenant,
      getVoicemailTicketDefaults: async provider => {
        if (provider !== 'zoom-phone' || !(await getTelephonyProviderAvailability(provider, { tenantId: tenant })).enabled) {
          return null;
        }
        const ee = await loadEeTelephony();
        const defaults = await ee.getTeamsTicketCreationDefaults({ tenantId: tenant });
        const priorityId = defaults.boardId ? await ee.resolveDefaultPriorityIdForBoard(tenant, defaults.boardId) : null;
        return { ...defaults, priorityId };
      },
      callRecordId: input.callRecordId,
      contactId: input.contactId ?? null,
      clientId: input.clientId ?? null,
      user,
    });

    if (outcome.status === 'not_found') {
      return { success: false, error: 'Call not found.' };
    }

    return { success: true, interactionId: outcome.interactionId };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

const CALL_PARTY_MISMATCH = 'The interaction does not match this call.';
const CALL_ALREADY_LINKED = 'This call is already linked to a ticket.';

/**
 * Tickets a captured call can be filed against. Scoped to the call's current
 * client so the picker cannot cross client boundaries, and to open tickets so
 * it does not grow unbounded on long-lived tenants.
 */
export const listTelephonyLinkableTickets = withAuth(async (
  user,
  { tenant },
  input: { callRecordId: string },
): Promise<{ success: boolean; error?: string; tickets: TelephonyLinkableTicket[] }> => {
  if (!isActiveInternalMspPrincipal(user)) {
    return { success: false, error: 'Permission denied: operation not available in client portal', tickets: [] };
  }
  const availability = await getTelephonyAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return { success: false, error: availability.message, tickets: [] };
  }

  const { knex } = await createTenantKnex(tenant);
  const access = await callAccess(knex, tenant, user);
  if (!access.ticket) return { success: false, error: 'Permission denied: Cannot read tickets', tickets: [] };
  const db = tenantDb(knex, tenant);
  const record = await access.call(input.callRecordId);

  if (!record) {
    return { success: false, error: 'Call not found.', tickets: [] };
  }
  if (!record.matched_client_id) {
    return { success: false, error: 'Resolve this call to a contact or client before linking it to a ticket.', tickets: [] };
  }

  const { currentCallParty } = await import('@alga-psa/telephony/lib/callMatching');
  const party = await currentCallParty(db, record);
  if (!party) return { success: false, error: CALL_PARTY_MISMATCH, tickets: [] };

  const query = db.table('tickets as t').where('t.client_id', party.clientId);
  if (typeof access.ticket === 'function') access.ticket(query, 't');
  db.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
  query.andWhere((builder) => builder.where('s.is_closed', false).orWhereNull('s.is_closed'));
  await narrowTicketQueryToReadable(knex, await createTicketReadScope(knex, tenant, user), query);

  const rows = await query
    .select('t.ticket_id', 't.ticket_number', 't.title', 's.name as status_name')
    .orderBy('t.entered_at', 'desc')
    .limit(50);

  return {
    success: true,
    tickets: rows.map((row: any) => ({
      ticketId: row.ticket_id,
      ticketNumber: row.ticket_number ?? null,
      title: row.title ?? '',
      statusName: row.status_name ?? null,
    })),
  };
});

export const linkTelephonyCallToTicket = withAuth(async (
  user,
  { tenant },
  input: { callRecordId: string; ticketId: string },
): Promise<{ success: boolean; error?: string }> => {
  if (!isActiveInternalMspPrincipal(user)) {
    return { success: false, error: 'Permission denied: operation not available in client portal' };
  }
  const availability = await getTelephonyAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return { success: false, error: availability.message };
  }

  const { knex } = await createTenantKnex(tenant);
  if (!(await hasPermission(user as any, 'ticket', 'update', knex))) {
    return { success: false, error: 'Permission denied: Cannot update ticket' };
  }

  return withTransaction(knex, async (trx: any) => {
    const db = tenantDb(trx, tenant);
    const access = await callAccess(trx, tenant, user);
    if (!access.ticket || !(await canManageTelephony(user, trx) || await hasPermission(user, 'interaction', 'create', trx))) {
      return { success: false, error: 'Permission denied: Cannot resolve call' };
    }
    const record = await access.call(input.callRecordId, true);

    if (!record || record.ticket_id) {
      return { success: false, error: 'Call not found.' };
    }
    if (!record.interaction_id) {
      return { success: false, error: 'Resolve this call to a contact or client before linking it to a ticket.' };
    }

    let ticket;
    try {
      ticket = await authorizeTicketRecordMutation({
        trx, tenant, ticketId: input.ticketId, principal: { user }, action: 'update', requireUpdatePermission: true,
      });
    } catch (error) {
      if (error instanceof Error && (error.message === 'Ticket not found' || error.message.startsWith('Permission denied'))) {
        return { success: false, error: 'Permission denied: Cannot update ticket' };
      }
      throw error;
    }

    const lockedAccess = await callAccess(trx, tenant, user);
    if (!await lockedAccess.call(input.callRecordId)) return { success: false, error: 'Call not found.' };
    if (!(await canManageTelephony(user, trx) || await hasPermission(user, 'interaction', 'create', trx))) {
      return { success: false, error: 'Permission denied: Cannot resolve call' };
    }

    await db.table('interactions').where({ interaction_id: record.interaction_id }).forUpdate().first('interaction_id');
    const { currentCallParty } = await import('@alga-psa/telephony/lib/callMatching');
    const party = await currentCallParty(db, record);
    if (!party) return { success: false, error: CALL_PARTY_MISMATCH };
    if (party.interactionTicketId) return { success: false, error: CALL_ALREADY_LINKED };
    if (ticket.client_id !== party.clientId) {
      return { success: false, error: 'That ticket does not belong to the client this call is attributed to.' };
    }

    await db.table('interactions')
      .where({ interaction_id: record.interaction_id })
      .update({ ticket_id: input.ticketId });

    await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .update({
        ticket_id: input.ticketId,
        matched_client_id: party.clientId,
        matched_contact_id: party.contactId,
        // A hand-made link settles whatever the automatic ticket was waiting
        // for: without this the call stays 'deferred' for ever and the sweep
        // keeps re-examining a call that already has its ticket.
        auto_ticket_state: record.auto_ticket_state === 'done' ? 'done' : 'skipped',
        updated_at: trx.fn.now(),
      });

    return { success: true };
  });
});

export const createTicketFromTelephonyCall = withAuth(async (
  user,
  { tenant },
  input: { callRecordId: string; title?: string },
): Promise<{ success: boolean; error?: 'failed' | 'permission' | 'partyMismatch' | 'alreadyLinked' | 'assign' | 'board' | 'priority'; ticketId?: string; ticketNumber?: string }> => {
  const availability = await getTelephonyAvailability({ tenantId: tenant });
  if (availability.enabled === false) {
    return { success: false, error: 'failed' };
  }

  const { knex } = await createTenantKnex(tenant);
  if (!(await hasPermission(user as any, 'ticket', 'create', knex))) {
    return { success: false, error: 'permission' };
  }

  const ee = await loadEeTelephony();
  const defaults = await ee.getTeamsTicketCreationDefaults({ tenantId: tenant });
  if (!defaults.boardId || !defaults.statusId) {
    return { success: false, error: 'board' };
  }
  const priorityId = await ee.resolveDefaultPriorityIdForBoard(tenant, defaults.boardId);
  if (!priorityId) {
    return { success: false, error: 'priority' };
  }

  const { resolveCallJournal, buildCallInteractionNotes, buildCallInteractionTitle } = await import('@alga-psa/telephony');
  try {
    return await withTransaction(knex, async (trx: any) => {
      const access = await callAccess(trx, tenant, user);
      const record = await access.call(input.callRecordId, true);
      if (!record || record.ticket_id) return { success: false, error: 'failed' as const };
      if (!record.matched_client_id) return { success: false, error: 'assign' as const };
      const db = tenantDb(trx, tenant);
      const { currentCallParty } = await import('@alga-psa/telephony/lib/callMatching');
      const party = await currentCallParty(db, record);
      if (!party) return { success: false, error: 'partyMismatch' as const };
      if (party.interactionTicketId) return { success: false, error: 'alreadyLinked' as const };
      const { assertTicketCreateAllowed } = await import('@alga-psa/tickets/lib/ticketCreateAuthorization');
      await assertTicketCreateAllowed(trx, tenant, user, {
        client_id: party.clientId, contact_name_id: party.contactId,
        board_id: defaults.boardId!, entered_by: user.user_id,
      });
      const titleInput = {
        journal: await resolveCallJournal(trx, tenant, record.provider),
        direction: record.direction,
        callerNumberE164: record.caller_number_e164,
        callerNumberRaw: record.caller_number_raw,
        calleeNumberE164: record.callee_number_e164,
        calleeNumberRaw: record.callee_number_raw,
      };

      const created = await TicketModel.createTicketWithRetry(
        {
          title: input.title?.trim() || buildCallInteractionTitle(titleInput),
          description: buildCallInteractionNotes({ ...titleInput, provider: record.provider, durationSeconds: record.duration_seconds }),
          client_id: party.clientId,
          contact_id: party.contactId ?? undefined,
          board_id: defaults.boardId!,
          status_id: defaults.statusId!,
          priority_id: priorityId,
          entered_by: (user as any)?.user_id,
          source: 'telephony',
        } as any,
        tenant,
        trx,
        {},
        contactSuppressedTicketCreation(
          new WorkflowEventPublisher({ transaction: trx }),
          'manual telephony tickets never sent a client-facing new-ticket notification before TICKET_CREATED became mandatory'
        ),
        undefined,
        (user as any)?.user_id,
        3,
      );

      if (record.interaction_id) {
        await db.table('interactions')
          .where({ interaction_id: record.interaction_id })
          .update({ ticket_id: created.ticket_id });
      }
      await db.table('telephony_call_records')
        .where({ call_record_id: input.callRecordId })
        // A ticket made by hand settles any deferral, so the five-minute
        // re-check stops waking this tenant for a call that is now done.
        .update({
          ticket_id: created.ticket_id,
          matched_client_id: party.clientId,
          matched_contact_id: party.contactId,
          auto_ticket_state: 'skipped',
          updated_at: trx.fn.now(),
        });

      return { success: true, ticketId: created.ticket_id, ticketNumber: created.ticket_number };
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Permission denied')) {
      return { success: false, error: 'permission' };
    }
    logger.error('[Telephony] Failed to create ticket from call', { tenant, callRecordId: input.callRecordId, error });
    return { success: false, error: 'failed' };
  }
});

type ZoomSettings = import('@alga-psa/ee-zoom-phone').ZoomSettings;

export const getZoomPhoneCardState = withAuth(async (user, { tenant }) => {
  const gate = await requireManageableProvider(user, tenant, 'zoom-phone');
  if ('error' in gate) return null;
  const { buildTenantPortalSlug } = await import('@alga-psa/db');
  const zoom = await import('@alga-psa/ee-zoom-phone');
  const base = (process.env.NEXT_PUBLIC_BASE_URL ?? '').trim().replace(/\/$/, '');
  return {
    ...await zoom.getZoomPhoneProviderState(tenant),
    eventUrl: `${base}/api/telephony/zoom-phone/${buildTenantPortalSlug(tenant)}/events`,
  };
});

async function zoomAdminAction(
  user: unknown, tenant: string,
  run: (zoom: typeof import('@alga-psa/ee-zoom-phone')) => Promise<void>,
) {
  const gate = await requireManageableProvider(user, tenant, 'zoom-phone');
  if ('error' in gate) return { success: false, error: 'permission' };
  const zoom = await import('@alga-psa/ee-zoom-phone');
  try {
    await run(zoom);
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof zoom.ZoomError ? error.reason : 'requestFailed' };
  }
}

export const saveZoomPhoneCredentials = withAuth(async (user, { tenant }, input: ZoomSettings) =>
  zoomAdminAction(user, tenant, zoom => zoom.activateZoomPhoneProvider(tenant, input)));

export const testZoomPhoneConnection = withAuth(async (user, { tenant }, input: ZoomSettings) =>
  zoomAdminAction(user, tenant, zoom => zoom.testZoomPhoneConnection(tenant, input)));

export const setZoomPhoneVoicemailPolicy = withAuth(async (user, { tenant }, enabled: boolean) =>
  zoomAdminAction(user, tenant, zoom => zoom.setZoomVoicemailPolicy(tenant, enabled)));
