import logger from '@alga-psa/core/logger';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { broadcastTelephonyIncomingCall } from '@alga-psa/notifications/realtime/internalNotificationBroadcaster';
import type { CallMatchResult } from '@alga-psa/telephony/types';
import {
  buildIncomingCallPayload,
  createIncomingCallLookups,
  type ThreecxCallEvent,
} from './threecxCallEventHandler';

export const YEASTAR_CALL_EVENT_JOB = 'process-yeastar-call-event';
export const YEASTAR_EXTENSION_REFRESH_JOB = 'refresh-yeastar-extensions';

export interface YeastarCallEvent {
  kind: 'ringing' | 'connected' | 'ended';
  /** The PBX extension the call is on. */
  extension: string;
  callId: string;
  callerNumber?: string | null;
  callerName?: string | null;
  at: string;
}

export interface YeastarCallEventJobData extends Record<string, unknown> {
  tenantId: string;
  event: YeastarCallEvent;
}

export interface YeastarExtensionRefreshJobData extends Record<string, unknown> {
  tenantId: string;
}

type EeYeastarModule = {
  getYeastarProviderConfig: (tenantId: string, knex?: any) => Promise<{ config: any } | null>;
  userForExtension: (config: any, extension: string | null | undefined) => string | null;
  syncYeastarExtensions: (tenantId: string) => Promise<unknown>;
};

type TelephonyModule = {
  matchCallParty: (input: {
    knex: any;
    tenantId: string;
    phoneNumber: string | null | undefined;
    defaultCountryCode?: string | null;
  }) => Promise<CallMatchResult>;
  resolveTenantPhoneCountryCode: (knex: any, tenantId: string) => Promise<string | null>;
};

const isEnterpriseEdition =
  (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
  (process.env.EDITION ?? '').toLowerCase() === 'enterprise' ||
  (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise';

/**
 * The 30011 event carries no participant id, so the call id identifies the
 * card on both the ring and the close; the extension stands in for the DN the
 * 3CX payload builder expects, and direct control is never offered because
 * Yeastar has no answer-on-behalf API.
 */
function toIncomingCallEvent(event: YeastarCallEvent): ThreecxCallEvent {
  return {
    kind: event.kind,
    dn: event.extension,
    participantId: event.callId,
    callId: event.callId,
    partyCallerId: event.callerNumber ?? null,
    partyCallerName: event.callerName ?? null,
    directControl: false,
    at: event.at,
  };
}

/**
 * Ring-time incoming-call card for the Alga user whose Yeastar extension is
 * ringing. An unmapped extension drops silently: the call still journals from
 * the 30012 event, there is simply nobody to show a card to.
 */
export async function processYeastarCallEvent(data: YeastarCallEventJobData): Promise<void> {
  if (!isEnterpriseEdition) {
    logger.info('[Telephony] Skipping Yeastar call event outside Enterprise Edition', { tenantId: data.tenantId });
    return;
  }

  await runWithTenant(data.tenantId, async () => {
    const { knex } = await createTenantKnex(data.tenantId);
    const yeastar = (await import('@alga-psa/ee-yeastar/lib')) as EeYeastarModule;
    const provider = await yeastar.getYeastarProviderConfig(data.tenantId, knex);
    const userId = provider ? yeastar.userForExtension(provider.config, data.event.extension) : null;
    if (!userId) {
      logger.info('[Telephony] Dropping Yeastar call event for unmapped extension', {
        tenantId: data.tenantId,
        extension: data.event.extension,
        kind: data.event.kind,
      });
      return;
    }

    const telephony = (await import('@alga-psa/telephony')) as TelephonyModule;
    const defaultCountryCode =
      data.event.kind === 'ringing' ? await telephony.resolveTenantPhoneCountryCode(knex, data.tenantId) : null;
    const lookups = createIncomingCallLookups({
      knex,
      tenantId: data.tenantId,
      defaultCountryCode,
      matchCallParty: telephony.matchCallParty,
    });
    const message = await buildIncomingCallPayload(toIncomingCallEvent(data.event), lookups, defaultCountryCode);

    await broadcastTelephonyIncomingCall(data.tenantId, userId, {
      event: message.event,
      call: message.call as unknown as Record<string, unknown>,
    });
  });
}

/**
 * Daily extension-map refresh, enqueued by the webhook when the stored map is
 * over a day old. Keeping it a job (rather than a schedule) means a tenant
 * with no Yeastar traffic never costs anything.
 */
export async function refreshYeastarExtensions(data: YeastarExtensionRefreshJobData): Promise<void> {
  if (!isEnterpriseEdition) {
    return;
  }
  await runWithTenant(data.tenantId, async () => {
    const yeastar = (await import('@alga-psa/ee-yeastar/lib')) as EeYeastarModule;
    await yeastar.syncYeastarExtensions(data.tenantId);
    logger.info('[Telephony] Yeastar extension map refreshed', { tenantId: data.tenantId });
  });
}
