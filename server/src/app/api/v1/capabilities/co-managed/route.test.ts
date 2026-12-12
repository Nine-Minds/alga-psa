import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getSession = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/auth', () => ({ getSession }));

import { registerCapabilityEligibility } from '@alga-psa/core/capability';
import { clearCapabilityCache, resetCapabilityRegistry } from '@alga-psa/core/capability/testing';
import { GET } from './route';

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Resource not found' } };
const msp = { user: { user_type: 'internal', tenant: 'tenant-1', id: 'u1' } };

describe('GET /api/v1/capabilities/co-managed', () => {
  beforeEach(() => {
    resetCapabilityRegistry();
    clearCapabilityCache();
    getSession.mockResolvedValue(msp);
    delete process.env.FORCE_CAPABILITIES;
  });
  afterEach(() => {
    delete process.env.FORCE_CAPABILITIES;
    vi.clearAllMocks();
  });

  it('401 without a session', async () => {
    getSession.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it('404 with the exact NotFound body for a client-portal session', async () => {
    getSession.mockResolvedValue({ user: { user_type: 'client', tenant: 'tenant-1' } });
    process.env.FORCE_CAPABILITIES = 'co-managed:on';
    const res = await GET();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(NOT_FOUND);
  });

  it('404 today (no eligibility resolver) with no-store', async () => {
    const res = await GET();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(NOT_FOUND);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('404 (not 500) when a resolver throws', async () => {
    registerCapabilityEligibility('co-managed', async () => { throw new Error('db down'); });
    const res = await GET();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(NOT_FOUND);
  });

  it('200 with the caller own decision under co-managed:on', async () => {
    process.env.FORCE_CAPABILITIES = 'co-managed:on';
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({
      capability: 'co-managed',
      tenantId: 'tenant-1',
      admitted: true,
      served: true,
      forced: 'on',
    });
    // The probe reports the decision, its reasons and its resolvers: no flag key rides along.
    expect(body).not.toHaveProperty('featureFlag');
    expect(body.resolvers).toBeDefined();
    expect(body.reasons).toBeDefined();
    expect(typeof body.evaluatedAt).toBe('string');
  });

  it('ignores a ?tenant= parameter: the body always carries the session tenant', async () => {
    process.env.FORCE_CAPABILITIES = 'co-managed:on';
    const request = new Request('http://localhost/api/v1/capabilities/co-managed?tenant=other-tenant');
    const res = await (GET as unknown as (r: Request) => Promise<Response>)(request);
    expect(res.status).toBe(200);
    expect((await res.json()).tenantId).toBe('tenant-1');
    expect(GET.length).toBe(0); // the handler cannot read the request at all
  });

  it('forced off cannot be a 200: it closes the gate, so the probe answers the 404', async () => {
    process.env.FORCE_CAPABILITIES = 'co-managed:off';
    const res = await GET();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(NOT_FOUND);
  });

  it('co-managed:off closes co-managed even with an eligible, participating tenant', async () => {
    process.env.FORCE_CAPABILITIES = 'co-managed:off';
    registerCapabilityEligibility('co-managed', async () => true);
    const res = await GET();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(NOT_FOUND);
  });
});
