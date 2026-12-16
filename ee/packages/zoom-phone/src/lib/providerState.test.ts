import { expect, it, vi } from 'vitest';
import { activateZoomPhoneProvider, deactivateZoomPhoneProvider, getZoomPhoneProviderState } from './providerState';

const state = vi.hoisted(() => ({
  fail: '',
  secrets: new Map<string, string>(),
  row: null as Record<string, unknown> | null,
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: (tenant: string, key: string) => state.secrets.get(tenant + key),
    setTenantSecret: (tenant: string, key: string, value: string) => {
      if (state.fail === 'write' && key.includes('webhook')) throw new Error('write failed');
      state.secrets.set(tenant + key, value);
    },
    deleteTenantSecret: (tenant: string, key: string) => {
      if (state.fail === 'delete' && key.includes('webhook')) throw new Error('delete failed');
      state.secrets.delete(tenant + key);
    },
  }),
}));
vi.mock('@alga-psa/db', () => ({
  withTransaction: (_tenant: string, run: (trx: object) => Promise<void>) => run({ raw: vi.fn() }),
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({
    table: () => ({
      activeOnly: false,
      where(filter: { status?: string }) { this.activeOnly = filter.status === 'active'; return this; },
      first() { return this.activeOnly && state.row?.status !== 'active' ? null : state.row; },
      select: () => [{ user_id: 'agent', email: 'Agent@example.org' }],
      insert(row: { config: string }) {
        return { onConflict: () => ({ merge: () => {
          if (state.fail === 'database') throw new Error('database failed');
          state.row = { ...row, config: JSON.parse(row.config) }; } }) };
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
  expect(state.row?.config).toMatchObject({ account_id: 'account', client_id: 'client', extensions: { 100: 'agent' } });
  expect(state.secrets.size).toBe(2);
  const card = await getZoomPhoneProviderState('tenant');
  expect(card).toMatchObject({ hasClientSecret: true, hasWebhookSecret: true, status: 'active' });
  expect(JSON.stringify([state.row, card])).not.toContain('private-');
  await deactivateZoomPhoneProvider('tenant');
  expect(state.secrets.size).toBe(0);
  expect((await getZoomPhoneProviderState('tenant')).status).toBe('disabled');
});

it('keeps the committed credentials through failed saves and permits cleanup retries', async () => {
  const input = { accountId: 'a', clientId: 'c', clientSecret: 'first', webhookSecret: 'original' };
  await activateZoomPhoneProvider('tenant', input);
  const original = new Map(state.secrets);
  for (const fail of ['write', 'database']) {
    state.fail = fail;
    await expect(activateZoomPhoneProvider('tenant', { ...input, clientSecret: 'replacement' })).rejects.toThrow();
    expect(state.secrets).toEqual(original);
    expect(state.row?.status).toBe('active');
  }
  state.fail = '';
  await activateZoomPhoneProvider('tenant', { ...input, clientSecret: 'replacement' });
  expect([...state.secrets.values()]).toEqual(['replacement', 'original']);
  state.fail = 'delete';
  await expect(deactivateZoomPhoneProvider('tenant')).rejects.toThrow();
  expect(await getZoomPhoneProviderState('tenant')).toMatchObject({ status: 'disabled', hasWebhookSecret: true });
  state.fail = '';
  await deactivateZoomPhoneProvider('tenant');
  expect(state.secrets.size).toBe(0);
});
