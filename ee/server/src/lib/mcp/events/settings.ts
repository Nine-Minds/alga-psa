import crypto from 'node:crypto';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '@/lib/db/db';

/** Serialises the switch and every subscription write of a tenant, so neither can miss the other. */
export async function lockTenantSubscriptions(trx: Knex.Transaction, tenant: string): Promise<void> {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`mcp-events:${tenant}`]);
}

/** Some rows hold the object as a JSON string. */
function parseSettings(settings: unknown): Record<string, any> {
  return (typeof settings === 'string' ? JSON.parse(settings) : settings) ?? {};
}

/** Stored at `tenant_settings.settings.mcp.events.enabled`; off unless it says true. */
export async function readMcpEventsEnabled(db: Knex, tenant: string): Promise<boolean> {
  const row = await tenantDb(db, tenant).table('tenant_settings').first('settings');
  return parseSettings(row?.settings).mcp?.events?.enabled === true;
}

export async function getMcpEventsSettings(tenant: string): Promise<{ enabled: boolean }> {
  return { enabled: await readMcpEventsEnabled(await getConnection(tenant), tenant) };
}

/** For the handshake, which must keep working for tool traffic when the setting cannot be read. */
export async function shouldAdvertiseEvents(tenant: string): Promise<boolean> {
  try {
    return (await getMcpEventsSettings(tenant)).enabled;
  } catch (error) {
    logger.error('[McpEvents] Could not read the tenant switch', {
      tenant,
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
    });
    return false;
  }
}

/** Turning events off pauses every MCP subscription of the tenant; turning them on resumes none. */
export async function setMcpEventsEnabled(
  tenant: string,
  enabled: boolean,
  actorUserId: string | null,
): Promise<{ enabled: boolean }> {
  const knex = await getConnection(tenant);
  await knex.transaction(async (trx) => {
    await lockTenantSubscriptions(trx, tenant);
    const db = tenantDb(trx, tenant);

    const row = await db.table('tenant_settings').forUpdate().first('settings');
    const current = parseSettings(row?.settings);
    const settings = JSON.stringify({
      ...current,
      mcp: { ...current.mcp, events: { ...current.mcp?.events, enabled } },
    });
    await db.table('tenant_settings')
      .insert({ tenant, settings })
      .onConflict('tenant')
      .merge({ settings, updated_at: new Date() });

    const paused = enabled ? 0 : await db.table('webhooks')
      .whereNot('owner_kind', 'tenant')
      // Without the automatic-pause mark a renewal cannot lift this pause.
      .where((query) => query.where('is_active', true).orWhereNotNull('auto_disabled_at'))
      .update({ is_active: false, auto_disabled_at: null, updated_at: new Date() });

    await db.table('audit_logs').insert({
      tenant,
      audit_id: crypto.randomUUID(),
      user_id: actorUserId,
      operation: 'mcp_events.switch_changed',
      table_name: 'tenant_settings',
      record_id: tenant,
      changed_data: JSON.stringify({ mcp_events_enabled: enabled }),
      details: JSON.stringify({ paused_subscriptions: paused }),
      timestamp: new Date(),
    });
  });
  return { enabled };
}
