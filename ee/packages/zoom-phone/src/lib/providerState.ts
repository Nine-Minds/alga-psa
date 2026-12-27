import { createTenantKnex, tenantDb, withTransaction, type TenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import type { TelephonyProviderRow } from '@alga-psa/telephony/types';
import { ZoomPhoneClient, type ZoomUser } from './client';
import { ZoomError, type ZoomCredentials } from './token';

const provider = 'zoom-phone';
const clientKey = 'zoom_phone_client_secret';
const webhookKey = 'zoom_phone_webhook_secret';

export interface ZoomSettings extends ZoomCredentials {
  webhookSecret: string;
}

interface ZoomConfig {
  secret_slot?: 'primary' | 'secondary';
  account_id: string;
  client_id: string;
  extensions: Record<string, string>;
}

async function database(tenant: string) {
  return tenantDb((await createTenantKnex(tenant)).knex, tenant);
}

function keys(slot: ZoomConfig['secret_slot']) {
  const suffix = slot === 'secondary' ? '_secondary' : '';
  return { client: clientKey + suffix, webhook: webhookKey + suffix };
}

// Serialize writers even on first activation, when there is no provider row.
async function withCredentialLock(tenant: string, run: (db: TenantDb, active?: ZoomConfig) => Promise<void>) {
  await withTransaction(tenant, async trx => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [provider + ':' + tenant]);
    const db = tenantDb(trx, tenant);
    const row = await db.table('telephony_providers').where({ provider, status: 'active' }).first('config');
    await run(db, row?.config as ZoomConfig | undefined);
  });
}

// Read the committed pointer again under the lock. Another save may have
// finished between the commit (or rollback) and this cleanup.
async function clearUnusedSecrets(tenant: string) {
  await withCredentialLock(tenant, async (_db, active) => {
    const secrets = await getSecretProviderInstance();
    let failed = false;
    for (const slot of ['primary', 'secondary'] as const) {
      if (active && (active.secret_slot ?? 'primary') === slot) continue;
      // Vault updates the tenant's whole secret map. Delete sequentially.
      for (const key of Object.values(keys(slot))) {
        try {
          await secrets.deleteTenantSecret(tenant, key);
        } catch {
          failed = true;
        }
      }
    }
    if (failed) throw new ZoomError('requestFailed');
  });
}

export async function zoomProvider(tenant: string) {
  const row: TelephonyProviderRow | undefined = await (await database(tenant))
    .table('telephony_providers').where({ provider }).first();
  if (!row) return null;
  return { row, config: row.config as unknown as ZoomConfig };
}

export async function zoomWebhookSecret(tenant: string) {
  const loaded = await zoomProvider(tenant);
  if (loaded?.row.status !== 'active') return undefined;
  return (await getSecretProviderInstance()).getTenantSecret(tenant, keys(loaded.config.secret_slot).webhook);
}

function providerSummary(row?: TelephonyProviderRow) {
  return {
    provider,
    status: row?.status ?? 'not_configured' as const,
    autoCreateTickets: row?.auto_create_tickets ?? false,
    autoTicketDirections: row?.auto_ticket_directions ?? null,
    subscriptionId: null,
    subscriptionExpiresAt: null,
    lastError: null,
    lastNotificationAt: null,
    prerequisiteMet: true,
  };
}

// The shared overview is also loaded by dispatchers without settings access.
export async function getZoomPhoneProviderSummary(tenant: string) {
  return providerSummary((await zoomProvider(tenant))?.row);
}

export async function getZoomPhoneProviderState(tenant: string) {
  const loaded = await zoomProvider(tenant);
  const secrets = await getSecretProviderInstance();
  const active = loaded?.row.status === 'active';
  const current = keys(loaded?.config.secret_slot);
  const present = async (key: 'client' | 'webhook') =>
    Boolean(await secrets.getTenantSecret(tenant, current[key])
      || (!active && await secrets.getTenantSecret(tenant, keys('secondary')[key])));
  return {
    ...providerSummary(loaded?.row),
    accountId: loaded?.config.account_id ?? '',
    clientId: loaded?.config.client_id ?? '',
    hasClientSecret: await present('client'),
    hasWebhookSecret: await present('webhook'),
    voicemailCreateTickets: loaded?.row.voicemail_create_tickets ?? false,
  };
}

async function resolveSettings(tenant: string, input?: ZoomSettings): Promise<ZoomSettings> {
  return settingsFromConfig(tenant, (await zoomProvider(tenant))?.config, input);
}

async function settingsFromConfig(tenant: string, config?: ZoomConfig, input?: ZoomSettings): Promise<ZoomSettings> {
  const secrets = await getSecretProviderInstance();
  const accountId = (input?.accountId ?? config?.account_id ?? '').trim();
  const clientId = (input?.clientId ?? config?.client_id ?? '').trim();
  const same = accountId === config?.account_id && clientId === config?.client_id;
  const current = keys(config?.secret_slot);
  const clientSecret = input?.clientSecret.trim() || (same && await secrets.getTenantSecret(tenant, current.client));
  const webhookSecret = input?.webhookSecret.trim() || (same && await secrets.getTenantSecret(tenant, current.webhook));
  if (!accountId || !clientId || !clientSecret || !webhookSecret) throw new ZoomError('badCredentials');
  return { accountId, clientId, clientSecret, webhookSecret };
}

export async function zoomClient(tenant: string) {
  return new ZoomPhoneClient(await resolveSettings(tenant));
}

export async function testZoomPhoneConnection(tenant: string, input: ZoomSettings) {
  await new ZoomPhoneClient(await resolveSettings(tenant, input)).testConnection();
}

export function mapExtensions(users: ZoomUser[], internal: { user_id: string; email: string }[]) {
  const emails = new Map(internal.map(user => [user.email?.trim().toLowerCase(), user.user_id]));
  const extensions: Record<string, string> = {};
  for (const user of users) {
    const id = user.email && emails.get(user.email.trim().toLowerCase());
    if (id && user.extension_number) extensions[user.extension_number] = id;
  }
  return extensions;
}

async function loadExtensions(tenant: string, client: ZoomPhoneClient) {
  const users = await client.users();
  const internal = await (await database(tenant)).table('users')
    .where({ user_type: 'internal', is_inactive: false }).select('user_id', 'email');
  return mapExtensions(users, internal);
}

export async function activateZoomPhoneProvider(tenant: string, input?: ZoomSettings) {
  const secrets = await getSecretProviderInstance();
  let settings = await resolveSettings(tenant, input);
  for (;;) {
    const extensions = await loadExtensions(tenant, new ZoomPhoneClient(settings));
    let saved = false;
    try {
      await withCredentialLock(tenant, async (db, active) => {
        // Blank fields inherit the latest committed pair. If the OAuth
        // credentials changed, validate them outside the transaction again.
        const current = await settingsFromConfig(tenant, active, input);
        if (current.accountId !== settings.accountId || current.clientId !== settings.clientId
          || current.clientSecret !== settings.clientSecret) {
          settings = current;
          return;
        }
        // Only the database commit switches readers to the new pair.
        const slot = active && active.secret_slot !== 'secondary' ? 'secondary' : 'primary';
        const next = keys(slot);
        await secrets.setTenantSecret(tenant, next.client, current.clientSecret);
        await secrets.setTenantSecret(tenant, next.webhook, current.webhookSecret);
        const config: ZoomConfig = {
          account_id: current.accountId, client_id: current.clientId, extensions, secret_slot: slot,
        };
        const values = { status: 'active', config: JSON.stringify(config), updated_at: new Date() };
        await db.table('telephony_providers')
          .insert({ tenant, provider, ...values }).onConflict(['tenant', 'provider']).merge(values);
        saved = true;
      });
    } finally {
      await clearUnusedSecrets(tenant);
    }
    if (saved) return;
  }
}

export async function refreshZoomExtensions(tenant: string) {
  const loaded = await zoomProvider(tenant);
  if (loaded?.row.status !== 'active') return;
  const extensions = await loadExtensions(tenant, await zoomClient(tenant));
  await (await database(tenant)).table('telephony_providers')
    .where({ provider, status: 'active', updated_at: loaded.row.updated_at })
    .update({ config: JSON.stringify({ ...loaded.config, extensions }), updated_at: new Date() });
}

async function update(tenant: string, values: Partial<TelephonyProviderRow>) {
  await (await database(tenant)).table('telephony_providers').where({ provider })
    .update({ ...values, updated_at: new Date() });
}

export async function deactivateZoomPhoneProvider(tenant: string) {
  await withCredentialLock(tenant, async db => {
    await db.table('telephony_providers').where({ provider })
      .update({ status: 'disabled', config: {}, updated_at: new Date() });
  });
  await clearUnusedSecrets(tenant);
}

export const setZoomPhoneAutoCreateTickets = (tenant: string, enabled: boolean) =>
  update(tenant, { auto_create_tickets: enabled });

export async function setZoomPhoneAutoTicketDirections(tenant: string, directions: string[] | null) {
  await (await database(tenant)).table('telephony_providers').where({ provider })
    .update({ auto_ticket_directions: directions === null ? null : JSON.stringify(directions), updated_at: new Date() });
}

export const setZoomVoicemailPolicy = (tenant: string, enabled: boolean) =>
  update(tenant, { voicemail_create_tickets: enabled });
