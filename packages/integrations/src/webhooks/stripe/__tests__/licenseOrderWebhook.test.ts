import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Stripe from 'stripe';

const METADATA_TENANT = '0ad8e710-13bc-4e01-a6ca-3f8992978ae8';
const SUBMISSION_TENANT = '5b3f0f5e-7a7e-4c3e-9d0b-1f0a1c2d3e4f';
const SUBMISSION_ID = 'c0ffee00-0000-4000-8000-000000000001';
const PLATFORM = 'whsec_platform';

/** The submission row the webhook looks up, or undefined once an MSP user deleted it. */
let submissionRow: { tenant: string; client_id: string; execution_status?: string } | undefined;
const tablesTouched: Array<{ tenant: string; name: string }> = [];
const recordedEvents: string[] = [];
const startApplianceLicenseIssuance = vi.fn(async () => {});

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: async (name: string) => (name === 'stripe_payment_webhook_secret' ? PLATFORM : undefined),
    getTenantSecret: async () => undefined,
  })),
}));
vi.mock('../paymentsTenants', () => ({
  listEnabledStripeConnections: async () => [],
  findEnabledStripeConnection: async () => null,
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_knex: unknown, tenant: string) => ({
    unscoped: () => ({ where: () => ({ first: async () => submissionRow }) }),
    table: (name: string) => {
      tablesTouched.push({ tenant, name });
      if (name === 'payment_webhook_events') {
        return {
          where: () => ({ first: async () => undefined }),
          insert: () => ({ onConflict: () => ({ ignore: async () => recordedEvents.push(tenant) }) }),
        };
      }
      if (name === 'service_request_submissions') {
        return { where: () => ({ update: async () => 0 }) };
      }
      if (name === 'clients') {
        return { where: () => ({ first: async () => ({ client_name: 'Emerald City' }) }) };
      }
      throw new Error(`unexpected table ${name}`);
    },
  }),
}));
vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => ({ fn: { now: () => new Date('2026-12-09T00:00:00Z') } }),
}));
vi.mock('@enterprise/lib/workflows/applianceLicenseIssuanceTemporal', () => ({
  startApplianceLicenseIssuance,
}));

import { POST as legacyPOST } from '../payments';

function licenseEvent(metadata: Record<string, string>) {
  return JSON.stringify({
    id: 'evt_lic_1',
    object: 'event',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_1',
        subscription: 'sub_1',
        payment_status: 'paid',
        payment_intent: 'pi_1',
        metadata: {
          is_license_order: 'true',
          service_request_submission_id: SUBMISSION_ID,
          client_id: 'c0ffee00-0000-4000-8000-0000000000c1',
          tier: 'pro',
          seats: '10',
          transport: 'connected-monthly',
          ...metadata,
        },
      },
    },
  });
}

function req(raw: string): any {
  const sig = Stripe.webhooks.generateTestHeaderString({ payload: raw, secret: PLATFORM });
  return {
    text: async () => raw,
    headers: { get: (name: string) => (name.toLowerCase() === 'stripe-signature' ? sig : null) },
  };
}

describe('license order webhook tenant discovery', () => {
  const previousEdition = process.env.NEXT_PUBLIC_EDITION;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    submissionRow = undefined;
    tablesTouched.length = 0;
    recordedEvents.length = 0;
    startApplianceLicenseIssuance.mockClear();
  });

  afterEach(() => {
    if (previousEdition === undefined) delete process.env.NEXT_PUBLIC_EDITION;
    else process.env.NEXT_PUBLIC_EDITION = previousEdition;
  });

  it('issues the license from the session metadata when the submission row is gone', async () => {
    const res = await legacyPOST(req(licenseEvent({ tenant: METADATA_TENANT })));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ purpose: 'license_order', processed: true });
    expect(startApplianceLicenseIssuance).toHaveBeenCalledTimes(1);
    expect(startApplianceLicenseIssuance).toHaveBeenCalledWith('pi_1', expect.objectContaining({
      tenant: METADATA_TENANT,
      submissionId: SUBMISSION_ID,
      tier: 'pro',
      seats: 10,
      transport: 'connected-monthly',
    }));
    // Idempotency and the customer lookup run in the tenant the session was created for.
    expect(tablesTouched).toEqual([
      { tenant: METADATA_TENANT, name: 'payment_webhook_events' },
      { tenant: METADATA_TENANT, name: 'clients' },
      { tenant: METADATA_TENANT, name: 'payment_webhook_events' },
    ]);
    expect(recordedEvents).toEqual([METADATA_TENANT]);
  });

  it('prefers the submission row when it is still there', async () => {
    submissionRow = { tenant: SUBMISSION_TENANT, client_id: 'c0ffee00-0000-4000-8000-0000000000c2' };

    const res = await legacyPOST(req(licenseEvent({ tenant: METADATA_TENANT })));

    expect(res.status).toBe(200);
    expect(startApplianceLicenseIssuance).toHaveBeenCalledWith('pi_1', expect.objectContaining({
      tenant: SUBMISSION_TENANT,
      clientId: 'c0ffee00-0000-4000-8000-0000000000c2',
    }));
  });

  it('issues the license for an order that recovery had marked failed', async () => {
    submissionRow = {
      tenant: SUBMISSION_TENANT,
      client_id: 'c0ffee00-0000-4000-8000-0000000000c2',
      execution_status: 'failed',
    };

    const res = await legacyPOST(req(licenseEvent({ tenant: METADATA_TENANT })));

    expect(await res.json()).toMatchObject({ purpose: 'license_order', processed: true });
    expect(startApplianceLicenseIssuance).toHaveBeenCalledWith('pi_1', expect.objectContaining({
      tenant: SUBMISSION_TENANT,
      submissionId: SUBMISSION_ID,
    }));
  });

  it('does not record the event, and asks for redelivery, when issuance cannot start', async () => {
    startApplianceLicenseIssuance.mockRejectedValueOnce(new Error('engine unreachable'));

    const res = await legacyPOST(req(licenseEvent({ tenant: METADATA_TENANT })));

    expect(res.status).toBe(503);
    expect(recordedEvents).toEqual([]);
  });

  it('refuses an order with neither a submission row nor a tenant in metadata', async () => {
    const res = await legacyPOST(req(licenseEvent({})));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: false, error: 'submission_not_found' });
    expect(startApplianceLicenseIssuance).not.toHaveBeenCalled();
  });
});
