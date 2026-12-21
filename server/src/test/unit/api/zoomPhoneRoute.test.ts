import { createHmac } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  tenant: 't', active: true, allowed: true, enqueue: vi.fn(),
  limit: vi.fn((_tenant: string, _bucket: string) => ({ allowed: true })),
}));
vi.mock('@/lib/inboundWebhooks/tenantResolver', () => ({ resolveInboundWebhookTenantSlug: () => state.tenant }));
vi.mock('@/lib/inboundWebhooks/rateLimitConfig', () => ({ checkInboundWebhookRateLimit: state.limit }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: () => ({ scheduleJob: state.enqueue }) }));
vi.mock('@alga-psa/integrations/lib/telephonyAvailability', () => ({
  getTelephonyProviderAvailability: () => ({ enabled: state.allowed }),
}));
vi.mock('@alga-psa/ee-zoom-phone', async () => ({
  ...await import('../../../../../ee/packages/zoom-phone/src/lib/webhook'),
  zoomWebhookSecret: () => state.active ? 'secret' : undefined,
  zoomProvider: () => ({ row: { status: state.active ? 'active' : 'disabled' }, config: { account_id: 'account' } }),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); state.enqueue.mockClear(); });

it.each([
  ['ce', 't', true, true, 501],
  ['ee', '', true, true, 404],
  ['ee', 't', false, true, 401],
  ['ee', 't', true, false, 403],
  ['ee', 't', true, true, 200],
] as const)('T005 edition %s tenant %s active %s tier enabled %s', async (edition, tenant, active, allowed, status) => {
  vi.stubEnv('EDITION', edition);
  vi.stubEnv('NEXT_PUBLIC_EDITION', edition);
  Object.assign(state, { tenant, active, allowed });
  const { POST } = await import('@/app/api/telephony/zoom-phone/[tenantSlug]/events/route');
  const body = JSON.stringify({ event: 'phone.callee_ringing', payload: { account_id: 'account' } });
  const ts = String(Math.floor(Date.now() / 1000));
  const request = new Request('https://tenant.test', { method: 'POST', body, headers: {
    'x-zm-request-timestamp': ts,
    'x-zm-signature': 'v0=' + createHmac('sha256', 'secret').update(`v0:${ts}:${body}`).digest('hex'),
  } });
  const started = performance.now();
  expect((await POST(request, { params: Promise.resolve({ tenantSlug: 'tenant' }) })).status).toBe(status);
  if (status === 200) expect(performance.now() - started).toBeLessThan(3000);
  expect(state.enqueue).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
});

it('draws verified and unverified requests from separate buckets', async () => {
  const { buildZoomPhoneRouteDeps } = await import('@/lib/telephony/zoomPhoneRouteDeps');
  state.limit.mockClear();
  await buildZoomPhoneRouteDeps().checkRateLimit('t', true);
  await buildZoomPhoneRouteDeps().checkRateLimit('t', false);
  const [verified, unverified] = state.limit.mock.calls;
  expect([verified[0], unverified[0]]).toEqual(['t', 't']);
  expect(verified[1]).not.toBe(unverified[1]);
});
