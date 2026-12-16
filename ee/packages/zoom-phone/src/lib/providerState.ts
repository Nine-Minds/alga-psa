import { createTenantKnex, tenantDb } from '@alga-psa/db';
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
  account_id: string;
  client_id: string;
  extensions: Record<string, string>;
}

async function database(tenant: string) {
  return tenantDb((await createTenantKnex(tenant)).knex, tenant);
}

export async function zoomProvider(tenant: string) {
  const row: TelephonyProviderRow | undefined = await (await database(tenant))
    .table('telephony_providers').where({ provider }).first();
  if (!row) return null;
  return { row, config: row.config as unknown as ZoomConfig };
}

export async function zoomWebhookSecret(tenant: string) {
  return (await getSecretProviderInstance()).getTenantSecret(tenant, webhookKey);
}

export async function getZoomPhoneProviderState(tenant: string) {
  const loaded = await zoomProvider(tenant);
  const secrets = loaded && await getSecretProviderInstance();
  return {
    provider,
    status: loaded?.row.status ?? 'not_configured' as const,
    accountId: loaded?.config.account_id ?? '',
    clientId: loaded?.config.client_id ?? '',
    hasClientSecret: Boolean(await secrets?.getTenantSecret(tenant, clientKey)),
    hasWebhookSecret: Boolean(await secrets?.getTenantSecret(tenant, webhookKey)),
    autoCreateTickets: loaded?.row.auto_create_tickets ?? false,
    voicemailCreateTickets: loaded?.row.voicemail_create_tickets ?? false,
    subscriptionId: null,
    subscriptionExpiresAt: null,
    lastError: null,
    lastNotificationAt: null,
    prerequisiteMet: true,
  };
}

async function resolveSettings(tenant: string, input?: ZoomSettings): Promise<ZoomSettings> {
  const loaded = await zoomProvider(tenant);
  const secrets = await getSecretProviderInstance();
  const accountId = (input?.accountId ?? loaded?.config.account_id ?? '').trim();
  const clientId = (input?.clientId ?? loaded?.config.client_id ?? '').trim();
  const same = accountId === loaded?.config.account_id && clientId === loaded?.config.client_id;
  const clientSecret = input?.clientSecret.trim() || (same && await secrets.getTenantSecret(tenant, clientKey));
  const webhookSecret = input?.webhookSecret.trim() || (same && await secrets.getTenantSecret(tenant, webhookKey));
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
  const settings = await resolveSettings(tenant, input);
  const extensions = await loadExtensions(tenant, new ZoomPhoneClient(settings));
  const secrets = await getSecretProviderInstance();
  await secrets.setTenantSecret(tenant, clientKey, settings.clientSecret);
  await secrets.setTenantSecret(tenant, webhookKey, settings.webhookSecret);
  const config: ZoomConfig = { account_id: settings.accountId, client_id: settings.clientId, extensions };
  const values = { status: 'active', config: JSON.stringify(config), updated_at: new Date() };
  await (await database(tenant)).table('telephony_providers')
    .insert({ tenant, provider, ...values }).onConflict(['tenant', 'provider']).merge(values);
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
  await update(tenant, { status: 'disabled', config: {} });
  const secrets = await getSecretProviderInstance();
  await secrets.deleteTenantSecret(tenant, clientKey);
  await secrets.deleteTenantSecret(tenant, webhookKey);
}

export const setZoomPhoneAutoCreateTickets = (tenant: string, enabled: boolean) =>
  update(tenant, { auto_create_tickets: enabled });

export const setZoomVoicemailPolicy = (tenant: string, enabled: boolean) =>
  update(tenant, { voicemail_create_tickets: enabled });
