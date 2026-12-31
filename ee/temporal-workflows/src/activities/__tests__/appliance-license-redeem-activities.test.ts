import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type TenantRow = { tenant: string; product_code: string | null; created_at: string | null };
const db = vi.hoisted(() => ({ row: null as Record<string, any> | null, tenants: [] as any[], writes: 0 }));

// license_state is a single in-memory row; `tenants` honors orderBy the way
// Postgres does (NULLs last), because the activity's choice depends on it.
const fakeAdmin = vi.hoisted(() => ({
  getAdminConnection: async () => {
    const knex: any = (table: string) => {
      if (table === 'tenants') {
        const order: string[] = [];
        const query: any = {
          select: () => query,
          orderBy: (column: string) => { order.push(column); return query; },
          then: (resolve: any, reject: any) => Promise.resolve([...db.tenants].sort((a, b) => {
            for (const column of order) {
              if (a[column] === b[column]) continue;
              if (a[column] === null) return 1;
              if (b[column] === null) return -1;
              return a[column] < b[column] ? -1 : 1;
            }
            return 0;
          })).then(resolve, reject),
        };
        return query;
      }
      if (table !== 'license_state') throw new Error(`unexpected table ${table}`);
      const builder: any = {
        orderBy: () => builder,
        first: async () => db.row ?? undefined,
        where: () => builder,
        update: async (fields: Record<string, any>) => { db.writes += 1; db.row = { ...db.row, ...fields }; },
      };
      return builder;
    };
    knex.fn = { now: () => new Date() };
    return knex;
  },
}));
vi.mock('@alga-psa/db/admin', () => fakeAdmin);
vi.mock('@alga-psa/db/admin.js', () => fakeAdmin);

import { ApplicationFailure } from '@temporalio/activity';
import { applianceLicenseApplyActivity, applianceLicenseRedeemActivity } from '../appliance-license-redeem-activities';
import { signTestLicense } from '@alga-psa/licensing/lib/__test-fixtures__/sign-license';

const OWN = randomUUID();
const CUSTOMER = randomUUID();
const FOREIGN = randomUUID();

const tenant = (id: string, overrides: Partial<TenantRow> = {}): TenantRow =>
  ({ tenant: id, product_code: 'psa', created_at: '2026-01-01', ...overrides });

const activation = (aud: string, body: Record<string, unknown> = {}) => ({
  first_jwt: signTestLicense({ aud }), appliance_credential: 'new-credential',
  check_in_url: 'https://license.example/check-in', edition: 'pro', tenant_id: aud, ...body,
});

function mockFetch(status: number, body?: unknown) {
  const fn = vi.fn(async (_url: string, _init: { body: string }) => new Response(body === undefined ? '' : JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fn);
  return { sentTenant: () => JSON.parse(fn.mock.calls[0][1].body).tenant_id };
}

/** What the other registration's check-ins left behind: its subscription was cancelled. */
const FOREIGN_CANCELLATION = {
  subscription_state: 'cancelled', subscription_cancels_at: new Date(),
  subscription_resubscribe_url: 'https://portal.example/other', subscription_context_updated_at: new Date(),
};
const NO_CANCELLATION = {
  subscription_state: null, subscription_cancels_at: null, subscription_resubscribe_url: null, subscription_context_updated_at: null,
};

/** Runs an activity that must refuse for good, having written nothing. */
async function refusal(run: () => Promise<unknown>): Promise<ApplicationFailure> {
  const before = structuredClone(db.row);
  const error = await run().then(() => { throw new Error('expected a refusal'); }, (err) => err);
  expect(error).toBeInstanceOf(ApplicationFailure);
  expect(error.nonRetryable).toBe(true);
  expect(db.writes).toBe(0);
  expect(db.row).toEqual(before);
  return error;
}

beforeEach(() => {
  vi.stubEnv('ALGA_LICENSE_SERVICE_URL', 'https://license.example');
  db.writes = 0;
  db.tenants = [tenant(OWN)];
  db.row = { id: 1, license_token: null, appliance_id: 'appliance-1', check_in_url: null, appliance_credential: null, last_checkin_at: null };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('applianceLicenseRedeemActivity', () => {
  it('replaces a stored license for another tenant with the correct one', async () => {
    db.row = { ...db.row, ...FOREIGN_CANCELLATION, license_token: signTestLicense({ aud: FOREIGN }) };
    const body = activation(OWN);
    const { sentTenant } = mockFetch(200, body);

    await expect(applianceLicenseRedeemActivity({ claimCode: 'ab-cd' })).resolves.toEqual({
      edition: 'pro', tenantId: OWN, licenseToken: body.first_jwt, applianceCredential: 'new-credential',
      checkInUrl: body.check_in_url, applianceId: 'appliance-1',
    });
    expect(sentTenant()).toBe(OWN);
    expect(db.row).toMatchObject({ license_token: body.first_jwt, appliance_credential: 'new-credential', check_in_url: body.check_in_url, ...NO_CANCELLATION });
  });

  it.each([
    ['the service binds the license to another tenant', 200, activation(FOREIGN, { tenant_id: undefined })],
    ['the service names another tenant', 200, activation(FOREIGN)],
    ['the service refuses it', 409, { code: 'tenant_mismatch' }],
  ])('refuses a foreign code for good when %s', async (_name, status, body) => {
    mockFetch(status, body);
    const error = await refusal(() => applianceLicenseRedeemActivity({ claimCode: 'code' }));
    expect(error.type).toBe('tenant_mismatch');
    expect(error.message).toMatch(/different registration/);
  });

  it.each([
    [200, { tenant_id: OWN, edition: 'essentials' }, 'install_code_not_activation', /install code, not an activation code/],
    [400, { code: 'superseded_claim_code' }, 'superseded_claim_code', /newest code/],
    [400, { error: 'invalid_claim_code' }, 'invalid_claim_code', /Invalid claim code/],
    [200, activation(OWN, { first_jwt: 'not.a.license' }), 'invalid_license_response', /cannot be used/],
  ])('refuses HTTP %i %j as %s', async (status, body, type, message) => {
    mockFetch(status, body);
    const error = await refusal(() => applianceLicenseRedeemActivity({ claimCode: 'code' }));
    expect(error.type).toBe(type);
    expect(error.message).toMatch(message);
  });

  it('leaves a service outage retryable', async () => {
    mockFetch(503);
    const error = await applianceLicenseRedeemActivity({ claimCode: 'code' }).catch((err) => err);
    expect(error).not.toBeInstanceOf(ApplicationFailure);
    expect(error.message).toMatch(/HTTP 503/);
    expect(db.writes).toBe(0);
  });

  it('leaves a connection that drops mid-response retryable', async () => {
    const dropped = new ReadableStream({ start: (controller) => controller.error(new TypeError('terminated')) });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(dropped)));
    const error = await applianceLicenseRedeemActivity({ claimCode: 'code' }).catch((err) => err);
    expect(error).not.toBeInstanceOf(ApplicationFailure);
    expect(error.message).toBe('terminated');
    expect(db.writes).toBe(0);
  });
});

describe('installation tenant', () => {
  const OLDER = tenant(OWN, { created_at: '2026-01-01' });
  const NEWER = tenant(randomUUID(), { created_at: '2026-02-01' });

  it.each<[string, TenantRow[], string | null, string | null]>([
    ['skips a co-managed customer, even an older one', [tenant(CUSTOMER, { product_code: 'co_managed', created_at: '2025-01-01' }), OLDER], null, OWN],
    ['ignores a stored license that names the co-managed customer', [OLDER, tenant(CUSTOMER, { product_code: 'co_managed' })], CUSTOMER, OWN],
    ['takes the oldest of several workspaces', [NEWER, OLDER], null, OWN],
    ['takes the one of several the stored license names', [NEWER, OLDER], NEWER.tenant, NEWER.tenant],
    ['ignores a foreign stored license among several', [NEWER, OLDER], FOREIGN, OWN],
    ['ranks a workspace without a creation date last', [tenant(CUSTOMER, { created_at: null }), OLDER], null, OWN],
    ['falls back to the stored license without a workspace', [], FOREIGN, FOREIGN],
    ['sends none when nothing names one', [], null, null],
  ])('%s', async (_name, tenants, storedAud, expected) => {
    db.tenants = tenants;
    if (storedAud) db.row!.license_token = signTestLicense({ aud: storedAud });
    const { sentTenant } = mockFetch(400, { code: 'invalid_claim_code' });
    await refusal(() => applianceLicenseRedeemActivity({ claimCode: 'code' }));
    expect(sentTenant()).toBe(expected);
  });
});

describe('applianceLicenseApplyActivity', () => {
  it('accepts this installation’s key while a foreign license is stored', async () => {
    db.row = { ...db.row, ...FOREIGN_CANCELLATION, license_token: signTestLicense({ aud: FOREIGN }) };
    const key = signTestLicense({ aud: OWN });
    await expect(applianceLicenseApplyActivity({ licenseKey: key })).resolves.toMatchObject({ edition: 'pro' });
    expect(db.row).toMatchObject({ license_token: key, ...NO_CANCELLATION });
  });

  it('refuses another key for the foreign tenant that is stored', async () => {
    db.row!.license_token = signTestLicense({ aud: FOREIGN });
    const error = await refusal(() => applianceLicenseApplyActivity({ licenseKey: signTestLicense({ aud: FOREIGN, sub: 'lic_other' }) }));
    expect(error.type).toBe('tenant_mismatch');
  });
});
