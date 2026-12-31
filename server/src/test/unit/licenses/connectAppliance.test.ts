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

import { connectAppliance, getLicenseStatus, refreshLicenseNow, submitLicense } from '@/lib/actions/licenseManagementActions';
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
      if (body === undefined) throw new SyntaxError('no body');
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

  it.each([
    ['cannot be reached', async () => { throw new TypeError('fetch failed'); }],
    ['drops the connection mid-response', async () => ({ status: 200, json: async () => { throw new TypeError('terminated'); } })],
  ])('says so, without blaming the code, when the service %s', async (_name, fetchImpl) => {
    vi.stubGlobal('fetch', vi.fn(fetchImpl));
    const result = await expectRefusedWithoutChange(() => connectAppliance('code'));
    expect(result.code).toBe('license_service_unreachable');
    expect(result.error).toMatch(/could not reach the license service/);
    expect(result.error).not.toMatch(/claim code/);
  });

  describe('with a foreign license stored whose subscription ended', () => {
    beforeEach(() => {
      db.row = {
        ...db.row,
        license_token: signTestLicense({ aud: OTHER }), appliance_credential: 'foreign', check_in_url: 'https://license.example/check-in',
        subscription_state: 'cancelled', subscription_cancels_at: new Date(), subscription_resubscribe_url: 'https://portal.example/other',
      };
    });

    it('a refresh says whose subscription ended while the trial runs Pro', async () => {
      mockFetch(200, { status: 'revoked', subscription: { state: 'cancelled', resubscribe_url: 'https://portal.example/other' } });
      const result = await refreshLicenseNow();
      expect(result).toMatchObject({ success: false, code: 'subscription_lapsed', status: { state: 'trial', tier: 'pro', storedLicenseWrongTenant: true } });
      const trialEnd = result.status!.expiresAt!.slice(0, 10);
      expect(result.error).toBe(`The Pro subscription that ended belongs to a different registration, not to this appliance. The Pro trial is not affected and keeps running until ${trialEnd}.`);
    });

    it('a refresh after the trial asks for the correct license, not to resubscribe', async () => {
      db.row = { ...db.row, trial_started_at: new Date(Date.now() - 16 * DAY_MS) };
      mockFetch(200, { status: 'revoked' });
      const result = await refreshLicenseNow();
      expect(result.status).toMatchObject({ state: 'license_wrong_tenant', tier: 'essentials' });
      expect(result.error).toMatch(/belongs to a different registration.*Activate the correct license/);
      expect(result.error).not.toMatch(/resubscribe/i);
    });

    it.each([
      ['redeeming the correct code', () => { mockFetch(200, activation(OWN)); return connectAppliance('code'); }],
      ['pasting the correct key', () => submitLicense(signTestLicense({ aud: OWN }))],
    ])('%s does not inherit that cancellation', async (_name, activate) => {
      expect(await activate()).toMatchObject({ success: true, status: { state: 'licensed', tier: 'pro', subscription: null } });
    });
  });

  it('pasting a new key keeps this registration’s own cancellation', async () => {
    db.row = { ...db.row, license_token: signTestLicense({ aud: OWN }), subscription_state: 'cancelled' };
    expect(await submitLicense(signTestLicense({ aud: OWN, sub: 'lic_new' }))).toMatchObject({
      success: true, status: { state: 'licensed', subscription: { phase: 'ending' } },
    });
  });

  it('leaves the wording to the page when the license cannot be stored', async () => {
    mockFetch(200, activation(OWN));
    vi.spyOn(db, 'writes', 'set').mockImplementation(() => { throw new Error('database down'); });
    expect(await connectAppliance('code')).toEqual({ success: false });
    vi.restoreAllMocks();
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
