import logger from '@alga-psa/core/logger';
import { stripExtension, toDigits } from '@alga-psa/telephony/lib/phoneNumbers';
import type { CanonicalCallRecord } from '@alga-psa/telephony/types';
import { getYeastarSharedStore, yeastarKeyPrefix, type YeastarTokenStore } from './pbx/token';

/**
 * What AlgaPSA dialled, remembered long enough for the call-end event to
 * collect it.
 *
 * `call/dial` takes bare digits because the PBX outbound route matches digit
 * patterns, so the 30012 event comes back with those same digits and no
 * country context. Reading them against the tenant's own numbering plan is a
 * guess that can be confidently wrong — "15552468135" is a possible German
 * mobile — and AlgaPSA does not have to guess: it knows the E.164 it dialled.
 *
 * Every dial is recorded, including one from a contact page, which mints no
 * ticket intent; attribution then works off the right number whether or not
 * there is a ticket behind the call.
 */

/**
 * Matches the two-hour life of a ticket intent (see createTelephonyCallIntent),
 * so the two agree on what "within the attribution window" means.
 */
export const YEASTAR_DIAL_MEMORY_TTL_SECONDS = 2 * 60 * 60;

/** Per tenant, per user, per exact digit string: no cross-user borrowing. */
export function yeastarDialKey(tenantId: string, userId: string, digits: string): string {
  return `${yeastarKeyPrefix()}yeastar:dial:${tenantId}:${userId}:${digits}`;
}

function dialDigits(value: string | null | undefined): string {
  return typeof value === 'string' ? toDigits(stripExtension(value)) : '';
}

export interface RememberYeastarDialInput {
  /** The Alga user id, which is also the organizer the 30012 mapper resolves. */
  userId: string;
  /** The E.164 we dialled, before the `+` is stripped for the PBX. */
  e164: string;
}

/**
 * Records one dial. A store outage must never fail the call the user just
 * placed, so this only ever warns: without the entry, attribution falls back
 * to the tenant-country reading.
 */
export async function rememberYeastarDial(
  tenantId: string,
  input: RememberYeastarDialInput,
  store?: YeastarTokenStore,
): Promise<void> {
  const digits = dialDigits(input.e164);
  if (!tenantId || !input.userId || !digits) return;
  try {
    const target = store ?? (await getYeastarSharedStore());
    await target.setWithTtl(
      yeastarDialKey(tenantId, input.userId, digits),
      input.e164,
      YEASTAR_DIAL_MEMORY_TTL_SECONDS,
    );
  } catch (error) {
    logger.warn('[Yeastar] Could not record the dialled number for call attribution', {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The E.164 this user dialled for these digits, if they did so recently. */
export async function recallYeastarDial(
  tenantId: string,
  userId: string | null | undefined,
  dialed: string | null | undefined,
  store?: YeastarTokenStore,
): Promise<string | null> {
  const digits = dialDigits(dialed);
  if (!tenantId || !userId || !digits) return null;
  try {
    const target = store ?? (await getYeastarSharedStore());
    return await target.get(yeastarDialKey(tenantId, userId, digits));
  } catch (error) {
    logger.warn('[Yeastar] Could not read the dial memory; falling back to the tenant numbering plan', {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Replaces the callee's E.164 with the number we dialled, when this call is
 * one of ours. Applied before the canonical call is enqueued rather than in
 * the job: the memory is short-lived, while a job can be retried for hours.
 *
 * The entry is left to expire on its own, so a PBX redelivery of the same
 * call-end event still resolves the same way.
 */
export async function applyYeastarDialedNumber(
  tenantId: string,
  record: CanonicalCallRecord,
  store?: YeastarTokenStore,
): Promise<CanonicalCallRecord> {
  if (record.direction !== 'outbound' || !record.organizerUserId || !record.calleeNumber) {
    return record;
  }
  const dialed = await recallYeastarDial(tenantId, record.organizerUserId, record.calleeNumber.raw, store);
  if (!dialed || dialed === record.calleeNumber.e164) {
    return record;
  }
  return { ...record, calleeNumber: { ...record.calleeNumber, e164: dialed } };
}
