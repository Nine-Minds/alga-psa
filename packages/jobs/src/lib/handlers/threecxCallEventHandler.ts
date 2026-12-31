import logger from '@alga-psa/core/logger';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import type { IncomingCallEventInput } from '@alga-psa/telephony/services/incomingCallPayload';
import { broadcastIncomingCallForUser } from './incomingCallBroadcast';

export const THREECX_CALL_EVENT_JOB = 'process-threecx-call-event';

export const THREECX_PROVIDER = '3cx';

export type ThreecxCallEventKind = 'ringing' | 'connected' | 'ended';

export interface ThreecxCallEvent {
  kind: ThreecxCallEventKind;
  /** Extension (DN) the call is ringing on. */
  dn: string;
  participantId: string;
  callId: string;
  partyCallerId?: string | null;
  partyCallerName?: string | null;
  partyDid?: string | null;
  directControl?: boolean;
  at: string;
}

export interface ThreecxCallEventJobData extends Record<string, unknown> {
  tenantId: string;
  event: ThreecxCallEvent;
}

type EeThreecxModule = {
  getThreecxProviderConfig: (tenantId: string, knex?: any) => Promise<{ config: any } | null>;
  userForExtension: (config: any, dn: string | null | undefined) => string | null;
};

const isEnterpriseEdition =
  (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
  (process.env.EDITION ?? '').toLowerCase() === 'enterprise' ||
  (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise';

/** 3CX's Call Control event in the provider-neutral shape the card is built from. */
export function toIncomingCallEvent(event: ThreecxCallEvent): IncomingCallEventInput {
  return {
    kind: event.kind,
    provider: THREECX_PROVIDER,
    dn: event.dn,
    participantId: event.participantId,
    callId: event.callId,
    partyCallerId: event.partyCallerId ?? null,
    partyCallerName: event.partyCallerName ?? null,
    directControl: event.directControl === true,
    at: event.at,
  };
}

export async function processThreecxCallEvent(data: ThreecxCallEventJobData): Promise<void> {
  if (!isEnterpriseEdition) {
    logger.info('[Telephony] Skipping 3CX call event outside Enterprise Edition', { tenantId: data.tenantId });
    return;
  }

  await runWithTenant(data.tenantId, async () => {
    const { knex } = await createTenantKnex(data.tenantId);
    const threecx = (await import('@alga-psa/ee-threecx/lib')) as EeThreecxModule;
    const provider = await threecx.getThreecxProviderConfig(data.tenantId, knex);
    const userId = provider ? threecx.userForExtension(provider.config, data.event.dn) : null;
    if (!userId) {
      logger.info('[Telephony] Dropping 3CX call event for unmapped extension', {
        tenantId: data.tenantId,
        dn: data.event.dn,
        kind: data.event.kind,
      });
      return;
    }

    await broadcastIncomingCallForUser({
      knex,
      tenantId: data.tenantId,
      userId,
      event: toIncomingCallEvent(data.event),
    });
  });
}
