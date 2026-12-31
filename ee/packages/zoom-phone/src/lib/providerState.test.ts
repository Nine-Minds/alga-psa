import { expect, it, vi } from 'vitest';
import { activateZoomPhoneProvider, deactivateZoomPhoneProvider, getZoomPhoneProviderState, getZoomPhoneProviderSummary } from './providerState';

const state = vi.hoisted(() => ({
  fail: '',
  lookup: vi.fn(),
  secrets: new Map<string, string>(),
  row: null as Record<string, unknown> | null,
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: (tenant: string, key: string) => {
      if (state.fail === 'read') throw new Error('Vault unavailable');
      return state.secrets.get(tenant + key);
    },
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
    constructor(private readonly settings: { clientSecret: string }) {}
    async users() {
      await state.lookup(this.settings.clientSecret);
      return [{ email: 'agent@example.org', extension_number: 100 }, { email: 'other@example.org', extension_number: 200 }];
    }
  },
}));

it.each([true, false])('preserves both partial rotations when OAuth finishes last=%s', async oauthLast => {
  const ids = { accountId: 'a', clientId: 'c' };
  await activateZoomPhoneProvider('tenant', { ...ids, clientSecret: 'old', webhookSecret: 'original' });
  state.lookup.mockClear();
  const oauth = { ...ids, clientSecret: 'new', webhookSecret: '' };
  const webhook = { ...ids, clientSecret: '', webhookSecret: 'rotated' };
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => {
    state.lookup.mockImplementationOnce(() => { resolve(); return waiting; });
  });
  const slow = activateZoomPhoneProvider('tenant', oauthLast ? oauth : webhook);
  await started;
  await activateZoomPhoneProvider('tenant', oauthLast ? webhook : oauth);
  release();
  await slow;
  expect([...state.secrets.values()]).toEqual(['new', 'rotated']);
  expect(state.lookup.mock.calls.flat()).toEqual(oauthLast ? ['new', 'old'] : ['old', 'new', 'new']);
  await deactivateZoomPhoneProvider('tenant');
});

it('maps internal emails, returns only secret presence and clears credentials on disconnect', async () => {
  await activateZoomPhoneProvider('tenant', {
    accountId: 'account', clientId: 'client', clientSecret: 'private-oauth', webhookSecret: 'private-webhook',
  });
  expect(state.row?.config).toMatchObject({ account_id: 'account', client_id: 'client', extensions: { 100: 'agent' } });
  expect(state.secrets.size).toBe(2);
  state.fail = 'read';
  const summary = await getZoomPhoneProviderSummary('tenant');
  expect(summary.status).toBe('active');
  expect(summary).not.toHaveProperty('clientId');
  state.fail = '';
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
