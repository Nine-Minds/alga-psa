import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig.ts';
import { tenantDb } from '@alga-psa/db';
import { CalendarProviderService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService';
import { updateCalendarProviderImpl } from '@alga-psa/ee-calendar/lib/actions/integrations/calendarActions';

// F032: the user-facing calendar provider update writes only the app registration and target calendar.
// This drives updateCalendarProviderImpl against the real tables with the payload the Google and
// Microsoft calendar forms send, and with a vendorConfig that mixes user-writable and adapter-owned keys.
const fixture = vi.hoisted(() => ({ db: null as Knex | null, tenant: '' }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: fixture.db, tenant: fixture.tenant }),
}));

const ADAPTER_OWNED = {
  access_token: 'stored-access-token',
  refresh_token: 'stored-refresh-token',
  webhook_subscription_id: 'stored-subscription',
  webhook_verification_token: 'stored-verification-token',
  webhook_notification_url: 'https://alga.example/api/calendar/webhooks/stored',
} as const;

describe('updateCalendarProviderImpl persists user edits and leaves adapter-owned columns alone', () => {
  const tenant = uuidv4();
  const userId = uuidv4();
  const user = { user_id: userId, user_type: 'internal' };
  let db: Knex;
  const service = () => new CalendarProviderService();
  const scoped = (table: string) => tenantDb(db, tenant).table(table);
  const vendorTable = (type: 'google' | 'microsoft') =>
    type === 'google' ? 'google_calendar_provider_config' : 'microsoft_calendar_provider_config';

  async function createProvider(providerType: 'google' | 'microsoft') {
    const vendorConfig = providerType === 'google'
      ? { clientId: 'g-client', clientSecret: 'g-secret', projectId: 'g-project', redirectUri: 'https://alga.example/oauth/google', calendarId: 'primary', syncToken: 'stored-sync-token', ...ADAPTER_OWNED }
      : { clientId: 'ms-client', clientSecret: 'ms-secret', tenantId: 'ms-tenant', redirectUri: 'https://alga.example/oauth/microsoft', calendarId: 'primary',
          deltaLink: 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=stored', ...ADAPTER_OWNED };
    return service().createProvider({
      tenant, userId, providerType, providerName: `Review ${providerType}`, calendarId: 'primary',
      isActive: true, syncDirection: 'bidirectional', vendorConfig,
    });
  }

  async function snapshot(providerType: 'google' | 'microsoft', id: string) {
    const main = await scoped('calendar_providers').where({ id }).first();
    const vendor = await scoped(vendorTable(providerType)).where({ calendar_provider_id: id }).first();
    return { main, vendor };
  }

  beforeAll(async () => {
    process.env.CALENDAR_OAUTH_ENCRYPTION_KEY = 'integration-test-calendar-key';
    db = await createTestDbConnection({ recreate: false });
    fixture.db = db;
    fixture.tenant = tenant;
    await db('tenants').insert({ tenant, client_name: 'Calendar Provider User Update Test', email: `${tenant}@example.test`, created_at: new Date(), updated_at: new Date() }).onConflict('tenant').ignore();
    await scoped('users').insert({
      tenant, user_id: userId, username: `calupd-${userId.slice(0, 6)}`, email: `${userId}@example.test`,
      user_type: 'internal', hashed_password: 'not-used', created_at: new Date(), updated_at: new Date(),
    });
  });

  afterEach(async () => {
    await scoped('calendar_event_mappings').del();
    await scoped('google_calendar_provider_config').del();
    await scoped('microsoft_calendar_provider_config').del();
    await scoped('calendar_providers').del();
  });

  afterAll(async () => {
    await scoped('users').del();
    await tenantDb(db, tenant).unscoped('tenants', 'remove isolated calendar provider user-update test tenant').where({ tenant }).del();
    await db.destroy();
  });

  it.each(['google', 'microsoft'] as const)('%s form edit payload: name, calendar, direction and active flag persist; vendor row is untouched', async (providerType) => {
    const created = await createProvider(providerType);
    const before = await snapshot(providerType, created.id);

    // Exactly what GoogleCalendarProviderForm / MicrosoftCalendarProviderForm send when editing.
    const result = await updateCalendarProviderImpl(user, { tenant }, created.id, {
      providerName: 'Edited from the form',
      calendarId: 'team-calendar@example.test',
      syncDirection: 'to_external',
      isActive: false,
    });
    expect(result.success).toBe(true);

    const after = await snapshot(providerType, created.id);
    expect(after.main).toMatchObject({
      provider_name: 'Edited from the form',
      calendar_id: 'team-calendar@example.test',
      sync_direction: 'to_external',
      is_active: false,
    });
    const { updated_at: _a, ...vendorBefore } = before.vendor;
    const { updated_at: _b, ...vendorAfter } = after.vendor;
    expect(vendorAfter).toEqual(vendorBefore);
  });

  it.each(['google', 'microsoft'] as const)('%s vendorConfig edit: camelCase clientId/calendarId persist as columns; sync, webhook and token columns cannot be overwritten', async (providerType) => {
    const created = await createProvider(providerType);
    const before = await snapshot(providerType, created.id);

    const result = await updateCalendarProviderImpl(user, { tenant }, created.id, {
      vendorConfig: {
        clientId: 'edited-client-id',
        calendarId: 'edited-calendar-id',
        // Adapter-owned keys a caller must not be able to set (F032):
        accessToken: 'attacker-access', refreshToken: 'attacker-refresh',
        deltaLink: 'https://evil.example/v1.0/me/calendarView/delta', syncToken: 'attacker-sync',
        webhookSubscriptionId: 'attacker-sub', webhookVerificationToken: 'attacker-verify',
        webhookNotificationUrl: 'https://evil.example/hook',
      },
    });
    expect(result.success).toBe(true);

    const after = await snapshot(providerType, created.id);
    expect(after.vendor.client_id).toBe('edited-client-id');
    expect(after.vendor.calendar_id).toBe('edited-calendar-id');
    for (const column of ['access_token', 'refresh_token', 'webhook_subscription_id', 'webhook_verification_token', 'webhook_notification_url',
      providerType === 'google' ? 'sync_token' : 'delta_link', 'client_secret', 'redirect_uri']) {
      expect(after.vendor[column], column).toEqual(before.vendor[column]);
    }
  });

  it('refuses an update from a user who does not own the provider', async () => {
    const created = await createProvider('microsoft');
    const result = await updateCalendarProviderImpl({ user_id: uuidv4(), user_type: 'internal' }, { tenant }, created.id, { providerName: 'hijack' });
    expect(result.success).toBe(false);
    expect((await snapshot('microsoft', created.id)).main.provider_name).toBe('Review microsoft');
  });
});
