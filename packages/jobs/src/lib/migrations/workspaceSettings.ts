import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { mapJsonReferences, nativeJsonDocument } from './workspaceJsonReferences';
import type { ApplierContext } from './apply/context';

/** The parts of `tenant_settings.settings` that say how a tenant looks and works. */
const CARRIED = ['timezone', 'defaultLocale', 'enabledLocales', 'clientPortal', 'mspPortal', 'branding', 'theme', 'emailBranding', 'supportEmail', 'supportPhone',
  'supportContactDisplay', 'dashboardWelcome', 'userInvitations', 'billing', 'inventory', 'experimentalFeatures'] as const;
/**
 * Sign-in rules, connections and what they remember, answers given during setup, and consent to analytics: each is made at the
 * destination. `ticketing` is an older copy of the ticket display settings, which travel on their own.
 */
const LEFT_BEHIND = ['sso', 'qbo', 'qboAutomatedSalesTax', 'xero', 'xeroCsv', 'quickbooksDesktop', 'accountingSync', 'mcp', 'analytics', 'onboarding', 'ticketing'] as const;
/** Settings nobody has decided about yet; the export says so when a tenant has one. */
export const UNDECIDED_TENANT_SETTINGS = `jsonb_strip_nulls(settings::jsonb ${[...CARRIED, ...LEFT_BEHIND].map(key => `- '${key}'`).join(' ')}) not in ('{}'::jsonb, 'null'::jsonb)`;

type Document = Record<string, any>;
type Stored = { settings?: Document | null; ticket_display_settings?: Document | null } | undefined;
const nonEmpty = (document: Document | null | undefined) => document && Object.keys(document).length ? document : null;

/** What a package carries of a tenant's settings row. */
export function packagedTenantSettings(stored: Stored, workspaceId: (entity: string, id: unknown) => string): { settings: string | null; ticket_display: string | null } {
  const settings = stored?.settings ?? {};
  const carried = Object.fromEntries(CARRIED.filter(key => settings[key] != null).map(key => [key, settings[key]]));
  // The palette the last restyling of email templates wrote; the templates have their own place.
  if (carried.emailBranding) carried.emailBranding = { ...carried.emailBranding, appliedAt: undefined, appliedPalette: undefined };
  const document = (column: string, value: Document | null) => value && JSON.stringify(mapJsonReferences(column, value, workspaceId));
  return { settings: document('settings', nonEmpty(carried)), ticket_display: document('ticket_display', nonEmpty(stored?.ticket_display_settings) ?? nonEmpty(settings.ticketing?.display)) };
}

async function restored(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>) {
  const read = async (column: string) => payload[column] == null ? {} : await nativeJsonDocument(trx, context, column, payload[column]) as Document;
  return { settings: await read('settings'), ticketDisplay: await read('ticket_display') };
}

/** Packaged settings replace the same ones here; any other setting of this tenant stays. */
export async function restoreTenantSettings(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<void> {
  const { settings, ticketDisplay } = await restored(trx, context, payload);
  if (!nonEmpty(settings) && !nonEmpty(ticketDisplay)) return;
  const own = tenantDb(trx, context.tenant);
  const existing: Stored = await own.table('tenant_settings').forUpdate().first('settings', 'ticket_display_settings');
  const values = { settings: JSON.stringify({ ...existing?.settings, ...settings }), ticket_display_settings: JSON.stringify({ ...existing?.ticket_display_settings, ...ticketDisplay }) };
  await own.table('tenant_settings').insert({ tenant: context.tenant, ...values }).onConflict('tenant').merge(values);
}

export async function assertTenantSettings(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<void> {
  const { settings, ticketDisplay } = await restored(trx, context, payload);
  const stored: Stored = await tenantDb(trx, context.tenant).table('tenant_settings').first('settings', 'ticket_display_settings');
  for (const [expected, actual] of [[settings, stored?.settings], [ticketDisplay, stored?.ticket_display_settings]]) {
    for (const [key, value] of Object.entries(expected ?? {})) if (!isDeepStrictEqual(actual?.[key], value)) throw new Error(`Tenant setting mismatch for ${key}`);
  }
}
