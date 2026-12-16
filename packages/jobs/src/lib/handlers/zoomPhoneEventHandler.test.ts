import { expect, it, vi } from 'vitest';
import { processZoomPhoneEvent } from './zoomPhoneEventHandler';

const { broadcast, match, recipient, allowed } = vi.hoisted(() => ({
  broadcast: vi.fn(), match: vi.fn(), recipient: vi.fn<() => { user_id: string } | undefined>(() => ({ user_id: 'agent' })), allowed: new Set<string>(),
}));
const scope = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock('@alga-psa/authorization/readScope', () => ({ resolveNarrowedReadScope: scope, applyReadScope: vi.fn() }));
vi.mock('@alga-psa/authorization/kernel', () => ({ RequestLocalAuthorizationCache: class {} }));
vi.mock('@alga-psa/authorization/clientScopeSqlAdapters', () => ({}));
vi.mock('@alga-psa/auth/rbac', () => ({
  checkMultiplePermissions: async (_user: unknown, checks: { resource: string }[]) =>
    checks.map(check => ({ ...check, granted: allowed.has(check.resource) })),
}));
vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastTelephonyIncomingCall: broadcast,
}));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: (_tenant: string, fn: () => Promise<void>) => fn(),
  createTenantKnex: async () => ({ knex: {} }), tenantDb: () => ({
    table: (name: string) => ({
      where() { return this; }, orderBy() { return this; },
      first: () => {
        if (name === 'users') return recipient();
        if (name === 'contacts') return { full_name: 'Restricted', contact_name_id: 'contact', client_id: 'client' };
        if (name === 'clients') return { client_id: 'client', client_name: 'Client' };
        if (name !== 'contact_phone_numbers') throw new Error('Forbidden lookup');
      },
    }),
  }),
}));
vi.mock('@alga-psa/integrations/lib/telephonyAvailability', () => ({
  getTelephonyProviderAvailability: async () => ({ enabled: true }),
}));
vi.mock('@alga-psa/ee-zoom-phone', async () => ({
  ...await import('../../../../../ee/packages/zoom-phone/src/lib/events'),
  zoomProvider: async () => ({ row: { status: 'active' }, config: { account_id: 'account', extensions: { 123: 'agent' } } }),
}));
vi.mock('@alga-psa/telephony', () => ({
  resolveTenantPhoneCountryCode: async () => 'US',
  matchCallParty: match,
}));

it('T009 sends the ringing card only to the mapped extension user', async () => {
  for (const extension_number of [123, 999]) {
    await processZoomPhoneEvent({
      tenantId: 'tenant',
      event: { event: 'phone.callee_ringing', payload: { account_id: 'account', object: {
        call_id: 'call', caller: { phone_number: '+12025550100', name: 'Alice' }, callee: { extension_number },
      } } },
    });
  }
  expect(match).not.toHaveBeenCalled();
  expect(broadcast).toHaveBeenCalledTimes(1);
  expect(broadcast).toHaveBeenCalledWith('tenant', 'agent', expect.objectContaining({
    event: 'ringing', call: expect.objectContaining({ callerName: 'Alice', dn: '123', directControl: false }),
  }));
});

it('limits enrichment to permitted resources and drops stale mappings', async () => {
  broadcast.mockClear();
  allowed.add('contact');
  allowed.add('client');
  match.mockResolvedValue({ status: 'matched', contactId: 'contact', clientId: 'client' });
  const job = { tenantId: 'tenant', event: { event: 'phone.callee_ringing', payload: {
    account_id: 'account', object: { call_id: 'call', callee_ext_number: '123', caller_number: '+12025550100' },
  } } };
  await processZoomPhoneEvent(job);
  expect(broadcast.mock.calls[0][2].call).toMatchObject({ callerName: 'Restricted', tickets: [], interactions: [] });
  scope.mockResolvedValueOnce({ bundleRules: [{ redactedFields: ['email'] }] });
  await processZoomPhoneEvent(job);
  expect(broadcast.mock.calls[1][2].call).toMatchObject({ contact: null, client: null, tickets: [], interactions: [] });
  recipient.mockReturnValueOnce(undefined);
  await processZoomPhoneEvent(job);
  expect(broadcast).toHaveBeenCalledTimes(2);
});
