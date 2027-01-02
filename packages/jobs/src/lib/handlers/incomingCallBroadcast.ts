import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { broadcastTelephonyIncomingCall } from '@alga-psa/notifications/realtime/internalNotificationBroadcaster';
import type { IncomingCallEventInput } from '@alga-psa/telephony/services/incomingCallPayload';

type TelephonyModule = {
  buildIncomingCallPayload: typeof import('@alga-psa/telephony/services/incomingCallPayload').buildIncomingCallPayload;
  createIncomingCallLookups: typeof import('@alga-psa/telephony/services/incomingCallPayload').createIncomingCallLookups;
  matchCallParty: (input: {
    knex: any;
    tenantId: string;
    phoneNumber: string | null | undefined;
    defaultCountryCode?: string | null;
  }) => Promise<any>;
  resolveTenantPhoneCountryCode: (knex: any, tenantId: string) => Promise<string | null>;
};

/**
 * One provider-neutral path from a PBX event to the agent's card: resolve the
 * agent's own client access, build the payload inside it, broadcast.
 *
 * The access step is why this is shared rather than per adapter. The card is
 * built on the server for one named user and pushed to them, so a contact,
 * client or ticket their rules hide must never reach the broadcast — there is
 * no later render-time check to save us.
 */
export async function broadcastIncomingCallForUser(params: {
  knex: any;
  tenantId: string;
  userId: string;
  event: IncomingCallEventInput;
  recipientLookups?: (params: Parameters<TelephonyModule['createIncomingCallLookups']>[0], userId: string) =>
    Promise<ReturnType<TelephonyModule['createIncomingCallLookups']> | null>;
}): Promise<void> {
  const { knex, tenantId, userId, event } = params;
  const telephony = (await import('@alga-psa/telephony')) as unknown as TelephonyModule;
  const payloadModule = (await import(
    '@alga-psa/telephony/services/incomingCallPayload'
  )) as typeof import('@alga-psa/telephony/services/incomingCallPayload');

  const defaultCountryCode =
    event.kind === 'ringing' ? await telephony.resolveTenantPhoneCountryCode(knex, tenantId) : null;

  const customLookups = event.kind === 'ringing' ? params.recipientLookups : undefined;
  const scope = event.kind === 'ringing' && !customLookups ? await readableScopeForAgent(knex, tenantId, userId) : null;

  const lookupParams = {
    knex,
    tenantId,
    defaultCountryCode,
    matchCallParty: telephony.matchCallParty,
    readableClientIds: scope?.clientIds ?? null,
    readableBoardIds: scope?.boardIds ?? null,
  };
  const lookups = customLookups
    ? await customLookups(lookupParams, userId)
    : payloadModule.createIncomingCallLookups(lookupParams);
  if (!lookups) return;
  const message = await payloadModule.buildIncomingCallPayload(event, lookups, defaultCountryCode);

  await broadcastTelephonyIncomingCall(tenantId, userId, {
    event: message.event,
    call: message.call as unknown as Record<string, unknown>,
  });
}

/**
 * The clients and boards the ringing agent may read. A tenant with no
 * published bundle assignment answers "unrestricted" from one cached probe, so
 * the common case costs nothing.
 */
async function readableScopeForAgent(
  knex: any,
  tenantId: string,
  userId: string,
): Promise<{ clientIds: string[] | null; boardIds: string[] | null } | null> {
  const user = await tenantDb(knex, tenantId)
    .table('users')
    .where({ user_id: userId })
    .first('user_id', 'user_type', 'client_id');
  if (!user) return { clientIds: [], boardIds: [] };

  try {
    const { resolveReadableScope } = await import('@alga-psa/authorization');
    const scope = await resolveReadableScope(knex, {
      tenant: tenantId,
      user,
      clientResources: ['contact', 'client', 'ticket', 'interaction'],
      boardResource: 'ticket',
    });
    // The card shows contacts, clients, tickets and interactions together, so
    // the narrowest of those sets is what it may name.
    const sets = Object.values(scope.clientIdsByResource).filter((ids): ids is string[] => ids !== null);
    const clientIds = sets.length === 0
      ? null
      : sets.reduce((narrowest, ids) => (ids.length < narrowest.length ? ids : narrowest), sets[0]);
    return { clientIds, boardIds: scope.boardIds };
  } catch (error) {
    // Fail closed on the caller's context, never on the call: an unknown scope
    // shows the number without naming anyone.
    logger.warn('[Telephony] Could not resolve the agent read scope for the call card', {
      tenantId,
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { clientIds: [], boardIds: [] };
  }
}
