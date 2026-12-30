import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory license_state singleton behind a minimal knex fake, so the real
// shared response handling (interpret + persist + resolve) runs end to end.
const db = vi.hoisted(() => ({ row: null as Record<string, any> | null, writes: 0 }));
const session = vi.hoisted(() => ({ tenant: '' }));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => {
    const knex: any = (table: string) => {
      if (table !== 'license_state') throw new Error(`unexpected table ${table}`);
      const builder: any = {
        orderBy: () => builder,
        first: async () => db.row ?? undefined,
        where: () => builder,
        update: async (fields: Record<string, any>) => { db.writes += 1; db.row = { ...db.row, ...fields }; },
        insert: async (fields: Record<string, any>) => { db.writes += 1; db.row = { id: 1, ...fields }; },
      };
      return builder;
    };
    knex.fn = { now: () => new Date() };
    return knex;
  },
}));

vi.mock('@alga-psa/auth', () => ({
  getCurrentUser: vi.fn(async () => ({ user_id: 'u1', tenant: session.tenant })),
  localizeActionError: (e: unknown) => e,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));

import { connectAppliance, getLicenseStatus } from '@/lib/actions/licenseManagementActions';
import { clearLicenseVerifyCache } from '@alga-psa/licensing';
import { signTestLicense } from '@alga-psa/licensing/lib/__test-fixtures__/sign-license';

const OWN = randomUUID();
const OTHER = randomUUID();
const DAY_MS = 24 * 60 * 60 * 1000;

const activation = (aud: string) => ({
  first_jwt: signTestLicense({ aud, cust: 'Licensed Corp' }),
  appliance_credential: 'new-credential',
  check_in_url: 'https://license.example/check-in',
});

function mockFetch(status: number, body?: unknown) {
  const fn = vi.fn(async (_url: string, _init: { body: string }) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === undefined) throw new Error('no body');
      return body;
    },
  }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('connectAppliance', () => {
  beforeEach(() => {
    clearLicenseVerifyCache();
    vi.stubEnv('ALGA_LICENSE_SERVICE_URL', 'https://license.example/');
    session.tenant = OWN;
    db.writes = 0;
    db.row = {
      id: 1,
      edition_choice: 'ee',
      trial_started_at: new Date(Date.now() - 5 * DAY_MS),
      license_token: null,
      updated_at: new Date(),
      appliance_id: 'appliance-1',
      check_in_url: null,
      appliance_credential: null,
      last_checkin_at: null,
    };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** Refused: nothing written, and the running trial still grants Pro. */
  async function expectRefusedWithoutChange(run: () => ReturnType<typeof connectAppliance>) {
    const before = structuredClone(db.row);
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.status).toBeUndefined();
    expect(db.writes).toBe(0);
    expect(db.row).toEqual(before);
    expect(await getLicenseStatus()).toMatchObject({ state: 'trial', tier: 'pro' });
    return result;
  }

  it('stores a license issued for this tenant', async () => {
    const body = activation(OWN);
    const fetchMock = mockFetch(200, body);
    const result = await connectAppliance(' abcd-1234 ');

    expect(fetchMock.mock.calls[0][0]).toBe('https://license.example/register');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ claim_code: 'ABCD-1234', appliance_id: 'appliance-1', tenant_id: OWN });
    expect(result).toMatchObject({ success: true, status: { state: 'licensed', tier: 'pro', customer: 'Licensed Corp', connected: true } });
    expect(result.status).not.toHaveProperty('storedLicenseWrongTenant');
    expect(db.row).toMatchObject({
      license_token: body.first_jwt, appliance_id: 'appliance-1', appliance_credential: 'new-credential',
      check_in_url: body.check_in_url, last_checkin_at: expect.any(Date),
    });
  });

  it('refuses a license issued for another tenant and leaves the row untouched', async () => {
    mockFetch(200, activation(OTHER));
    const result = await expectRefusedWithoutChange(() => connectAppliance('code'));
    expect(result.code).toBe('tenant_mismatch');
    expect(result.error).toMatch(/different registration/);
  });

  it('keeps an existing license when the new one belongs to another tenant', async () => {
    const token = signTestLicense({ aud: OWN });
    db.row = { ...db.row, license_token: token, appliance_credential: 'kept', check_in_url: 'https://license.example/check-in' };
    mockFetch(200, activation(OTHER));
    expect((await connectAppliance('code')).code).toBe('tenant_mismatch');
    expect(db.writes).toBe(0);
    expect(db.row).toMatchObject({ license_token: token, appliance_credential: 'kept' });
  });

  it('does not report an install code as an activation', async () => {
    mockFetch(200, { tenant_id: OWN, edition: 'essentials' });
    const result = await expectRefusedWithoutChange(() => connectAppliance('code'));
    expect(result.code).toBe('install_code_not_activation');
    expect(result.error).toMatch(/get an activation code from the licensing portal/);
  });

  it.each([
    [409, 'tenant_mismatch', /different registration/],
    [400, 'superseded_claim_code', /replaced by a newer one/],
    [400, 'invalid_claim_code', /Invalid claim code/],
    [400, 'expired_claim_code', /has expired/],
    [400, 'consumed_claim_code', /already been used/],
  ])('maps HTTP %i %s', async (status, code, message) => {
    mockFetch(status, { code });
    const result = await expectRefusedWithoutChange(() => connectAppliance('code'));
    expect(result.code).toBe(code);
    expect(result.error).toMatch(message);
  });

  it.each([
    ['a refusal this build does not know', 400, { code: 'something_new' }, 'registration_rejected', /Registration failed/],
    ['a service outage', 503, undefined, 'server_error', /HTTP 503/],
    ['an incomplete response', 200, { first_jwt: 'x' }, 'invalid_license_response', /cannot be used on this appliance/],
  ])('gives %s a code the page can translate', async (_name, status, body, code, message) => {
    mockFetch(status, body);
    const result = await expectRefusedWithoutChange(() => connectAppliance('code'));
    expect(result.code).toBe(code);
    expect(result.error).toMatch(message);
  });

  it('flags a foreign license that is already stored, without naming its customer', async () => {
    db.row = { ...db.row, license_token: signTestLicense({ aud: OTHER, cust: 'Another Corp' }) };
    expect(await getLicenseStatus()).toMatchObject({ state: 'trial', tier: 'pro', customer: null, storedLicenseWrongTenant: true });

    db.row = { ...db.row, trial_started_at: new Date(Date.now() - 16 * DAY_MS) };
    expect(await getLicenseStatus()).toMatchObject({ state: 'license_wrong_tenant', tier: 'essentials', customer: null, storedLicenseWrongTenant: true });
  });

  it('keeps the trial after a foreign license that is already stored expires', async () => {
    const exp = Math.floor(Date.now() / 1000) - 3600;
    db.row = { ...db.row, license_token: signTestLicense({ aud: OTHER, exp }) };
    expect(await getLicenseStatus()).toMatchObject({ state: 'trial', tier: 'pro', customer: null, storedLicenseWrongTenant: true });
  });
});
