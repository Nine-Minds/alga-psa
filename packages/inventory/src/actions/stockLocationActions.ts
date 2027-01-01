'use server';

import { Knex } from 'knex';
import { withTransaction, createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { IStockLocation, StockLocationType } from '@alga-psa/types';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { queryStockLocation, queryStockLocations } from '../lib';

const LOCATION_TYPES: StockLocationType[] = ['warehouse', 'van', 'office', 'client_site', 'other'];

function normalizeOptionalId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function assertTenantClientExists(
  trx: Knex.Transaction,
  tenant: string,
  user: any,
  clientId: string,
): Promise<void> {
  const clientScope = await createClientScopeContext(trx, tenant, user as never);
  if (!(await clientScope.permits('client', clientId))) {
    throw new Error('Client not found');
  }
  const client = await trx('clients')
    .where({ tenant, client_id: clientId })
    .first<{ client_id: string }>('client_id');
  if (!client) {
    throw new Error('Client not found');
  }
}

async function hydrateAndFilterStockLocations(
  trx: Knex.Transaction,
  tenant: string,
  user: any,
  locations: IStockLocation[],
): Promise<IStockLocation[]> {
  const clientScope = await createClientScopeContext(trx, tenant, user as never);
  const clientIds = Array.from(
    new Set(
      locations
        .map((loc) => normalizeOptionalId(loc.client_id))
        .filter((id): id is string => id !== null),
    ),
  );
  if (clientIds.length === 0) {
    return locations.map((loc) => ({ ...loc, client_name: null }));
  }

  const narrowing = await clientScope.narrowing('client', 'c');
  const permittedRows = (await narrowing.apply(
    trx('clients as c')
      .where('c.tenant', tenant)
      .whereIn('c.client_id', clientIds)
      .select('c.client_id', 'c.client_name'),
  )) as Array<{ client_id: string; client_name: string | null }>;

  const clientNameById = new Map<string, string | null>(
    permittedRows.map((row) => [row.client_id, row.client_name ?? null]),
  );

  const visible: IStockLocation[] = [];
  for (const loc of locations) {
    const clientId = normalizeOptionalId(loc.client_id);
    if (!clientId) {
      visible.push({ ...loc, client_name: null });
      continue;
    }
    if (!clientNameById.has(clientId)) {
      continue;
    }
    visible.push({ ...loc, client_name: clientNameById.get(clientId) ?? null });
  }
  return visible;
}

async function assertLocationCanChangeClientOwnership(
  trx: Knex.Transaction,
  tenant: string,
  locationId: string,
): Promise<void> {
  const onHand = await trx('stock_levels')
    .where({ tenant, location_id: locationId })
    .andWhere('quantity_on_hand', '>', 0)
    .first('service_id');
  if (onHand) {
    throw new Error('Cannot change client ownership while location holds stock');
  }

  const units = await trx('stock_units')
    .where({ tenant, location_id: locationId })
    .whereIn('status', ['in_stock', 'allocated', 'in_transit'])
    .first('unit_id');
  if (units) {
    throw new Error('Cannot change client ownership while location holds units');
  }

  const openCheckout = await trx('checkouts')
    .where({
      tenant,
      item_kind: 'product',
      state: 'open',
      origin_stock_location_id: locationId,
    })
    .whereNull('checked_in_at')
    .first('checkout_id');
  if (openCheckout) {
    throw new Error('Cannot change client ownership while location has open product checkouts');
  }
}

const ADDRESS_FIELDS = [
  'address_line1',
  'address_line2',
  'city',
  'state_province',
  'postal_code',
  'country_code',
] as const;

/** Pull the address fields out of an input, trimming to null so blanks don't store empty strings. */
function pickAddress(input: Record<string, unknown>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const f of ADDRESS_FIELDS) {
    if (f in input) {
      const v = input[f];
      out[f] = typeof v === 'string' && v.trim() ? v.trim() : null;
    }
  }
  return out;
}

/**
 * Address columns ship in a migration; tolerate the brief window where the code is deployed but the
 * migration hasn't run yet (and this dev DB, where it can't be applied without the admin role). When
 * the columns are absent, address writes are skipped rather than erroring the whole create/edit.
 */
async function addressColumnsAvailable(trx: Knex | Knex.Transaction): Promise<boolean> {
  return trx.schema.hasColumn('stock_locations', 'address_line1');
}

async function requireLocationPerm(user: any, action: 'create' | 'read' | 'update' | 'delete'): Promise<void> {
  // stock_location permissions are read/update/create/delete; reads also allowed for inventory readers.
  if (!(await hasPermission(user, 'stock_location', action))) {
    throw new Error(`Permission denied: stock_location ${action} required`);
  }
}

export type StockLocationActionError = ActionMessageError | ActionPermissionError;

function stockLocationActionErrorFrom(error: unknown): StockLocationActionError | null {
  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied') || error.message === 'user is not logged in') {
      return permissionError(error.message);
    }

    switch (error.message) {
      case 'Location name is required':
        return actionError('Location name is required.', 'features/inventory:errors.stockLocations.nameRequired');
      case 'Location not found':
        return actionError('Location not found. It may have been updated or deleted. Please refresh and try again.', 'features/inventory:errors.stockLocations.notFound');
      case 'Client is required for a client-site location':
        return actionError('Select a client for a client-site stock location.', 'features/inventory:errors.stockLocations.clientRequired');
      case 'Client not found':
        return actionError('Selected client was not found. Please choose another client.', 'features/inventory:errors.stockLocations.clientNotFound');
      case 'Only client-site locations can belong to a client':
        return actionError('Only client-site locations can be assigned to a client.', 'features/inventory:errors.stockLocations.clientOnlyForClientSite');
      case 'Client-site locations cannot be the default location':
        return actionError('A client-site location cannot be set as the default stock location.', 'features/inventory:errors.stockLocations.clientSiteCannotBeDefault');
      case 'Cannot change client ownership while location holds stock':
        return actionError('Move all stock out of this location before changing its client ownership.', 'features/inventory:errors.stockLocations.cannotChangeOwnershipWithStock');
      case 'Cannot change client ownership while location holds units':
        return actionError('Move or retire all units from this location before changing its client ownership.', 'features/inventory:errors.stockLocations.cannotChangeOwnershipWithUnits');
      case 'Cannot change client ownership while location has open product checkouts':
        return actionError('Check in all open product checkouts from this location before changing its client ownership.', 'features/inventory:errors.stockLocations.cannotChangeOwnershipWithCheckouts');
      case 'Cannot deactivate a location that still holds stock':
        return actionError('Move all stock out of this location before deactivating it.', 'features/inventory:errors.stockLocations.moveStockBeforeDeactivate');
      case 'Cannot deactivate a location that still holds units':
        return actionError('Move or retire all units from this location before deactivating it.', 'features/inventory:errors.stockLocations.moveUnitsBeforeDeactivate');
      default:
        if (error.message.startsWith('Invalid location_type:')) {
          return actionError('Choose a valid location type.', 'features/inventory:errors.stockLocations.invalidType');
        }
    }
  }

  const dbError = error as { code?: string };
  if (dbError?.code === '23503') {
    return actionError('One of the selected location records is no longer valid. Please refresh and try again.', 'features/inventory:errors.stockLocations.recordInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('A location with these details already exists.', 'features/inventory:errors.stockLocations.duplicate');
  }

  return null;
}

async function withStockLocationActionErrors<T>(work: () => Promise<T>): Promise<T | StockLocationActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = stockLocationActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

export const listStockLocations = withAuth(
  async (
    user,
    { tenant },
    opts?: { includeInactive?: boolean; includeStock?: boolean },
  ): Promise<IStockLocation[] | StockLocationActionError> => {
    return withStockLocationActionErrors(async () => {
      await requireLocationPerm(user, 'read');
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
        const rows = await queryStockLocations(trx, tenant, opts);
        return hydrateAndFilterStockLocations(trx, tenant, user, rows);
      });
    });
  },
);

export const getStockLocation = withAuth(
  async (user, { tenant }, locationId: string): Promise<IStockLocation | null | StockLocationActionError> => {
    return withStockLocationActionErrors(async () => {
      await requireLocationPerm(user, 'read');
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
        const row = await queryStockLocation(trx, tenant, locationId);
        if (!row) return null;
        const [hydrated] = await hydrateAndFilterStockLocations(trx, tenant, user, [row]);
        return hydrated ?? null;
      });
    });
  },
);

export const createStockLocation = withAuth(
  async (
    user,
    { tenant },
    input: {
      name: string;
      location_type?: StockLocationType;
      client_id?: string | null;
      assigned_user_id?: string | null;
      manager_user_id?: string | null;
      is_default?: boolean;
    } & Partial<Record<(typeof ADDRESS_FIELDS)[number], string | null>>,
  ): Promise<IStockLocation | StockLocationActionError> => {
    return withStockLocationActionErrors(async () => {
      await requireLocationPerm(user, 'create');
      const name = (input.name ?? '').trim();
      if (!name) throw new Error('Location name is required');
      const locationType: StockLocationType = input.location_type ?? 'warehouse';
      if (!LOCATION_TYPES.includes(locationType)) throw new Error(`Invalid location_type: ${locationType}`);

      const rawClientId = normalizeOptionalId(input.client_id);
      if (locationType === 'client_site') {
        if (!rawClientId) throw new Error('Client is required for a client-site location');
        if (input.is_default) throw new Error('Client-site locations cannot be the default location');
      } else if (rawClientId !== null) {
        throw new Error('Only client-site locations can belong to a client');
      }

      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
        if (locationType === 'client_site' && rawClientId) {
          await assertTenantClientExists(trx, tenant, user, rawClientId);
        }
        // Enforce a single default per tenant: clear the existing default first.
        if (input.is_default) {
          await trx('stock_locations').where({ tenant, is_default: true }).update({ is_default: false, updated_at: trx.fn.now() });
        }
        const [row] = await trx('stock_locations')
          .insert({
            tenant,
            name,
            location_type: locationType,
            client_id: locationType === 'client_site' ? rawClientId : null,
            assigned_user_id: input.assigned_user_id ?? null,
            manager_user_id: input.manager_user_id ?? null,
            is_default: locationType === 'client_site' ? false : (input.is_default ?? false),
            is_active: true,
            ...((await addressColumnsAvailable(trx)) ? pickAddress(input) : {}),
          })
          .returning('*');
        const [hydrated] = await hydrateAndFilterStockLocations(trx, tenant, user, [row as IStockLocation]);
        return (hydrated ?? row) as IStockLocation;
      });
    });
  },
);

export const updateStockLocation = withAuth(
  async (
    user,
    { tenant },
    locationId: string,
    patch: Partial<Pick<IStockLocation, 'name' | 'location_type' | 'client_id' | 'assigned_user_id' | 'manager_user_id' | 'is_default' | 'is_active' | (typeof ADDRESS_FIELDS)[number]>>,
  ): Promise<IStockLocation | StockLocationActionError> => {
    return withStockLocationActionErrors(async () => {
      await requireLocationPerm(user, 'update');
      if (patch.location_type && !LOCATION_TYPES.includes(patch.location_type)) {
        throw new Error(`Invalid location_type: ${patch.location_type}`);
      }
      if ('name' in patch && !(patch.name ?? '').trim()) {
        throw new Error('Location name is required');
      }
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
        const existing = await trx('stock_locations')
          .where({ tenant, location_id: locationId })
          .forUpdate()
          .first<IStockLocation>();
        if (!existing) throw new Error('Location not found');

        const existingClientId = normalizeOptionalId(existing.client_id);
        if (existingClientId) {
          const clientScope = await createClientScopeContext(trx, tenant, user as never);
          if (!(await clientScope.permits('client', existingClientId))) {
            throw new Error('Location not found');
          }
        }

        const nextLocationType: StockLocationType = patch.location_type ?? existing.location_type;
        const hasClientPatch = 'client_id' in patch;
        const requestedClientId = hasClientPatch
          ? normalizeOptionalId(patch.client_id)
          : existingClientId;

        if (nextLocationType === 'client_site') {
          if (!requestedClientId) {
            throw new Error('Client is required for a client-site location');
          }
          if (patch.is_default === true || (existing.is_default && patch.is_default !== false)) {
            throw new Error('Client-site locations cannot be the default location');
          }
          await assertTenantClientExists(trx, tenant, user, requestedClientId);
        } else if (hasClientPatch && requestedClientId !== null) {
          throw new Error('Only client-site locations can belong to a client');
        }

        const nextClientId = nextLocationType === 'client_site' ? requestedClientId : null;
        const ownershipChanged =
          existingClientId !== nextClientId ||
          (existing.location_type === 'client_site') !== (nextLocationType === 'client_site');

        if (ownershipChanged) {
          await assertLocationCanChangeClientOwnership(trx, tenant, locationId);
        }

        if (patch.is_default === true) {
          await trx('stock_locations')
            .where({ tenant, is_default: true })
            .andWhereNot({ location_id: locationId })
            .update({ is_default: false, updated_at: trx.fn.now() });
        }
        const update: Record<string, unknown> = {
          updated_at: trx.fn.now(),
          ...((await addressColumnsAvailable(trx)) ? pickAddress(patch as Record<string, unknown>) : {}),
        };
        for (const k of ['name', 'location_type', 'assigned_user_id', 'manager_user_id', 'is_default', 'is_active'] as const) {
          if (k in patch) update[k] = (patch as any)[k];
        }
        if (hasClientPatch || existingClientId !== nextClientId) {
          update.client_id = nextClientId;
        }
        if (nextLocationType === 'client_site') {
          update.is_default = false;
        }
        if (typeof update.name === 'string') update.name = (update.name as string).trim();
        const [row] = await trx('stock_locations').where({ tenant, location_id: locationId }).update(update).returning('*');
        if (!row) throw new Error('Location not found');
        const [hydrated] = await hydrateAndFilterStockLocations(trx, tenant, user, [row as IStockLocation]);
        return (hydrated ?? row) as IStockLocation;
      });
    });
  },
);

/**
 * Deactivate a location. Guarded: cannot deactivate a location that still holds
 * sellable stock or has units physically present.
 */
export const deactivateStockLocation = withAuth(
  async (user, { tenant }, locationId: string): Promise<IStockLocation | StockLocationActionError> => {
    return withStockLocationActionErrors(async () => {
      await requireLocationPerm(user, 'update');
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
        const existing = await trx('stock_locations')
          .where({ tenant, location_id: locationId })
          .first<Pick<IStockLocation, 'location_id' | 'client_id'>>('location_id', 'client_id');
        if (!existing) throw new Error('Location not found');
        const existingClientId = normalizeOptionalId(existing.client_id);
        if (existingClientId) {
          const clientScope = await createClientScopeContext(trx, tenant, user as never);
          if (!(await clientScope.permits('client', existingClientId))) {
            throw new Error('Location not found');
          }
        }

        const onHand = await trx('stock_levels')
          .where({ tenant, location_id: locationId })
          .andWhere('quantity_on_hand', '>', 0)
          .first();
        if (onHand) throw new Error('Cannot deactivate a location that still holds stock');

        const units = await trx('stock_units')
          .where({ tenant, location_id: locationId })
          .whereIn('status', ['in_stock', 'allocated', 'in_transit'])
          .first();
        if (units) throw new Error('Cannot deactivate a location that still holds units');

        // C4: client-owned equipment held at this location is not stock, but it is physically here.
        // Keyed off the open custody episode (closed_at IS NULL), never off assets.status.
        const custody = await trx('asset_custody')
          .where({ tenant, location_id: locationId })
          .whereNull('closed_at')
          .first('custody_id');
        if (custody) throw new Error('Cannot deactivate a location that still holds client equipment in custody');

        const [row] = await trx('stock_locations')
          .where({ tenant, location_id: locationId })
          .update({ is_active: false, updated_at: trx.fn.now() })
          .returning('*');
        if (!row) throw new Error('Location not found');
        return row as IStockLocation;
      });
    });
  },
);
