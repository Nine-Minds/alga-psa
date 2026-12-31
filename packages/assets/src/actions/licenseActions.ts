'use server';

import { ZodError } from 'zod';
import type { Knex } from 'knex';
import { withAuth, hasPermission } from '@alga-psa/auth';
import {
  createAssetReadContext,
  isAssetReadAllowed,
  type AssetAuthUser,
  type AssetAuthorizationInput,
} from '@alga-psa/authorization/assetReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import type {
  AssetLicenseSeatsResult,
  CheckInLicenseSeatInput,
  CheckOutLicenseSeatInput,
  CreateSoftwareLicenseInput,
  IUserWithRoles,
  LicenseProductKeyRevealResult,
  LicenseSeatStatusFilter,
  ListSoftwareLicensesFilters,
  SoftwareLicenseListResult,
  SoftwareLicenseSeat,
  SoftwareLicenseView,
  UpdateSoftwareLicenseInput,
} from '@alga-psa/types';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  checkInLicenseSeatService,
  checkOutLicenseSeatService,
  createLicenseService,
  deleteLicenseService,
  getLicenseService,
  listLicenseSeatsService,
  listLicensesService,
  listOpenLicenseSeatsForAssetService,
  revealLicenseProductKeyService,
  updateLicenseService,
  type SeatEnrichmentAuthorization,
} from '../lib/licenses/service';
import {
  assetActionErrorFrom,
  assetValidationError,
  type AssetActionError,
} from './assetActionErrors';

function mapLicenseActionError(error: unknown): AssetActionError {
  if (error instanceof ZodError) {
    return assetValidationError(
      error.issues.map((issue) => ({
        code: issue.code,
        path: issue.path.filter(
          (segment): segment is string | number => typeof segment === 'string' || typeof segment === 'number',
        ),
        message: issue.message,
      })),
    );
  }
  const expected = assetActionErrorFrom(error);
  if (expected) {
    return expected;
  }
  throw error;
}

export const listLicenses = withAuth(async (
  user,
  { tenant },
  filters: ListSoftwareLicensesFilters = {},
): Promise<SoftwareLicenseListResult | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'read'))) {
    return permissionError('Permission denied: Cannot read software licenses');
  }

  const { knex } = await createTenantKnex();
  try {
    return await listLicensesService(knex, tenant, filters);
  } catch (error) {
    return mapLicenseActionError(error);
  }
});

export const getLicense = withAuth(async (
  user,
  { tenant },
  licenseId: string,
): Promise<SoftwareLicenseView | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'read'))) {
    return permissionError('Permission denied: Cannot read software licenses');
  }

  const { knex } = await createTenantKnex();
  try {
    return await getLicenseService(knex, tenant, licenseId);
  } catch (error) {
    return mapLicenseActionError(error);
  }
});

function buildClientScopeValidator(tenant: string, user: IUserWithRoles) {
  return async (trx: Knex.Transaction, clientId: string): Promise<boolean> => {
    const clientScope = await createClientScopeContext(trx, tenant, user);
    return clientScope.permits('client', clientId);
  };
}

function buildSeatEnrichmentAuth(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
): SeatEnrichmentAuthorization {
  return {
    applyContactsNarrowing: async (query) => {
      const clientScope = await createClientScopeContext(knex, tenant, user);
      const narrowing = await clientScope.narrowing('contact', 'contacts');
      narrowing.apply(query);
    },
    isAssetReadable: async (asset) => {
      const readContext = await createAssetReadContext(knex, tenant, user as AssetAuthUser);
      return isAssetReadAllowed(knex, tenant, readContext, asset);
    },
  };
}

export const createLicense = withAuth(async (
  user,
  { tenant },
  input: CreateSoftwareLicenseInput,
): Promise<SoftwareLicenseView | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'create'))) {
    return permissionError('Permission denied: Cannot create software licenses');
  }

  const { knex } = await createTenantKnex();
  try {
    return await createLicenseService(knex, tenant, input, {
      assertClientReadable: buildClientScopeValidator(tenant, user),
    });
  } catch (error) {
    return mapLicenseActionError(error);
  }
});

export const updateLicense = withAuth(async (
  user,
  { tenant },
  licenseId: string,
  input: UpdateSoftwareLicenseInput,
): Promise<SoftwareLicenseView | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'update'))) {
    return permissionError('Permission denied: Cannot update software licenses');
  }

  const { knex } = await createTenantKnex();
  try {
    return await updateLicenseService(knex, tenant, licenseId, input, {
      assertClientReadable: buildClientScopeValidator(tenant, user),
    });
  } catch (error) {
    return mapLicenseActionError(error);
  }
});

export const deleteLicense = withAuth(async (
  user,
  { tenant },
  licenseId: string,
): Promise<{ deleted: true; license_id: string } | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'delete'))) {
    return permissionError('Permission denied: Cannot delete software licenses');
  }

  const { knex } = await createTenantKnex();
  try {
    return await deleteLicenseService(knex, tenant, licenseId);
  } catch (error) {
    return mapLicenseActionError(error);
  }
});

export const revealLicenseProductKey = withAuth(async (
  user,
  { tenant },
  licenseId: string,
): Promise<LicenseProductKeyRevealResult | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'update'))) {
    return permissionError('Permission denied: Cannot reveal software license product keys');
  }

  const { knex } = await createTenantKnex();
  try {
    return await revealLicenseProductKeyService(knex, tenant, licenseId);
  } catch (error) {
    return mapLicenseActionError(error);
  }
});

export const listLicenseSeats = withAuth(async (
  user,
  { tenant },
  licenseId: string,
  options?: { status?: LicenseSeatStatusFilter },
): Promise<SoftwareLicenseSeat[] | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'read'))) {
    return permissionError('Permission denied: Cannot read software license seats');
  }

  const { knex } = await createTenantKnex();
  try {
    return await listLicenseSeatsService(knex, tenant, licenseId, {
      ...options,
      enrichmentAuth: buildSeatEnrichmentAuth(knex, tenant, user),
    });
  } catch (error) {
    return mapLicenseActionError(error);
  }
});

export const checkOutLicenseSeat = withAuth(async (
  user,
  { tenant },
  licenseId: string,
  input: CheckOutLicenseSeatInput,
): Promise<SoftwareLicenseSeat | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'update'))) {
    return permissionError('Permission denied: Cannot check out software license seats');
  }

  const { knex } = await createTenantKnex();
  try {
    return await checkOutLicenseSeatService(knex, tenant, licenseId, input, {
      actorUserId: user.user_id,
      defaultSource: 'manual',
      assertAssetHolderReadable: async (trx, assetId) => {
        const holderAsset = await tenantDb(trx, tenant)
          .table('assets')
          .where({ asset_id: assetId })
          .first<AssetAuthorizationInput>('asset_id', 'client_id');
        if (!holderAsset) {
          return false;
        }
        const readContext = await createAssetReadContext(trx, tenant, user as AssetAuthUser);
        return isAssetReadAllowed(trx, tenant, readContext, holderAsset);
      },
      enrichmentAuth: buildSeatEnrichmentAuth(knex, tenant, user),
    });
  } catch (error) {
    return mapLicenseActionError(error);
  }
});

export const checkInLicenseSeat = withAuth(async (
  user,
  { tenant },
  licenseId: string,
  checkoutId: string,
  input?: CheckInLicenseSeatInput,
): Promise<SoftwareLicenseSeat | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'update'))) {
    return permissionError('Permission denied: Cannot check in software license seats');
  }

  const { knex } = await createTenantKnex();
  try {
    return await checkInLicenseSeatService(knex, tenant, licenseId, checkoutId, input, {
      actorUserId: user.user_id,
      enrichmentAuth: buildSeatEnrichmentAuth(knex, tenant, user),
    });
  } catch (error) {
    return mapLicenseActionError(error);
  }
});

/**
 * Open license seats held by an asset, for the asset detail page. Requires `license:read`
 * and read access to the asset itself (same asset-read authorization as seat holder enrichment).
 */
export const listAssetLicenseSeats = withAuth(async (
  user,
  { tenant },
  assetId: string,
): Promise<AssetLicenseSeatsResult | AssetActionError> => {
  if (!(await hasPermission(user, 'license', 'read'))) {
    return permissionError('Permission denied: Cannot read software license seats');
  }

  const { knex } = await createTenantKnex();
  try {
    const asset = await tenantDb(knex, tenant)
      .table('assets')
      .where({ asset_id: assetId })
      .first<AssetAuthorizationInput>('asset_id', 'client_id');
    if (!asset) {
      return actionError('Asset not found');
    }
    const readContext = await createAssetReadContext(knex, tenant, user as AssetAuthUser);
    if (!(await isAssetReadAllowed(knex, tenant, readContext, asset))) {
      return actionError('Asset not found');
    }

    const seats = await listOpenLicenseSeatsForAssetService(knex, tenant, assetId);
    const canCheckIn = seats.length > 0 && (await hasPermission(user, 'license', 'update'));
    return { seats, can_check_in: canCheckIn };
  } catch (error) {
    return mapLicenseActionError(error);
  }
});
