import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { YEASTAR_PROVIDER, type YeastarExtensionMapping } from './extensionMap';

export type YeastarPbxStatus = 'not_configured' | 'connected' | 'error';

/**
 * PBX Open API connection. The client secret and the webhook signing secret
 * both live in the tenant secret store; the config carries only their names.
 */
export interface YeastarPbxConfig {
  baseUrl: string | null;
  clientId: string | null;
  clientSecretRef: string | null;
  status: YeastarPbxStatus;
  /**
   * Whether the PBX answered the last probe at all: false means AlgaPSA could
   * not reach the address, which is a different fix for the admin than
   * credentials the PBX refused. Null before the first test.
   */
  reachable: boolean | null;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface YeastarProviderConfig {
  pbx: YeastarPbxConfig;
  webhookSecretRef: string | null;
  /** Stamped when the PBX's Webhook Event Push test reaches us with a valid signature. */
  webhookVerifiedAt: string | null;
  extensions: YeastarExtensionMapping[];
  extensionsSyncedAt: string | null;
}

/** What the settings card sees of the PBX connection: never the secret. */
export interface YeastarPbxState extends Omit<YeastarPbxConfig, 'clientSecretRef'> {
  hasClientSecret: boolean;
}

export interface YeastarProviderState {
  provider: string;
  status: 'not_configured' | 'active' | 'disabled' | 'error';
  autoCreateTickets: boolean;
  /**
   * Which kinds of call the automatic ticket is for
   * ('answered_incoming' | 'missed' | 'outgoing'). null means every matched
   * call, which is what the toggle alone has always meant.
   */
  autoTicketDirections: string[] | null;
  pbx: YeastarPbxState;
  hasWebhookSecret: boolean;
  webhookVerifiedAt: string | null;
  extensions: YeastarExtensionMapping[];
  extensionsSyncedAt: string | null;
}

export const YEASTAR_PBX_SECRET_NAME = 'yeastar-pbx-client-secret';
export const YEASTAR_WEBHOOK_SECRET_NAME = 'yeastar-webhook-signing-secret';

/** How stale the extension map may get before the webhook asks for a refresh. */
export const YEASTAR_EXTENSION_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function defaultYeastarPbxConfig(): YeastarPbxConfig {
  return {
    baseUrl: null,
    clientId: null,
    clientSecretRef: null,
    status: 'not_configured',
    reachable: null,
    lastCheckedAt: null,
    lastError: null,
  };
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parsePbx(raw: unknown): YeastarPbxConfig {
  const value = obj(raw);
  const status = value.status;
  return {
    baseUrl: str(value.baseUrl),
    clientId: str(value.clientId),
    clientSecretRef: str(value.clientSecretRef),
    status: status === 'connected' || status === 'error' ? status : 'not_configured',
    reachable: typeof value.reachable === 'boolean' ? value.reachable : null,
    lastCheckedAt: str(value.lastCheckedAt),
    lastError: str(value.lastError),
  };
}

function parseExtensions(raw: unknown): YeastarExtensionMapping[] {
  if (!Array.isArray(raw)) return [];
  const out: YeastarExtensionMapping[] = [];
  for (const item of raw) {
    const value = obj(item);
    const extension = str(value.extension)?.trim();
    if (!extension) continue;
    const mappedBy = value.mappedBy === 'auto' || value.mappedBy === 'manual' ? value.mappedBy : null;
    out.push({
      extension,
      pbxDisplayName: str(value.pbxDisplayName) ?? '',
      pbxEmail: str(value.pbxEmail) ?? '',
      userId: str(value.userId),
      mappedBy: value.userId ? mappedBy : null,
    });
  }
  return out;
}

/**
 * Tolerant config read: a row whose `config` is malformed, hand-edited or
 * written by an older build reads as defaults for every missing section
 * instead of throwing, so the settings surface never breaks on a bad row.
 */
export function parseYeastarConfig(raw: unknown): YeastarProviderConfig {
  const value = typeof raw === 'string' ? safeJsonParse(raw) : obj(raw);
  return {
    pbx: parsePbx(value.pbx),
    webhookSecretRef: str(value.webhookSecretRef),
    webhookVerifiedAt: str(value.webhookVerifiedAt),
    extensions: parseExtensions(value.extensions),
    extensionsSyncedAt: str(value.extensionsSyncedAt),
  };
}

export function toYeastarPbxState(pbx: YeastarPbxConfig): YeastarPbxState {
  const { clientSecretRef, ...rest } = pbx;
  return { ...rest, hasClientSecret: Boolean(clientSecretRef) };
}

function toState(row: any): YeastarProviderState {
  const config = parseYeastarConfig(row?.config);
  return {
    provider: YEASTAR_PROVIDER,
    status: row ? ((row.status as YeastarProviderState['status']) ?? 'not_configured') : 'not_configured',
    autoCreateTickets: Boolean(row?.auto_create_tickets),
    autoTicketDirections: parseAutoTicketDirections(row?.auto_ticket_directions),
    pbx: toYeastarPbxState(config.pbx),
    hasWebhookSecret: Boolean(config.webhookSecretRef),
    webhookVerifiedAt: config.webhookVerifiedAt,
    extensions: config.extensions,
    extensionsSyncedAt: config.extensionsSyncedAt,
  };
}

async function readRow(knex: any, tenantId: string): Promise<any> {
  return tenantDb(knex, tenantId)
    .table('telephony_providers')
    .where({ provider: YEASTAR_PROVIDER })
    .first();
}

export async function getYeastarProviderState(tenantId: string): Promise<YeastarProviderState> {
  const { knex } = await createTenantKnex(tenantId);
  return toState(await readRow(knex, tenantId));
}

/** Parsed config for the tenant's yeastar row, or null when there is no row. */
export async function getYeastarProviderConfig(
  tenantId: string,
  knex?: any,
): Promise<{ row: any; config: YeastarProviderConfig } | null> {
  const conn = knex ?? (await createTenantKnex(tenantId)).knex;
  const row = await readRow(conn, tenantId);
  if (!row) return null;
  return { row, config: parseYeastarConfig(row.config) };
}

/**
 * Read-modify-write on the yeastar row's config. Every writer goes through
 * here so no section can be dropped by a writer that only knows its own keys.
 */
export async function updateYeastarConfig(
  tenantId: string,
  mutate: (config: YeastarProviderConfig) => YeastarProviderConfig,
  knex?: any,
): Promise<YeastarProviderConfig> {
  const conn = knex ?? (await createTenantKnex(tenantId)).knex;
  const existing = await readRow(conn, tenantId);
  if (!existing) {
    throw new Error('The Yeastar provider is not configured for this tenant.');
  }
  const next = mutate(parseYeastarConfig(existing.config));
  await tenantDb(conn, tenantId)
    .table('telephony_providers')
    .where({ provider_id: existing.provider_id })
    .update({ config: JSON.stringify(next), updated_at: conn.fn.now() });
  return next;
}

export async function activateYeastarProvider(tenantId: string): Promise<YeastarProviderState> {
  const { knex } = await createTenantKnex(tenantId);
  const db = tenantDb(knex, tenantId);
  const existing = await readRow(knex, tenantId);

  if (existing) {
    await db
      .table('telephony_providers')
      .where({ provider_id: existing.provider_id })
      .update({ status: 'active', last_error: null, updated_at: knex.fn.now() });
  } else {
    await db.table('telephony_providers').insert({
      tenant: tenantId,
      provider: YEASTAR_PROVIDER,
      status: 'active',
      config: JSON.stringify(parseYeastarConfig({})),
      created_at: knex.fn.now(),
      updated_at: knex.fn.now(),
    } as any);
  }

  return toState(await readRow(knex, tenantId));
}

export async function deactivateYeastarProvider(tenantId: string): Promise<YeastarProviderState> {
  const { knex } = await createTenantKnex(tenantId);
  await tenantDb(knex, tenantId)
    .table('telephony_providers')
    .where({ provider: YEASTAR_PROVIDER })
    .update({ status: 'disabled', updated_at: knex.fn.now() });

  return getYeastarProviderState(tenantId);
}

/**
 * Tolerant read of the per-kind policy: anything that is not an array of the
 * kinds we know reads as null, which is "every matched call" — the behaviour
 * every tenant had before the checkboxes existed.
 */
export function parseAutoTicketDirections(raw: unknown): string[] | null {
  const value = typeof raw === 'string' ? safeParseJson(raw) : raw;
  if (!Array.isArray(value)) return null;
  const known = ['answered_incoming', 'missed', 'outgoing'];
  return value.filter((entry): entry is string => typeof entry === 'string' && known.includes(entry));
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function setYeastarAutoTicketDirections(
  tenantId: string,
  directions: string[] | null,
): Promise<YeastarProviderState> {
  const { knex } = await createTenantKnex(tenantId);
  await tenantDb(knex, tenantId)
    .table('telephony_providers')
    .where({ provider: YEASTAR_PROVIDER })
    .update({
      auto_ticket_directions: directions === null ? null : JSON.stringify(parseAutoTicketDirections(directions) ?? []),
      updated_at: knex.fn.now(),
    });

  return getYeastarProviderState(tenantId);
}

export async function setYeastarAutoCreateTickets(
  tenantId: string,
  autoCreateTickets: boolean,
): Promise<YeastarProviderState> {
  const { knex } = await createTenantKnex(tenantId);
  await tenantDb(knex, tenantId)
    .table('telephony_providers')
    .where({ provider: YEASTAR_PROVIDER })
    .update({ auto_create_tickets: autoCreateTickets, updated_at: knex.fn.now() });

  return getYeastarProviderState(tenantId);
}

/** Records that a signed Webhook Event Push test reached us. */
export async function markYeastarWebhookVerified(tenantId: string, knex?: any): Promise<void> {
  await updateYeastarConfig(
    tenantId,
    (config) => ({ ...config, webhookVerifiedAt: new Date().toISOString() }),
    knex,
  );
}

/** True when the extension map has never synced or is older than a day. */
export function isYeastarExtensionSyncDue(
  config: Pick<YeastarProviderConfig, 'extensionsSyncedAt'>,
  now: Date = new Date(),
): boolean {
  if (!config.extensionsSyncedAt) return true;
  const syncedAt = new Date(config.extensionsSyncedAt).getTime();
  if (Number.isNaN(syncedAt)) return true;
  return now.getTime() - syncedAt >= YEASTAR_EXTENSION_REFRESH_INTERVAL_MS;
}
