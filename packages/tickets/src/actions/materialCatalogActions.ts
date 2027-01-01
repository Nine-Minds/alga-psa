'use server';

import { catalogCostPolicyForUser } from '@alga-psa/auth/lib/catalogCostPolicy';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { IService, IServicePrice, ITicketMaterial, IStockUnit, TicketMaterialBillingMode, AssetOwnership } from '@alga-psa/types';
import { isMspPrincipalUserType } from '@alga-psa/types';
import type { Knex } from 'knex';
import {
  addMaterial,
  deleteMaterial,
  listMaterials,
  MaterialValidationError,
  queryActiveClientContracts,
  validateTicketMaterialBilling,
  queryAvailableStockUnits,
  queryCatalogPickerItems,
  queryServicePrices,
  recordStockConsumption,
  recordStockMovement,
  collectStockLowSignalAfterConsume,
  publishInventoryEvent,
} from '@alga-psa/inventory/lib';
import { z } from 'zod';
import { InsufficientStockError, stockConflictResultFrom } from '@alga-psa/inventory/lib/consume';
import type { StockConflictResult } from '@alga-psa/inventory/lib/stockConflict';
import {
  authorizeTicketRecordAccess,
  TicketRecordAccessDeniedError,
  TicketRecordNotFoundError,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import {
  actionError,
  CodedError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
  type ActionMessageErrorShape,
  type ActionPermissionErrorShape,
} from '@alga-psa/ui/lib/errorHandling';
import { MATERIAL_CONTRACT_UNAVAILABLE_KEY, MATERIAL_CONTRACT_UNAVAILABLE_MESSAGE } from '../lib/ticketMaterialErrors';

type TicketMaterialActionError = ActionMessageError | ActionPermissionError;

function ticketMaterialActionErrorFrom(error: unknown): TicketMaterialActionError | null {
  if (error instanceof TicketRecordAccessDeniedError) {
    return permissionError(error.message);
  }
  if (error instanceof MaterialValidationError && error.path === 'contract_id') {
    return actionError(MATERIAL_CONTRACT_UNAVAILABLE_MESSAGE, MATERIAL_CONTRACT_UNAVAILABLE_KEY);
  }
  if (error instanceof Error) {
    if (error instanceof CodedError && error.code === 'TICKET_MATERIAL_EDIT') {
      return actionError(error.message, error.messageKey);
    }
    if (
      error instanceof MaterialValidationError ||
      error instanceof InsufficientStockError ||
      error.message === 'Cannot delete a billed material.'
    ) {
      return actionError(error.message);
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected material values is invalid. Please refresh and try again.', 'features/tickets:errors.material.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required material field: ${dbError.column}.`,
          'features/tickets:errors.material.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required material field.', 'features/tickets:errors.material.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected ticket, client, product, or stock unit is no longer valid. Please refresh and try again.', 'features/tickets:errors.material.referenceInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('This material conflicts with an existing ticket material or stock assignment. Please refresh and try again.', 'features/tickets:errors.material.conflict');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the material values is not allowed. Please review the form and try again.', 'features/tickets:errors.material.valueNotAllowed');
  }

  return null;
}

export interface CatalogPickerSearchOptions {
  category_id?: string;
  search?: string;
  page?: number;
  limit?: number;
  is_active?: boolean;
  item_kinds?: Array<'service' | 'product'>;
  billing_methods?: Array<'fixed' | 'hourly' | 'usage' | 'per_unit'>;
}

export type CatalogPickerItem = Pick<
  IService,
  'service_id' | 'service_name' | 'billing_method' | 'unit_of_measure' | 'item_kind' | 'sku' | 'product_category'
> & {
  default_rate: number;
  cost: number | null;
  cost_currency: string | null;
} & import('@alga-psa/inventory/lib/integrationTypes').PickerStockFields;

export const searchServiceCatalogForPicker = withAuth(async (
  user,
  { tenant },
  options: CatalogPickerSearchOptions = {}
): Promise<{ items: CatalogPickerItem[]; totalCount: number }> => {
  if (!isMspPrincipalUserType(user.user_type)) return { items: [], totalCount: 0 };
  if (options.category_id !== undefined && !z.string().uuid().safeParse(options.category_id).success) {
    throw new Error(`Invalid service catalog category filter "${options.category_id}": expected a category UUID.`);
  }
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    if (!await hasPermission(user, 'service', 'read', trx)
      || !await hasPermission(user, 'inventory', 'read', trx)) {
      return { items: [], totalCount: 0 };
    }
    const costPolicy = await catalogCostPolicyForUser(user, trx);
    const { items, totalCount } = await queryCatalogPickerItems(trx, tenant, options);
    return { items: items.map(costPolicy.project) as CatalogPickerItem[], totalCount };
  });
});

const ticketCatalogCategoryScopeSchema = z.object({
  item_kinds: z.array(z.enum(['service', 'product'])).min(1).optional(),
  billing_methods: z.array(z.enum(['fixed', 'hourly', 'usage', 'per_unit'])).min(1).optional(),
}).strict();

/** Same item filters the picker searches with, so only categories holding matching items are offered. */
export type TicketCatalogCategoryScope = z.infer<typeof ticketCatalogCategoryScopeSchema>;

export const getTicketCatalogCategories = withAuth(async (
  user,
  { tenant },
  scope: TicketCatalogCategoryScope = {},
): Promise<Array<{ category_id: string; category_name: string }>> => {
  if (!isMspPrincipalUserType(user.user_type)) return [];
  const { item_kinds: itemKinds, billing_methods: billingMethods } = ticketCatalogCategoryScopeSchema.parse(scope);
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    if (!await hasPermission(user, 'service', 'read', trx)
      || !await hasPermission(user, 'inventory', 'read', trx)) {
      return [];
    }
    const db = tenantDb(trx, tenant);
    const query = db.table('service_categories as c')
      .distinct('c.category_id', 'c.category_name', 'c.display_order');
    db.tenantJoin(query, 'service_catalog as sc', 'sc.category_id', 'c.category_id');
    query.where('sc.is_active', true);
    if (itemKinds) query.whereIn('sc.item_kind', itemKinds);
    if (billingMethods) query.whereIn('sc.billing_method', billingMethods);
    const rows: Array<{ category_id: string; category_name: string }> = await query
      .orderBy('c.display_order', 'asc')
      .orderBy('c.category_name', 'asc');
    return rows.map(({ category_id, category_name }) => ({ category_id, category_name }));
  });
});

export const getServicePrices = withAuth(async (
  user,
  { tenant },
  serviceId: string
): Promise<IServicePrice[] | ActionPermissionErrorShape> => {
  if (!isMspPrincipalUserType(user.user_type)) {
    return permissionError('Permission denied: MSP ticket access required');
  }
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    if (!await hasPermission(user, 'service', 'read', trx)
      || !await hasPermission(user, 'inventory', 'read', trx)) {
      return permissionError('Permission denied: service catalog and inventory read required');
    }
    return queryServicePrices(trx, tenant, serviceId);
  });
});

export const listTicketMaterials = withAuth(async (
  user,
  { tenant },
  ticketId: string
): Promise<ITicketMaterial[] | TicketMaterialActionError> => {
  if (!isMspPrincipalUserType(user.user_type)) {
    return permissionError('Permission denied: MSP ticket access required');
  }
  if (!await hasPermission(user, 'ticket', 'read')) {
    return permissionError('Permission denied: ticket read required');
  }
  try {
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      await authorizeTicketRecordAccess({ trx, tenant, user, ticketId, action: 'read' });
      const costPolicy = await catalogCostPolicyForUser(user, trx);
      const materials = await listMaterials(trx, tenant, 'ticket', ticketId) as ITicketMaterial[];
      return materials.map(costPolicy.project);
    });
  } catch (error) {
    const expected = ticketMaterialActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const addTicketMaterial = withAuth(async (
  user,
  { tenant },
  input: {
    ticket_id: string;
    client_id: string;
    service_id: string;
    quantity: number;
    rate: number;
    currency_code: string;
    description?: string | null;
    unit_id?: string | null; // serialized: the picked stock unit to deliver
    billing_mode?: TicketMaterialBillingMode;
    contract_id?: string | null;
    /** Set only after the user confirmed a stockConflict result with overrideable=true. */
    allow_reserved_override?: boolean;
    /** Serialized: ownership for the created asset; omit to use the product default. */
    asset_ownership?: AssetOwnership | null;
  }
): Promise<(ITicketMaterial & { warnings?: string[] }) | TicketMaterialActionError | StockConflictResult> => {
  if (!isMspPrincipalUserType(user.user_type)) {
    return permissionError('Permission denied: MSP ticket access required');
  }
  if (!await hasPermission(user, 'ticket', 'update')) {
    return permissionError('Permission denied: ticket update required');
  }
  try {
    const { knex: db } = await createTenantKnex();
    // Asset-link problems of a delivered serialized unit are recorded by an after-commit hook, which has run
    // by the time withTransaction resolves; return them with the material so the technician hears about them.
    const assetWarnings: string[] = [];
    const material = await withTransaction(db, async (trx: Knex.Transaction) => {
      await authorizeTicketRecordAccess({ trx, tenant, user, ticketId: input.ticket_id, action: 'update' });
      return (await addMaterial(
        trx,
        tenant,
        { ...input, parent_type: 'ticket', parent_id: input.ticket_id },
        (user as any)?.user_id ?? null,
        { assetWarnings },
      )) as ITicketMaterial;
    });
    return assetWarnings.length ? { ...material, warnings: assetWarnings } : material;
  } catch (error) {
    // Stock-level refusals travel as a structured, serializable result so the dialog can
    // show the refusal or the override prompt (thrown messages do not cross the boundary).
    // LEVERAGE: pattern stock-conflict-action-mapping — the stockConflictResultFrom -> actionErrorFrom sequence repeats in tickets, projects and billing add actions.
    const conflict = stockConflictResultFrom(error);
    if (conflict) return conflict;
    const expected = ticketMaterialActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/** In-stock serialized units available to pick when adding a serialized product as a material. */
export const listAvailableStockUnitsForMaterial = withAuth(async (
  user,
  { tenant },
  serviceId: string
): Promise<IStockUnit[]> => {
  if (!(await hasPermission(user, 'inventory', 'read'))) return [];
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    return queryAvailableStockUnits(trx, tenant, serviceId);
  });
});

/** Active contracts assigned to a client, for the ticket-material contract picker. */
export const listClientActiveContractsForMaterial = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<Array<{ contract_id: string; contract_name: string }> | ActionMessageErrorShape | ActionPermissionErrorShape> => {
  if (!isMspPrincipalUserType(user.user_type)) {
    return permissionError('Permission denied: MSP ticket access required');
  }
  if (!await hasPermission(user, 'ticket', 'read')) {
    return permissionError('Permission denied: ticket read required');
  }
  if (!z.string().uuid().safeParse(clientId).success) {
    return actionError('A valid client is required.', 'features/tickets:errors.material.invalidClient');
  }
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, (trx: Knex.Transaction) => queryActiveClientContracts(trx, tenant, clientId));
});

/**
 * The authorized ticket client's default currency, or null when none is set.
 */
// LEVERAGE: pattern default-currency-read — same single-column currency read as billingCurrencyActions' tenant-default-currency-read, here per client under ticket:read
export const getClientDefaultCurrencyForMaterial = withAuth(async (
  user,
  { tenant },
  clientId: string,
  ticketId: string,
): Promise<string | null | ActionMessageErrorShape | ActionPermissionErrorShape> => {
  if (!isMspPrincipalUserType(user.user_type)) {
    return permissionError('Permission denied: MSP ticket access required');
  }
  if (!await hasPermission(user, 'ticket', 'read')) {
    return permissionError('Permission denied: ticket read required');
  }
  if (!z.string().uuid().safeParse(clientId).success) {
    return actionError('A valid client is required.', 'features/tickets:errors.material.invalidClient');
  }
  if (!z.string().uuid().safeParse(ticketId).success) {
    return permissionError('Permission denied: Cannot access ticket');
  }
  try {
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const ticket = await authorizeTicketRecordAccess({ trx, tenant, user, ticketId, action: 'read' });
      if (ticket.client_id !== clientId.toLowerCase()) {
        return permissionError('Permission denied: Cannot access client for this ticket');
      }
      const row = await tenantDb(trx, tenant)
        .table('clients')
        .where({ client_id: ticket.client_id })
        .first('default_currency_code') as { default_currency_code: string | null } | undefined;
      return row?.default_currency_code?.trim() || null;
    });
  } catch (error) {
    if (error instanceof TicketRecordAccessDeniedError || error instanceof TicketRecordNotFoundError) {
      return permissionError('Permission denied: Cannot access ticket');
    }
    throw error;
  }
});

export const deleteTicketMaterial = withAuth(async (
  user,
  { tenant },
  ticketMaterialId: string
): Promise<void | TicketMaterialActionError> => {
  if (!isMspPrincipalUserType(user.user_type)) {
    return permissionError('Permission denied: MSP ticket access required');
  }
  if (!await hasPermission(user, 'ticket', 'update')) {
    return permissionError('Permission denied: ticket update required');
  }
  try {
    const { knex: db } = await createTenantKnex();
    await withTransaction(db, async (trx: Knex.Transaction) => {
      const material = await tenantDb(trx, tenant)
        .table('ticket_materials')
        .where({ ticket_material_id: ticketMaterialId })
        .first('ticket_id') as { ticket_id: string } | undefined;
      if (!material) return;
      await authorizeTicketRecordAccess({ trx, tenant, user, ticketId: material.ticket_id, action: 'update' });
      await deleteMaterial(trx, tenant, 'ticket', ticketMaterialId, (user as any)?.user_id ?? null);
    });
  } catch (error) {
    const expected = ticketMaterialActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const updateTicketMaterial = withAuth(async (
  user, { tenant }, materialId: string,
  input: {
    quantity: number;
    description: string;
    rate?: number;
    billing_mode?: TicketMaterialBillingMode;
    contract_id?: string | null;
  },
) => {
  if (!isMspPrincipalUserType(user.user_type)) {
    return permissionError('Permission denied: MSP ticket access required');
  }
  if (!await hasPermission(user, 'ticket', 'update')) {
    return permissionError('Permission denied: ticket update required');
  }
  const parsed = z.object({
    quantity: z.number().int().min(1).max(2147483647),
    description: z.string().trim().max(2000),
    rate: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    billing_mode: z.enum(['billable', 'non_billable', 'contract_covered']).optional(),
    contract_id: z.string().uuid().nullable().optional(),
  }).safeParse(input);
  if (!parsed.success && parsed.error.issues.some((issue) => issue.path[0] === 'contract_id')) {
    return actionError(MATERIAL_CONTRACT_UNAVAILABLE_MESSAGE, MATERIAL_CONTRACT_UNAVAILABLE_KEY);
  }
  if (!parsed.success || !z.string().uuid().safeParse(materialId).success) {
    return actionError('Enter a positive whole-number quantity and a description of at most 2,000 characters.', 'features/tickets:chargeEdit.errors.invalidInput');
  }
  const { knex } = await createTenantKnex();
  try {
    const signal = await withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, tenant);
      const material = await db.table('ticket_materials')
        .where({ ticket_material_id: materialId }).forUpdate().first();
      if (material) {
        await authorizeTicketRecordAccess({ trx, tenant, user, ticketId: material.ticket_id, action: 'update' });
      }
      // Editing billed rows would invalidate both their invoice and inventory cost attribution.
      if (!material || material.is_billed) {
        throw new CodedError('Billed or removed entries cannot be edited. Refresh and try again.', 'TICKET_MATERIAL_EDIT', 'features/tickets:chargeEdit.errors.notEditable');
      }
      // Effective values: input when supplied, otherwise the stored row. Same rules as addMaterial.
      const { rate: inputRate, billing_mode: inputMode, contract_id: inputContract, ...editable } = parsed.data;
      const effectiveMode = inputMode ?? material.billing_mode ?? 'billable';
      // Leaving contract_covered clears the stored contract unless a (then-rejected) one is supplied.
      const effectiveContract = inputContract !== undefined
        ? inputContract
        : (effectiveMode === 'contract_covered' ? material.contract_id ?? null : null);
      // Moving to a zero-rate mode without a rate zeroes the stored rate; a supplied positive rate is rejected.
      const effectiveRate = inputRate ?? (effectiveMode === 'billable' ? Number(material.rate) : 0);
      // A covered row keeps the contract it was attributed to: "active and assigned" is checked when a
      // contract is attached or changed, not on every later edit, so a contract that has since expired
      // or been unassigned never blocks a quantity or description fix on the row it already covers.
      const keepsStoredContract = effectiveMode === 'contract_covered'
        && effectiveContract !== null && effectiveContract === (material.contract_id ?? null);
      const validated = await validateTicketMaterialBilling(trx, tenant, material.client_id ?? null, {
        billing_mode: effectiveMode, rate: effectiveRate, contract_id: keepsStoredContract ? null : effectiveContract,
      });
      const billing = { ...validated, contract_id: keepsStoredContract ? effectiveContract : validated.contract_id };
      if (!Number.isSafeInteger(billing.rate * parsed.data.quantity)) {
        throw new CodedError('This quantity would exceed the supported total amount.', 'TICKET_MATERIAL_EDIT', 'features/tickets:chargeEdit.errors.amountTooLarge');
      }
      let pendingStockLow: Awaited<ReturnType<typeof collectStockLowSignalAfterConsume>> = null;
      if (Number(material.quantity) !== parsed.data.quantity) {
        const settings = await db.table('product_inventory_settings')
          .where({ service_id: material.service_id }).forShare().first();
        const movements = await db.table('stock_movements')
          .where({ service_id: material.service_id, source_doc_type: 'ticket_material', source_doc_id: materialId })
          .whereIn('movement_type', ['consume', 'return_restock'])
          .orderBy('created_at', 'desc')
          .select('movement_type', 'quantity', 'from_location_id', 'unit_id', 'cogs_cost', 'cost_currency');
        if (settings?.is_serialized || movements.some((movement) => movement.unit_id)) {
          throw new CodedError('Serialized materials must keep quantity 1. Add or remove individual units instead.', 'TICKET_MATERIAL_EDIT', 'features/tickets:chargeEdit.errors.serialized');
        }
        const consumed = movements.reduce((total, movement) =>
          total + (movement.movement_type === 'consume' ? 1 : -1) * Number(movement.quantity), 0);
        if ((settings?.track_stock && consumed !== Number(material.quantity)) || (!settings?.track_stock && consumed !== 0)) {
          throw new CodedError('Inventory tracking changed after this material was added. Reconcile its stock before changing quantity.', 'TICKET_MATERIAL_EDIT', 'features/tickets:chargeEdit.errors.trackingChanged');
        }
        if (settings?.track_stock) {
          const locationId = movements.find((movement) => movement.movement_type === 'consume')?.from_location_id;
          if (!locationId || movements.some((movement) =>
            movement.movement_type === 'consume' && movement.from_location_id !== locationId)) {
            throw new CodedError('The original stock location is missing or inconsistent. Reconcile this material before changing quantity.', 'TICKET_MATERIAL_EDIT', 'features/tickets:chargeEdit.errors.locationInvalid');
          }
          const difference = parsed.data.quantity - Number(material.quantity);
          const options = {
            service_id: material.service_id, source_doc_type: 'ticket_material' as const,
            source_doc_id: materialId, quantity: Math.abs(difference), performed_by: user.user_id,
            client_id: material.client_id, location_id: locationId,
          };
          if (difference > 0) {
            await recordStockConsumption(trx, tenant, options);
            pendingStockLow = await collectStockLowSignalAfterConsume(trx, tenant, material.service_id, locationId, difference);
          } else {
            const costCurrencies = new Set(movements.filter((movement) => movement.cogs_cost != null).map((movement) => movement.cost_currency));
            if (costCurrencies.size > 1) {
              throw new CodedError('Stock costs use different currencies. Reconcile this material before reducing quantity.', 'TICKET_MATERIAL_EDIT', 'features/tickets:chargeEdit.errors.costCurrency');
            }
            const costKnown = movements.every((movement) => movement.cogs_cost != null);
            const netCost = movements.reduce((total, movement) => total + Number(movement.cogs_cost), 0);
            await recordStockMovement(trx, tenant, {
              ...options, movement_type: 'return_restock', to_location_id: locationId,
              cogs_cost: costKnown ? -Math.round(netCost * Math.abs(difference) / Number(material.quantity)) : null,
              cost_currency: costCurrencies.values().next().value ?? null,
              reason: 'Unbilled ticket material quantity reduced',
            });
          }
        }
      }
      await db.table('ticket_materials').where({ ticket_material_id: materialId, is_billed: false })
        .update({
          ...editable, description: editable.description || null,
          rate: billing.rate, billing_mode: billing.billing_mode, contract_id: billing.contract_id,
          updated_at: new Date().toISOString(),
        });
      return pendingStockLow;
    });
    if (signal) await publishInventoryEvent('INVENTORY_STOCK_LOW', signal);
  } catch (error) {
    const expected = ticketMaterialActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
