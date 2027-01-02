'use server';

import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import type { ClientLocationContact } from '@alga-psa/types';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { BillingProfileAssignmentError } from '@alga-psa/shared/billingClients/billingProfileAssignment';
import type { IClientLocation } from '@alga-psa/types';
import { withAuth } from '@alga-psa/auth';
import { withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { revalidatePath } from 'next/cache';
import { assertMspOrClientPortalOwnClientPermission, assertMspPermission, hasMspPermission } from '../lib/authHelpers';
import {
  createLocation,
  deleteLocation,
  updateLocation,
} from '../models/clientLocation';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  clientLocationCoreFieldsSchema,
  isUnchangedFromStored,
  normalizePhone,
  parseSubmittedFields
} from '@alga-psa/validation';
import { isStructuralFailure, type StructuralResult } from '../lib/structuralResult';

type ClientLocationActionError = ActionMessageError | ActionPermissionError;

/** Carries a structural failure out of the transaction without rolling into a 500. */
class StructuralLocationError extends Error {
  constructor(readonly actionError: ClientLocationActionError) {
    super('Structural validation failed');
  }
}

/**
 * Structural validation, applied on write only. Pass `existing` on an update so a
 * value that arrives unchanged is left exactly as stored — neither re-validated nor
 * re-normalized — and a location that predates the schema stays editable.
 *
 * A location knows its country, so a national number is normalized against it
 * before the schema sees it rather than being kept verbatim.
 */
function applyLocationStructuralSchema<T extends Record<string, any>>(
  payload: T,
  countryCode?: string | null,
  existing?: Record<string, unknown> | null
): StructuralResult<T, ClientLocationActionError> {
  const candidate: Record<string, unknown> = { ...payload };
  for (const field of ['phone', 'fax'] as const) {
    const value = candidate[field];
    if (existing && isUnchangedFromStored(value, existing[field])) {
      continue;
    }
    if (typeof value === 'string' && value.trim()) {
      const normalized = normalizePhone(value, { defaultCountry: countryCode });
      if (!normalized.error) {
        candidate[field] = normalized.value;
        const extensionField = `${field}_extension` as const;
        if (normalized.extension && !candidate[extensionField]) {
          candidate[extensionField] = normalized.extension;
        }
      }
    }
  }

  const result = parseSubmittedFields(clientLocationCoreFieldsSchema, candidate, { existing });
  if (!result.success) {
    return { ok: false, error: actionError(result.error ?? 'Invalid location data') };
  }
  return { ok: true, data: { ...payload, ...(result.data ?? {}) } };
}

function clientLocationActionErrorFrom(error: unknown): ClientLocationActionError | null {
  if (error instanceof StructuralLocationError) {
    return error.actionError;
  }
  if (error instanceof BillingProfileAssignmentError) {
    const key = error.code === 'noOwningClient' ? 'recordNotFound' : error.code;
    return actionError(error.message, `msp/clients:errors.billingProfile.${key}`);
  }
  if (error instanceof Error) {
    if (error.message.includes('Permission denied')) {
      return permissionError(error.message);
    }
    if (error instanceof RecordMutationNotFoundError || error.message === 'Active location not found' || error.message === 'Location not found') {
      return actionError('Location not found or is no longer active.', 'msp/clients:errors.location.notFound');
    }
    if (error.message === 'Cannot unset default: no other active location available') {
      return actionError('Add another active location or choose a different default before unsetting this location as the default.', 'msp/clients:errors.location.defaultRequired');
    }
    if (error.message === 'A default location must be active') {
      return actionError(error.message);
    }
    if (error.message.startsWith('Cannot delete location: it has associated ')) {
      return actionError(error.message);
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required location field: ${dbError.column}.`,
          'msp/clients:errors.location.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required location field.', 'msp/clients:errors.location.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected client, country, tax region, or related location data is no longer valid. Please refresh and try again.', 'msp/clients:errors.location.referenceInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('A conflicting location record already exists. Please refresh locations and try again.', 'msp/clients:errors.location.duplicate');
  }
  if (dbError?.code === '23514') {
    return actionError('Invalid location data provided. Please check the address and contact fields.', 'msp/clients:errors.location.invalidData');
  }

  return null;
}

export const getClientLocations = withAuth(async (user, { tenant }, clientId: string): Promise<IClientLocation[] | ClientLocationActionError> => {
  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertMspOrClientPortalOwnClientPermission(
        user,
        tenant,
        clientId,
        'client',
        'read',
        'Permission denied: Cannot read client locations',
        trx
      );

      const locations = await tenantDb(trx, tenant).table<IClientLocation>('client_locations')
        .where({
          client_id: clientId,
          is_active: true
        })
        .orderBy('is_default', 'desc')
        .orderBy('location_name', 'asc');

      return locations;
    });
  } catch (error) {
    const expected = clientLocationActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export type { ClientLocationContact } from '@alga-psa/types';

async function readClientLocationContacts(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  locationIds?: string[],
): Promise<Record<string, ClientLocationContact[]>> {
  const db = tenantDb(trx, tenant);
  const query = db.table('contact_locations as cl');
  db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'cl.contact_name_id');
  db.tenantJoin(query, 'client_locations as loc', 'loc.location_id', 'cl.location_id');

  if (locationIds) {
    query.whereIn('cl.location_id', locationIds);
  }

  const rows = await query
    .where('loc.client_id', clientId)
    .select('cl.location_id', 'c.contact_name_id', 'c.full_name', 'cl.is_primary')
    .orderBy('c.full_name', 'asc') as Array<ClientLocationContact & { location_id: string }>;

  const byLocation: Record<string, ClientLocationContact[]> = {};
  for (const row of rows) {
    (byLocation[row.location_id] ??= []).push({
      contact_name_id: row.contact_name_id,
      full_name: row.full_name,
      is_primary: Boolean(row.is_primary),
    });
  }
  return byLocation;
}

/**
 * Who works at each of a client's locations, in one batched read for the whole Locations tab, so
 * the count chip on every card costs a single query rather than one per card.
 *
 * Reading it is reading the client's contact list, so it asks for contact read on top of client
 * read, and only an MSP user may: a portal user has no business with a roster of their colleagues'
 * names, and the links the chip expands to are MSP pages.
 */
export const getClientLocationContacts = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<Record<string, ClientLocationContact[]> | ClientLocationActionError> => {
  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertMspPermission(
        user,
        'client',
        'read',
        'Permission denied: Cannot read client locations',
        trx
      );
      await assertMspPermission(
        user,
        'contact',
        'read',
        'Permission denied: Cannot read contacts',
        trx
      );

      return readClientLocationContacts(trx, tenant, clientId);
    });
  } catch (error) {
    const expected = clientLocationActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getClientLocation = withAuth(async (user, { tenant }, locationId: string): Promise<IClientLocation | null | ClientLocationActionError> => {
  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      const locationScope = await db.table<IClientLocation>('client_locations')
        .select('client_id')
        .where({
          location_id: locationId,
        })
        .first();

      if (!locationScope) {
        return null;
      }

      await assertMspOrClientPortalOwnClientPermission(
        user,
        tenant,
        locationScope.client_id,
        'client',
        'read',
        'Permission denied: Cannot read client locations',
        trx
      );

      const location = await db.table<IClientLocation>('client_locations')
        .where({
          location_id: locationId,
        })
        .first();

      return location || null;
    });
  } catch (error) {
    const expected = clientLocationActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const createClientLocation = withAuth(async (
  user,
  { tenant },
  clientId: string,
  locationData: Omit<IClientLocation, 'location_id' | 'tenant' | 'created_at' | 'updated_at'>
): Promise<IClientLocation | ClientLocationActionError> => {
  const { knex } = await createTenantKnex();

  const structural = applyLocationStructuralSchema(locationData, locationData.country_code);
  if (isStructuralFailure(structural)) {
    return structural.error;
  }
  const validatedLocationData = structural.data;

  let newLocation: IClientLocation;
  try {
    newLocation = await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertMspOrClientPortalOwnClientPermission(
        user,
        tenant,
        clientId,
        'client',
        'update',
        'Permission denied: Cannot update client locations',
        trx
      );
      await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'client', action: 'update', recordId: clientId,
      });

      return createLocation(trx, tenant, clientId, validatedLocationData, { actorUserId: user.user_id });
    });
  } catch (error) {
    const expected = clientLocationActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }

  revalidatePath(`/msp/clients/${clientId}`);
  revalidatePath('/client-portal/client-settings');

  return newLocation;
});

export const updateClientLocation = withAuth(async (
  user,
  { tenant },
  locationId: string,
  locationData: Partial<Omit<IClientLocation, 'location_id' | 'tenant' | 'client_id' | 'created_at'>>
): Promise<IClientLocation | ClientLocationActionError> => {
  const { knex } = await createTenantKnex();

  let updatedLocation: IClientLocation;
  try {
    updatedLocation = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      const existingLocation = await db.table<IClientLocation>('client_locations')
        .select('client_id', 'country_code', 'email', 'phone', 'phone_extension', 'fax', 'fax_extension')
        .where({
          location_id: locationId,
          is_active: true
        })
        .first();

      if (!existingLocation) {
        throw new Error('Active location not found');
      }

      await assertMspOrClientPortalOwnClientPermission(
        user,
        tenant,
        existingLocation.client_id,
        'client',
        'update',
        'Permission denied: Cannot update client locations',
        trx
      );
      await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'client', action: 'update', recordId: existingLocation.client_id,
      });

      const structural = applyLocationStructuralSchema(
        locationData,
        locationData.country_code ?? existingLocation.country_code,
        existingLocation as unknown as Record<string, unknown>
      );
      if (isStructuralFailure(structural)) {
        throw new StructuralLocationError(structural.error);
      }

      return updateLocation(
        trx,
        tenant,
        existingLocation.client_id,
        locationId,
        structural.data,
        { actorUserId: user.user_id }
      );
    });
  } catch (error) {
    const expected = clientLocationActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }

  revalidatePath(`/msp/clients/${updatedLocation.client_id}`);
  revalidatePath('/client-portal/client-settings');

  return updatedLocation;
});

export const deleteClientLocation = withAuth(async (user, { tenant }, locationId: string): Promise<void | ClientLocationActionError> => {
  const { knex } = await createTenantKnex();

  let clientId: string;
  try {
    clientId = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      const location = await db.table<IClientLocation>('client_locations')
        .select('client_id')
        .where({
          location_id: locationId,
        })
        .first();

      if (!location) {
        throw new Error('Location not found');
      }

      await assertMspOrClientPortalOwnClientPermission(
        user,
        tenant,
        location.client_id,
        'client',
        'update',
        'Permission denied: Cannot update client locations',
        trx
      );
      await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'client', action: 'update', recordId: location.client_id,
      });

      await deleteLocation(trx, tenant, location.client_id, locationId, { actorUserId: user.user_id });

      return location.client_id;
    });
  } catch (error) {
    const expected = clientLocationActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }

  revalidatePath(`/msp/clients/${clientId}`);
  revalidatePath('/client-portal/client-settings');
});

export const setDefaultClientLocation = withAuth(async (user, { tenant }, locationId: string): Promise<void | ClientLocationActionError> => {
  const { knex } = await createTenantKnex();

  let clientId: string;
  try {
    clientId = await withTransaction(knex, async (trx: Knex.Transaction) => {
      // Get the location to find its client_id
      // Only active locations can be set as default
      const db = tenantDb(trx, tenant);

      const location = await db.table<IClientLocation>('client_locations')
        .select('client_id')
        .where({
          location_id: locationId,
          is_active: true
        })
        .first();

      if (!location) {
        throw new Error('Active location not found');
      }

      await assertMspOrClientPortalOwnClientPermission(
        user,
        tenant,
        location.client_id,
        'client',
        'update',
        'Permission denied: Cannot update client locations',
        trx
      );
      await authorizeRecordMutation(trx, {
        tenant, user, resourceType: 'client', action: 'update', recordId: location.client_id,
      });

      await updateLocation(trx, tenant, location.client_id, locationId, { is_default: true }, { actorUserId: user.user_id });

      return location.client_id;
    });
  } catch (error) {
    const expected = clientLocationActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }

  revalidatePath(`/msp/clients/${clientId}`);
  revalidatePath('/client-portal/client-settings');
});

export const getDefaultClientLocation = withAuth(async (user, { tenant }, clientId: string): Promise<IClientLocation | null> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    await assertMspOrClientPortalOwnClientPermission(
      user,
      tenant,
      clientId,
      'client',
      'read',
      'Permission denied: Cannot read client locations',
      trx
    );

    const location = await tenantDb(trx, tenant).table<IClientLocation>('client_locations')
      .where({
        client_id: clientId,
        is_default: true,
        is_active: true
      })
      .first();

    return location || null;
  });
});

export interface ClientLocationsWithContacts {
  locations: IClientLocation[];
  contactsByLocation: Record<string, ClientLocationContact[]>;
}

/**
 * Single-round-trip read for the MSP Client Locations view: loads active locations
 * and (when the caller also holds MSP `contact:read`) the contacts at each location
 * in one transaction. Strictly MSP-only — client portal callers use `getClientLocations`
 * with `showContacts={false}` and are refused here.
 */
export const getClientLocationsWithContacts = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<ClientLocationsWithContacts | ClientLocationActionError> => {
  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertMspPermission(
        user,
        'client',
        'read',
        'Permission denied: Cannot read client locations',
        trx
      );

      const db = tenantDb(trx, tenant);
      const locations = await db.table<IClientLocation>('client_locations')
        .where({
          client_id: clientId,
          is_active: true
        })
        .orderBy('is_default', 'desc')
        .orderBy('location_name', 'asc');

      if (locations.length === 0) {
        return { locations, contactsByLocation: {} };
      }

      // A failed PostgreSQL query aborts its transaction. Roll back the optional
      // work to a savepoint so the authorized location read can still commit.
      try {
        const contactsByLocation = await trx.transaction(async (contactTrx) => {
          if (!await hasMspPermission(user, 'contact', 'read', contactTrx)) return {};
          return readClientLocationContacts(
            contactTrx,
            tenant,
            clientId,
            locations.map((location) => location.location_id),
          );
        });
        return { locations, contactsByLocation };
      } catch (error) {
        console.warn('[getClientLocationsWithContacts] Optional contact lookup failed', error);
        return { locations, contactsByLocation: {} };
      }
    });
  } catch (error) {
    const expected = clientLocationActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
