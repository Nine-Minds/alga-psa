import { tenantDb } from '@alga-psa/db';
import type { CallDirection } from '../types';
import { formatCallNumber } from './phoneNumbers';

/** The system interaction type every captured call is filed under. */
export const CALL_INTERACTION_TYPE_NAME = 'Call';
/** The system interaction type every journaled live chat is filed under. */
export const CHAT_INTERACTION_TYPE_NAME = 'Chat';

// Providers that journal multiple elements per call opt into reconciliation.
// Keep providers that only deliver a single CDR on their existing path.
export const elementCallProviders = new Map([
  ['zoom-phone', 'Zoom Phone'],
]);

// Jobs have no request locale. Persist system-generated copy in the MSP's
// language so tickets and interactions agree regardless of the delivery order.
export async function resolveCallJournal(knex: any, tenant: string, provider: string) {
  if (!elementCallProviders.has(provider)) return undefined;
  const row = await tenantDb(knex, tenant).table('tenant_settings').first('settings');
  const { normalizeLocale } = await import('@alga-psa/core/i18n/config');
  const locale = normalizeLocale(row?.settings?.defaultLocale)
    ?? normalizeLocale(row?.settings?.mspPortal?.defaultLocale) ?? 'en';
  const { getServerTranslation } = await import('@alga-psa/ui/lib/i18n/serverOnly');
  const { t } = await getServerTranslation(locale, 'msp/clients');
  return (key: string, defaultValue: string, number?: string) =>
    t(`interactions.${key}`, { defaultValue, number, interpolation: { escapeValue: false } });
}

export interface CallTitleInput {
  journal?: Awaited<ReturnType<typeof resolveCallJournal>>;
  voicemail?: boolean;
  direction: CallDirection;
  callerNumberE164?: string | null;
  callerNumberRaw?: string | null;
  calleeNumberE164?: string | null;
  calleeNumberRaw?: string | null;
}

/** "Inbound call from +1 (555) 123-4567" — the counterparty, never our own DID. */
export function buildCallInteractionTitle(input: CallTitleInput): string {
  const counterparty = input.direction === 'outbound'
    ? formatCallNumber(input.calleeNumberE164, input.calleeNumberRaw)
    : formatCallNumber(input.callerNumberE164, input.callerNumberRaw);

  const number = counterparty === 'Unknown number' && input.journal
    ? input.journal('callJournal.unknownNumber', counterparty) : counterparty;
  const prefix = input.direction === 'outbound'
    ? 'Outbound call to'
    : input.direction === 'missed'
      ? 'Missed call from'
      : 'Inbound call from';

  const key = input.voicemail ? 'voicemailTitle' : input.direction;
  const fallback = input.voicemail ? 'Voicemail from' : prefix;
  return input.journal?.(`callJournal.${key}`, `${fallback} {{number}}`, number)
    ?? `${fallback} ${counterparty}`;
}

export function buildCallInteractionNotes(input: CallTitleInput & {
  provider: string;
  durationSeconds?: number | null;
}): string {
  if (input.journal) {
    const label = input.journal;
    const number = (e164?: string | null, raw?: string | null) =>
      e164 || raw?.trim() ? formatCallNumber(e164, raw) : label('callJournal.unknownNumber', 'Unknown number');
    const lines = [
      `${elementCallProviders.get(input.provider) ?? input.provider} · ${buildCallInteractionTitle(input)}`,
      `${label('callJournal.from', 'From')}: ${number(input.callerNumberE164, input.callerNumberRaw)}`,
      `${label('callJournal.to', 'To')}: ${number(input.calleeNumberE164, input.calleeNumberRaw)}`,
    ];
    if (typeof input.durationSeconds === 'number') {
      lines.push(`${label('callJournal.duration', 'Duration')}: ${formatDuration(input.durationSeconds)}`);
    }
    return lines.join('\n');
  }
  const lines = [
    `Provider: ${input.provider}`,
    `Direction: ${input.direction}`,
    `From: ${formatCallNumber(input.callerNumberE164, input.callerNumberRaw)}`,
    `To: ${formatCallNumber(input.calleeNumberE164, input.calleeNumberRaw)}`,
  ];

  if (typeof input.durationSeconds === 'number') {
    lines.push(`Duration: ${formatDuration(input.durationSeconds)}`);
  }

  return lines.join('\n');
}

export function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(safe / 60);
  const remainder = safe % 60;
  return `${minutes}m ${String(remainder).padStart(2, '0')}s`;
}

export async function resolveCallInteractionTypeId(knex: any, tenantId: string): Promise<string | null> {
  return resolveSystemInteractionTypeId(knex, tenantId, CALL_INTERACTION_TYPE_NAME);
}

export async function resolveChatInteractionTypeId(knex: any, tenantId: string): Promise<string | null> {
  return resolveSystemInteractionTypeId(knex, tenantId, CHAT_INTERACTION_TYPE_NAME);
}

async function resolveSystemInteractionTypeId(knex: any, tenantId: string, typeName: string): Promise<string | null> {
  const row = await tenantDb(knex, tenantId).table('system_interaction_types')
    .where({ type_name: typeName })
    .first('type_id');

  return row?.type_id ?? null;
}

/**
 * `interactions.user_id` is NOT NULL, but an ingested call has no acting user.
 * Fall back to a stable internal user (oldest active internal account) so the
 * timeline entry has an owner; a manual resolve stamps the real actor instead.
 */
export async function resolveTelephonyActorUserId(
  knex: any,
  tenantId: string,
  preferredUserId?: string | null,
): Promise<string | null> {
  if (preferredUserId) {
    return preferredUserId;
  }

  const row = await tenantDb(knex, tenantId).table('users')
    .where({ user_type: 'internal', is_inactive: false })
    .orderBy('created_at', 'asc')
    .first('user_id');

  return row?.user_id ?? null;
}
