// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import axios, { type InternalAxiosRequestConfig } from 'axios';
import { tenantDb } from '@alga-psa/db';
import { CalendarWebhookMaintenanceService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarWebhookMaintenanceService';
import { CalendarProviderService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService';
import { MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING } from '@alga-psa/shared/services/email/microsoftOAuthErrors';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

let db: Knex;
const tenant = randomUUID();

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: db, tenant }),
  getAdminConnection: async () => db,
}));

vi.mock('@alga-psa/ee-calendar/lib/microsoftConsumerProfileResolution', () => ({
  resolveMicrosoftConsumerProfileConfig: async () => ({
    status: 'ready',
    clientId: 'calendar-fixture-id',
    clientSecret: 'calendar-fixture-secret',
    microsoftTenantId: null,
  }),
}));

describe('Microsoft calendar refresh provider status on webhook renewal', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ recreate: false });
    await tenantDb(db, tenant).unscoped('tenants', 'calendar refresh status tenant fixture')
      .insert({ tenant, client_name: 'Calendar refresh test', email: 'calendar-refresh@example.test' });
  }, 180_000);

  afterAll(async () => {
    if (!db) return;
    await tenantDb(db, tenant).table('calendar_provider_health').delete();
    await tenantDb(db, tenant).table('microsoft_calendar_provider_config').delete();
    await tenantDb(db, tenant).table('calendar_providers').delete();
    await tenantDb(db, tenant).unscoped('tenants', 'calendar refresh status tenant cleanup').where({ tenant }).delete();
    await db.destroy();
  });

  it.each([undefined, MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING])(
    'publishes safe guidance at the failure threshold and clears it after refresh, initial warning %s',
    async warning => {
      const id = randomUUID();
      const scoped = tenantDb(db, tenant);
      await scoped.table('calendar_providers').insert({
        id, tenant, provider_name: 'Outlook',
        provider_type: 'microsoft', is_active: true, status: 'connected',
        calendar_id: id, sync_direction: 'bidirectional', error_message: warning ?? null,
      });
      await scoped.table('microsoft_calendar_provider_config').insert({
        tenant, calendar_provider_id: id, calendar_id: id,
        client_id: 'calendar-fixture-id', client_secret: 'calendar-fixture-secret', tenant_id: 'common',
        access_token: 'expired-calendar-token', refresh_token: 'calendar-fixture-refresh',
        token_expires_at: new Date(0), webhook_subscription_id: 'calendar-fixture-subscription',
        webhook_expires_at: new Date(0), redirect_uri: 'https://fixture.example.test/calendar',
      });

      const fixtureGraphExpiry = new Date(Date.now() + 3600000).toISOString();
      const graphRequest = vi.fn(async (request: InternalAxiosRequestConfig) => ({
        status: 200, statusText: 'OK', headers: {}, config: request,
        data: { expirationDateTime: fixtureGraphExpiry },
      }));
      const create = axios.create.bind(axios);
      const createClient = vi.spyOn(axios, 'create').mockImplementation(config =>
        create({ ...config, adapter: graphRequest })
      );
      const failure = {
        response: { status: 401, data: {
          error: 'invalid_client', error_codes: [7000222], error_description: 'a-private-calendar-description',
        } },
        config: { data: 'client_secret=calendar-fixture-secret' },
      };
      const tokenPost = vi.spyOn(axios, 'post').mockRejectedValue(failure);
      vi.stubEnv('CALENDAR_OAUTH_ENCRYPTION_KEY', 'calendar-test-encryption-key');
      const maintenance = new CalendarWebhookMaintenanceService();
      const runRenewal = () => maintenance.renewMicrosoftWebhooks({ tenantId: tenant, providerId: id });
      const readStatus = () => scoped.table('calendar_providers').where({ id }).first('status', 'error_message');
      const readHealth = () => scoped.table('calendar_provider_health').where({ calendar_provider_id: id }).first();
      try {
        for (let attempt = 1; attempt <= 3; attempt++) {
          const [result] = await runRenewal();
          expect(result).toMatchObject({ success: false, action: 'failed',
            error: expect.stringMatching(/^aadsts_7000222_expired_secret: .*Create a new secret/) });
          expect(await readHealth()).toMatchObject({ consecutive_failure_count: attempt, failure_reason: result.error });
          if (attempt < 3) {
            expect(await readStatus()).toEqual({ status: 'connected', error_message: warning ?? null });
          } else {
            expect(await readStatus()).toEqual({ status: 'error', error_message: result.error });
          }
          expect(result.error).not.toMatch(/a-private-calendar-description|calendar-fixture-secret/);
        }
        expect(graphRequest).not.toHaveBeenCalled();

        tokenPost.mockResolvedValue({
          status: 200, data: {
            access_token: 'restored-calendar-token', refresh_token: 'rotated-calendar-refresh', expires_in: 3600,
          },
        });
        expect(await runRenewal()).toMatchObject([{ success: true, action: 'renewed' }]);
        expect(await readStatus()).toEqual({ status: 'connected', error_message: warning ?? null });
        expect(await readHealth()).toMatchObject({ consecutive_failure_count: 0, failure_reason: null });
        expect(graphRequest).toHaveBeenCalledTimes(1);
        expect(graphRequest.mock.calls[0][0].headers.get('Authorization')).toBe('Bearer restored-calendar-token');
        const recovered = await new CalendarProviderService(db).getProvider(id, tenant);
        expect(recovered?.provider_config).toMatchObject({
          accessToken: 'restored-calendar-token', refreshToken: 'rotated-calendar-refresh',
          tokenExpiresAt: expect.any(String),
        });
      } finally {
        tokenPost.mockRestore();
        createClient.mockRestore();
        vi.unstubAllEnvs();
      }
    }
  );
});
