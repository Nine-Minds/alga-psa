import { expect, it, vi } from 'vitest';
import { processZoomPhoneEvent } from './zoomPhoneEventHandler';

const { broadcast, match, recipient, allowed } = vi.hoisted(() => ({
  broadcast: vi.fn(), match: vi.fn(), recipient: vi.fn<() => { user_id: string } | undefined>(() => ({ user_id: 'agent' })), allowed: new Set<string>(),
}));
const batch = vi.hoisted(() => ({ pointers: [] as string[], capture: vi.fn(), recordings: vi.fn() }));
vi.mock('./telephonyCallArtifactHandler', () => ({ captureTelephonyCallArtifacts: batch.capture }));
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
  withTransaction: (_knex: unknown, run: (trx: object) => Promise<void>) => run({ raw: vi.fn() }),
  createTenantKnex: async () => ({ knex: {} }), tenantDb: () => ({
    tenantJoin: vi.fn(),
    table: (name: string) => ({
      limit() { return this; }, select: batch.recordings,
      where() { return this; }, orderBy() { return this; }, forUpdate() { return this; },
      insert(row: { provider_artifact_id: string }) { batch.pointers.push(row.provider_artifact_id); return this; },
      onConflict() { return this; }, merge() { return this; }, returning() { return [{}]; }, update() {},
      first: () => {
        if (name === 'telephony_call_records') return {};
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
  ingestCanonicalCall: async ({ call }: { call: { providerCallId: string } }) =>
    ({ status: 'ingested', callRecordId: call.providerCallId }),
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

it('queues all pointers before download and attempts other calls after a failure', async () => {
  batch.capture.mockImplementationOnce(async () => {
    expect(batch.pointers).toEqual(['one', 'two', 'three']);
    throw new Error('failed download');
  });
  await expect(processZoomPhoneEvent({ tenantId: 'tenant', event: {
    event: 'phone.recording_completed', payload: { account_id: 'account', object: {
      recordings: ['one', 'two', 'three'].map(id => ({
        id, call_id: id === 'three' ? 'other' : 'same', download_url: 'https://zoom.us/' + id,
      })),
    } },
  } })).rejects.toThrow('failed download');
  expect(batch.capture.mock.calls.map(([input]) => input.callRecordId)).toEqual(['same', 'other']);
});

it('recovers a recording transcript by recording ID and refuses ambiguous or missing matches', async () => {
  const job = { tenantId: 'tenant', event: { event: 'phone.recording_transcript_completed', payload: {
    account_id: 'account', object: { recordings: [{ id: 'rec', transcript_download_url: 'https://zoom.us/text' }] },
  } } };
  const recording = { provider_call_id: 'original' };
  batch.pointers.length = 0;
  batch.recordings.mockResolvedValueOnce([]).mockResolvedValueOnce([recording, recording]).mockResolvedValueOnce([recording]);
  await expect(processZoomPhoneEvent(job)).rejects.toThrow('unique recording');
  await expect(processZoomPhoneEvent(job)).rejects.toThrow('unique recording');
  expect(batch.pointers).toHaveLength(0);
  await processZoomPhoneEvent(job);
  expect(batch.pointers).toEqual(['rec']);
  expect(batch.capture).toHaveBeenLastCalledWith({ tenantId: 'tenant', callRecordId: 'original' });
});
