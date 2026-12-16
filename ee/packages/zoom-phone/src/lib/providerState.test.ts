import { expect, it, vi } from 'vitest';
import { activateZoomPhoneProvider, deactivateZoomPhoneProvider, getZoomPhoneProviderState } from './providerState';

const state = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  row: null as Record<string, unknown> | null,
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: (tenant: string, key: string) => state.secrets.get(tenant + key),
    setTenantSecret: (tenant: string, key: string, value: string) => state.secrets.set(tenant + key, value),
    deleteTenantSecret: (tenant: string, key: string) => state.secrets.delete(tenant + key),
  }),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({
    table: () => ({
      where() { return this; },
      first: () => state.row,
      select: () => [{ user_id: 'agent', email: 'Agent@example.org' }],
      insert(row: { config: string }) {
        return { onConflict: () => ({ merge: () => { state.row = { ...row, config: JSON.parse(row.config) }; } }) };
      },
      update: (values: object) => { state.row = { ...state.row, ...values }; },
    }),
  }),
}));
vi.mock('./client', () => ({
  ZoomPhoneClient: class {
    async users() {
      return [{ email: 'agent@example.org', extension_number: 100 }, { email: 'other@example.org', extension_number: 200 }];
    }
  },
}));

it('maps internal emails, returns only secret presence and clears credentials on disconnect', async () => {
  await activateZoomPhoneProvider('tenant', {
    accountId: 'account', clientId: 'client', clientSecret: 'private-oauth', webhookSecret: 'private-webhook',
  });
  expect(state.row?.config).toEqual({ account_id: 'account', client_id: 'client', extensions: { 100: 'agent' } });
  expect(state.secrets.size).toBe(2);
  const card = await getZoomPhoneProviderState('tenant');
  expect(card).toMatchObject({ hasClientSecret: true, hasWebhookSecret: true, status: 'active' });
  expect(JSON.stringify([state.row, card])).not.toContain('private-');
  await deactivateZoomPhoneProvider('tenant');
  expect(state.secrets.size).toBe(0);
  expect((await getZoomPhoneProviderState('tenant')).status).toBe('disabled');
});
