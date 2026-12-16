import { expect, it, vi } from 'vitest';
import { processZoomPhoneEvent } from './zoomPhoneEventHandler';

const { broadcast } = vi.hoisted(() => ({ broadcast: vi.fn() }));
vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastTelephonyIncomingCall: broadcast,
}));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: (_tenant: string, fn: () => Promise<void>) => fn(),
  createTenantKnex: async () => ({ knex: {} }), tenantDb: () => ({}),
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
  matchCallParty: async () => ({ status: 'unmatched' }),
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
  expect(broadcast).toHaveBeenCalledTimes(1);
  expect(broadcast).toHaveBeenCalledWith('tenant', 'agent', expect.objectContaining({
    event: 'ringing', call: expect.objectContaining({ callerName: 'Alice', dn: '123', directControl: false }),
  }));
});
