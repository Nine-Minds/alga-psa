import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetCheckoutError } from '@alga-psa/shared/models/assetCheckoutModel';
import { LicenseServiceError } from '../lib/licenses/errors';
import {
  LICENSE_PRODUCT_KEY_SECRET_PREFIX,
  licenseProductKeySecretName,
  maskLicenseProductKey,
} from '../lib/licenses/productKey';

const mocks = vi.hoisted(() => ({
  user: {
    user_id: '11111111-1111-1111-1111-111111111111',
    tenant: '22222222-2222-2222-2222-222222222222',
    user_type: 'internal' as const,
    roles: [],
  },
  knex: {} as any,
  hasPermission: vi.fn(),
  createTenantKnex: vi.fn(),
  tenantDb: vi.fn(),
  createAssetReadContext: vi.fn(),
  isAssetReadAllowed: vi.fn(),
  createClientScopeContext: vi.fn(),
  listLicensesService: vi.fn(),
  getLicenseService: vi.fn(),
  createLicenseService: vi.fn(),
  updateLicenseService: vi.fn(),
  deleteLicenseService: vi.fn(),
  revealLicenseProductKeyService: vi.fn(),
  listLicenseSeatsService: vi.fn(),
  checkOutLicenseSeatService: vi.fn(),
  checkInLicenseSeatService: vi.fn(),
  listOpenLicenseSeatsForAssetService: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => any) => (...args: any[]) =>
    fn(mocks.user, { tenant: mocks.user.tenant }, ...args),
  hasPermission: (...args: any[]) => mocks.hasPermission(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: () => mocks.createTenantKnex(),
  tenantDb: (...args: any[]) => mocks.tenantDb(...args),
}));

vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: (...args: any[]) => mocks.createAssetReadContext(...args),
  isAssetReadAllowed: (...args: any[]) => mocks.isAssetReadAllowed(...args),
}));

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: (...args: any[]) => mocks.createClientScopeContext(...args),
}));

vi.mock('../lib/licenses/service', () => ({
  listLicensesService: (...args: any[]) => mocks.listLicensesService(...args),
  getLicenseService: (...args: any[]) => mocks.getLicenseService(...args),
  createLicenseService: (...args: any[]) => mocks.createLicenseService(...args),
  updateLicenseService: (...args: any[]) => mocks.updateLicenseService(...args),
  deleteLicenseService: (...args: any[]) => mocks.deleteLicenseService(...args),
  revealLicenseProductKeyService: (...args: any[]) => mocks.revealLicenseProductKeyService(...args),
  listLicenseSeatsService: (...args: any[]) => mocks.listLicenseSeatsService(...args),
  checkOutLicenseSeatService: (...args: any[]) => mocks.checkOutLicenseSeatService(...args),
  checkInLicenseSeatService: (...args: any[]) => mocks.checkInLicenseSeatService(...args),
  listOpenLicenseSeatsForAssetService: (...args: any[]) => mocks.listOpenLicenseSeatsForAssetService(...args),
}));

import {
  checkInLicenseSeat,
  checkOutLicenseSeat,
  createLicense,
  deleteLicense,
  getLicense,
  listAssetLicenseSeats,
  listLicenseSeats,
  listLicenses,
  revealLicenseProductKey,
  updateLicense,
} from './licenseActions';

const LICENSE_ID = '33333333-3333-3333-3333-333333333333';
const CHECKOUT_ID = '44444444-4444-4444-4444-444444444444';
const ASSET_ID = '55555555-5555-5555-5555-555555555555';

describe('license product key helpers (F045)', () => {
  it('masks absent, short (<= 4), and longer product keys safely', () => {
    expect(maskLicenseProductKey(null)).toBeNull();
    expect(maskLicenseProductKey(undefined)).toBeNull();
    expect(maskLicenseProductKey('')).toBeNull();
    expect(maskLicenseProductKey('A')).toBe('•');
    expect(maskLicenseProductKey('ABCD')).toBe('••••');
    expect(maskLicenseProductKey('12345')).toBe('•2345');
    expect(maskLicenseProductKey('XXXXX-YYYYY-ZZZZZ-ABCD')).toBe('••••••••••••••••••ABCD');
  });

  it('builds a single path-safe secret name for valid UUIDs and rejects invalid IDs', () => {
    const name = licenseProductKeySecretName(LICENSE_ID.toUpperCase());
    expect(name).toBe(`${LICENSE_PRODUCT_KEY_SECRET_PREFIX}${LICENSE_ID}`);
    expect(name).not.toContain('/');
    expect(name).not.toContain('\\');
    expect(name).not.toContain('..');

    expect(() => licenseProductKeySecretName('../etc/passwd')).toThrow(LicenseServiceError);
    expect(() => licenseProductKeySecretName('not-a-uuid')).toThrow(LicenseServiceError);
  });
});

describe('license server actions (F045, F046, F051)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createTenantKnex.mockResolvedValue({ knex: mocks.knex, tenant: mocks.user.tenant });
  });

  it('enforces license RBAC permissions for every action', async () => {
    mocks.hasPermission.mockResolvedValue(false);

    expect(await listLicenses({})).toMatchObject({ permissionError: expect.stringContaining('read') });
    expect(mocks.hasPermission).toHaveBeenLastCalledWith(mocks.user, 'license', 'read');

    expect(await getLicense(LICENSE_ID)).toMatchObject({ permissionError: expect.stringContaining('read') });
    expect(mocks.hasPermission).toHaveBeenLastCalledWith(mocks.user, 'license', 'read');

    expect(await createLicense({ name: 'Adobe CC' })).toMatchObject({ permissionError: expect.stringContaining('create') });
    expect(mocks.hasPermission).toHaveBeenLastCalledWith(mocks.user, 'license', 'create');

    expect(await updateLicense(LICENSE_ID, { seats: 5 })).toMatchObject({ permissionError: expect.stringContaining('update') });
    expect(mocks.hasPermission).toHaveBeenLastCalledWith(mocks.user, 'license', 'update');

    expect(await deleteLicense(LICENSE_ID)).toMatchObject({ permissionError: expect.stringContaining('delete') });
    expect(mocks.hasPermission).toHaveBeenLastCalledWith(mocks.user, 'license', 'delete');

    expect(await listLicenseSeats(LICENSE_ID)).toMatchObject({ permissionError: expect.stringContaining('read') });
    expect(mocks.hasPermission).toHaveBeenLastCalledWith(mocks.user, 'license', 'read');

    expect(await checkOutLicenseSeat(LICENSE_ID, { holder: { kind: 'user', id: mocks.user.user_id } }))
      .toMatchObject({ permissionError: expect.stringContaining('check out') });
    expect(mocks.hasPermission).toHaveBeenLastCalledWith(mocks.user, 'license', 'update');

    expect(await checkInLicenseSeat(LICENSE_ID, CHECKOUT_ID))
      .toMatchObject({ permissionError: expect.stringContaining('check in') });
    expect(mocks.hasPermission).toHaveBeenLastCalledWith(mocks.user, 'license', 'update');

    expect(mocks.listLicensesService).not.toHaveBeenCalled();
    expect(mocks.createLicenseService).not.toHaveBeenCalled();
  });

  it('gates revealLicenseProductKey strictly on license:update (license:read alone is denied)', async () => {
    mocks.hasPermission.mockImplementation(async (_user: unknown, resource: string, action: string) =>
      resource === 'license' && action === 'read',
    );

    const denied = await revealLicenseProductKey(LICENSE_ID);
    expect(denied).toMatchObject({ permissionError: expect.stringContaining('reveal') });
    expect(mocks.revealLicenseProductKeyService).not.toHaveBeenCalled();

    mocks.hasPermission.mockImplementation(async (_user: unknown, resource: string, action: string) =>
      resource === 'license' && action === 'update',
    );
    mocks.revealLicenseProductKeyService.mockResolvedValue({
      license_id: LICENSE_ID,
      product_key: 'SECRET-KEY-9876',
    });

    const revealed = await revealLicenseProductKey(LICENSE_ID);
    expect(revealed).toEqual({
      license_id: LICENSE_ID,
      product_key: 'SECRET-KEY-9876',
    });
  });

  it('maps LicenseServiceError and AssetCheckoutError to structured actionError results', async () => {
    mocks.hasPermission.mockResolvedValue(true);
    mocks.deleteLicenseService.mockRejectedValue(
      new LicenseServiceError('license_has_open_seats', 'Cannot delete license while 1 seat(s) are checked out'),
    );
    const deleteResult = await deleteLicense(LICENSE_ID);
    expect(deleteResult).toMatchObject({
      actionError: expect.stringContaining('Cannot delete license'),
    });

    mocks.checkInLicenseSeatService.mockRejectedValue(
      new AssetCheckoutError('license_not_reassignable', 'License is not reassignable'),
    );
    const checkInResult = await checkInLicenseSeat(LICENSE_ID, CHECKOUT_ID);
    expect(checkInResult).toMatchObject({
      actionError: expect.stringContaining('not reassignable'),
    });
  });

  it('passes record-level asset read check to checkOutLicenseSeatService for asset holders', async () => {
    mocks.hasPermission.mockResolvedValue(true);
    mocks.createAssetReadContext.mockResolvedValue({ subject: {}, authorizationKernel: {}, requestCache: {} });
    mocks.isAssetReadAllowed.mockResolvedValue(false);
    const first = vi.fn().mockResolvedValue({ asset_id: ASSET_ID, client_id: '66666666-6666-6666-6666-666666666666' });
    const where = vi.fn().mockReturnValue({ first });
    const table = vi.fn().mockReturnValue({ where });
    mocks.tenantDb.mockReturnValue({ table });

    mocks.checkOutLicenseSeatService.mockImplementation(
      async (_knex: unknown, _tenant: string, _id: string, _input: unknown, opts: any) => {
        const readable = await opts.assertAssetHolderReadable({}, ASSET_ID);
        if (!readable) {
          throw new AssetCheckoutError('holder_not_found', `Asset holder "${ASSET_ID}" not found`);
        }
        return {};
      },
    );

    const result = await checkOutLicenseSeat(LICENSE_ID, {
      holder: { kind: 'asset', id: ASSET_ID },
    });

    expect(result).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });
    expect(mocks.isAssetReadAllowed).toHaveBeenCalledTimes(1);
  });

  it('passes client scope validation to createLicenseService and seat enrichment authorization to listLicenseSeatsService', async () => {
    mocks.hasPermission.mockResolvedValue(true);
    const permits = vi.fn().mockResolvedValue(false);
    const apply = vi.fn((q: unknown) => q);
    const narrowing = vi.fn().mockResolvedValue({ narrowed: true, apply });
    mocks.createClientScopeContext.mockResolvedValue({ permits, narrowing });
    mocks.createAssetReadContext.mockResolvedValue({ subject: {}, authorizationKernel: {}, requestCache: {} });
    mocks.isAssetReadAllowed.mockResolvedValue(false);

    mocks.createLicenseService.mockImplementation(
      async (_knex: unknown, _tenant: string, input: { client_id?: string | null }, opts: any) => {
        const ok = await opts.assertClientReadable({}, input.client_id);
        if (!ok) {
          throw new LicenseServiceError('invalid_client', `Client "${input.client_id}" not found`);
        }
        return {};
      },
    );

    const createResult = await createLicense({
      name: 'Scoped License',
      client_id: '66666666-6666-4666-8666-666666666666',
    });
    expect(createResult).toMatchObject({
      actionError: expect.stringContaining('Client "66666666-6666-4666-8666-666666666666" not found'),
    });
    expect(permits).toHaveBeenCalledWith('client', '66666666-6666-4666-8666-666666666666');

    mocks.listLicenseSeatsService.mockImplementation(
      async (_knex: unknown, _tenant: string, _id: string, opts: any) => {
        const dummyQuery = { id: 'q1' };
        await opts.enrichmentAuth.applyContactsNarrowing(dummyQuery);
        const assetAllowed = await opts.enrichmentAuth.isAssetReadable({ asset_id: ASSET_ID, client_id: null });
        expect(assetAllowed).toBe(false);
        return [];
      },
    );

    expect(await listLicenseSeats(LICENSE_ID)).toEqual([]);
    expect(narrowing).toHaveBeenCalledWith('contact', 'contacts');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(mocks.isAssetReadAllowed).toHaveBeenCalledTimes(1);
  });
});

describe('listAssetLicenseSeats (S19 / F049)', () => {
  const seat = {
    checkout_id: CHECKOUT_ID,
    license_id: LICENSE_ID,
    license_name: 'Office 365',
    reassignable: true,
    checked_out_at: '2026-12-01T10:00:00.000Z',
    expected_checkin_at: null,
  };

  function mockAsset(row: unknown) {
    const first = vi.fn().mockResolvedValue(row);
    const where = vi.fn().mockReturnValue({ first });
    mocks.tenantDb.mockReturnValue({ table: vi.fn().mockReturnValue({ where }) });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createTenantKnex.mockResolvedValue({ knex: mocks.knex, tenant: mocks.user.tenant });
    mocks.createAssetReadContext.mockResolvedValue({});
  });

  it('requires license:read before touching the database', async () => {
    mocks.hasPermission.mockResolvedValue(false);

    expect(await listAssetLicenseSeats(ASSET_ID)).toMatchObject({ permissionError: expect.stringContaining('read') });
    expect(mocks.hasPermission).toHaveBeenCalledWith(mocks.user, 'license', 'read');
    expect(mocks.listOpenLicenseSeatsForAssetService).not.toHaveBeenCalled();
  });

  it('fails closed as not found when the asset is missing or not readable by the caller', async () => {
    mocks.hasPermission.mockResolvedValue(true);

    mockAsset(undefined);
    expect(await listAssetLicenseSeats(ASSET_ID)).toMatchObject({ actionError: expect.stringMatching(/not found/i) });

    mockAsset({ asset_id: ASSET_ID, client_id: 'c1' });
    mocks.isAssetReadAllowed.mockResolvedValue(false);
    expect(await listAssetLicenseSeats(ASSET_ID)).toMatchObject({ actionError: expect.stringMatching(/not found/i) });
    expect(mocks.listOpenLicenseSeatsForAssetService).not.toHaveBeenCalled();
  });

  it('returns the held seats and reports check-in capability from license:update', async () => {
    mockAsset({ asset_id: ASSET_ID, client_id: 'c1' });
    mocks.isAssetReadAllowed.mockResolvedValue(true);
    mocks.listOpenLicenseSeatsForAssetService.mockResolvedValue([seat]);

    mocks.hasPermission.mockResolvedValue(true);
    expect(await listAssetLicenseSeats(ASSET_ID)).toEqual({ seats: [seat], can_check_in: true });
    expect(mocks.listOpenLicenseSeatsForAssetService).toHaveBeenCalledWith(mocks.knex, mocks.user.tenant, ASSET_ID);

    mocks.hasPermission.mockImplementation(async (_u: unknown, _r: string, action: string) => action === 'read');
    expect(await listAssetLicenseSeats(ASSET_ID)).toEqual({ seats: [seat], can_check_in: false });
  });

  it('reports no check-in capability and skips the update check when the asset holds no seats', async () => {
    mockAsset({ asset_id: ASSET_ID, client_id: 'c1' });
    mocks.isAssetReadAllowed.mockResolvedValue(true);
    mocks.hasPermission.mockResolvedValue(true);
    mocks.listOpenLicenseSeatsForAssetService.mockResolvedValue([]);

    expect(await listAssetLicenseSeats(ASSET_ID)).toEqual({ seats: [], can_check_in: false });
  });
});
