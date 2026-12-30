import {
  admitOperationalWrite,
  registerAfterCommit,
  registerAfterCommitWithConnection,
  tenantDb,
  withTransaction,
} from '@alga-psa/db';
import { Knex } from 'knex';
import {
  type AssetOwnership,
  IProjectMaterial,
  IServicePrice,
  IStockUnit,
  ITicketMaterial,
  type ProjectMaterialBillingDestination,
  type TicketMaterialBillingMode,
} from '@alga-psa/types';
import { queryActiveClientContracts } from './activeClientContracts';
import { recordStockConsumption, reverseStockConsumption, type ConsumeClaimant } from './consume';
import { publishInventoryEvent } from './inventoryEvents';
import { collectDefaultLocationStockLowSignalAfterConsume, collectStockLowSignalAfterConsume } from './stockLowSignal';
import { resolveTenantCurrency } from './tenantCurrency';

/**
 * Reuse a caller-owned transaction or open one through the shared DB helper.
 * Using the shared helper is required so after-commit effects registered by
 * material operations flush only after the owning transaction commits.
 */
function runInTransaction<T>(db: Knex, fn: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  return withTransaction(db, fn);
}

/**
 * Canonical ticket/project materials service (F048). The tickets, projects, and
 * billing action wrappers and the REST API TicketService all delegate here —
 * one code path for validation, stock consumption, serialized-unit handling,
 * asset creation, and reversal. Permission gating stays in the wrappers (they
 * hold the user); this layer owns the semantics.
 */

export type MaterialParentType = 'ticket' | 'project';

export class MaterialValidationError extends Error {
  constructor(message: string, public readonly path: string) {
    super(message);
    this.name = 'MaterialValidationError';
  }
}

const PARENTS = {
  ticket: {
    table: 'ticket_materials',
    pk: 'ticket_material_id',
    parentCol: 'ticket_id',
    parentTable: 'tickets',
    parentPk: 'ticket_id',
    sourceDocType: 'ticket_material',
    label: 'ticket',
  },
  project: {
    table: 'project_materials',
    pk: 'project_material_id',
    parentCol: 'project_id',
    parentTable: 'projects',
    parentPk: 'project_id',
    sourceDocType: 'project_material',
    label: 'project',
  },
} as const;

export type MaterialRow = (ITicketMaterial | IProjectMaterial) & {
  service_name?: string | null;
  sku?: string | null;
  /** Ticket parents only: display name of the covering contract. */
  contract_name?: string | null;
};

export interface AddMaterialInput {
  parent_type: MaterialParentType;
  parent_id: string;
  /** Derived from the parent when omitted (REST API path). */
  client_id?: string | null;
  service_id: string;
  quantity: number;
  rate: number; // cents
  currency_code?: string | null;
  description?: string | null;
  /** Project-only invoice routing. Defaults from the project billing currency when omitted. */
  billing_destination?: ProjectMaterialBillingDestination;
  /** Project-only schedule link; required only for the schedule_entry destination. */
  billing_schedule_entry_id?: string | null;
  /** Serialized: the picked stock unit to deliver. Required for serialized tracked products. */
  unit_id?: string | null;
  /** Ticket-only. Defaults to 'billable'. Project parents reject non-default values. */
  billing_mode?: TicketMaterialBillingMode;
  /** Ticket-only, valid only with billing_mode 'contract_covered'. */
  contract_id?: string | null;
  /**
   * Explicitly consume stock soft-reserved for a sales order (non-serialized). Never lets a
   * hard hold be consumed. Set only after the user confirmed the InsufficientStockError
   * whose `overrideable` was true.
   */
  allow_reserved_override?: boolean;
  /**
   * Serialized, creates_asset_on_delivery: ownership of the asset created for the delivered unit.
   * Overrides the product's default_asset_ownership; omit to use the product default.
   */
  asset_ownership?: AssetOwnership | null;
}

/**
 * Server-internal options for addMaterial, never accepted from a client payload (the action
 * wrappers spread their input into AddMaterialInput, so these live in a separate argument).
 */
export interface AddMaterialInternalOptions {
  /**
   * Install a project staging line (C6 D7): the line is locked and must be this project's
   * reserved/staged stock line for this product (and unit); consumption releases the line's own
   * claim first and draws from the claim's location; the line becomes `installed` and points at
   * the new material, all in the material's transaction.
   */
  fromStagingLineId?: string | null;
  /**
   * Sink for asset-link problems of a delivered serialized unit. The link runs in an after-commit hook (the
   * delivery is already committed), so it cannot throw to the caller; the hook pushes the message here instead.
   * The hook has run by the time the caller's `withTransaction(...)` resolves, so read the array only then.
   * When the material is added inside a savepoint (nested transaction) the hook defers to the owning
   * transaction, so read it after that one commits.
   */
  assetWarnings?: string[];
  /**
   * The accepted quote line this material delivers (ordered-quote import). Quote conversions skip
   * lines recorded here, so the line is not invoiced or put on a sales order as well.
   */
  quoteItemId?: string | null;
}

export interface UpdateProjectMaterialBillingInput {
  rate: number;
  billing_destination: ProjectMaterialBillingDestination;
  billing_schedule_entry_id?: string | null;
}

export interface ProjectMaterialEligibilityContext {
  mode: 'project_invoice' | 'separate_invoice';
  selectedScheduleEntryIds?: ReadonlySet<string>;
  projectClosed?: boolean;
}

export function isProjectMaterialEligible(
  material: Pick<IProjectMaterial, 'billing_destination' | 'billing_schedule_entry_id'>,
  context: ProjectMaterialEligibilityContext,
): boolean {
  switch (material.billing_destination) {
    case 'next_project_invoice':
      return context.mode === 'project_invoice';
    case 'schedule_entry':
      return context.mode === 'project_invoice'
        && Boolean(material.billing_schedule_entry_id)
        && Boolean(context.selectedScheduleEntryIds?.has(material.billing_schedule_entry_id!));
    case 'separate':
      return context.mode === 'separate_invoice';
    case 'project_completion':
      return context.mode === 'project_invoice' && context.projectClosed === true;
    case 'on_hold':
      return false;
    default: {
      const exhaustive: never = material.billing_destination;
      throw new MaterialValidationError(`Unknown project material billing destination: ${String(exhaustive)}`, 'billing_destination');
    }
  }
}

export interface TicketMaterialBillingFields {
  billing_mode: TicketMaterialBillingMode;
  rate: number;
  contract_id: string | null;
}

const TICKET_MATERIAL_BILLING_MODES: readonly TicketMaterialBillingMode[] = ['billable', 'non_billable', 'contract_covered'];

/**
 * The one rule set for a ticket material's billing mode, rate and contract. addMaterial and
 * updateTicketMaterial both call it with their *effective* values (input over existing row),
 * so add and edit cannot drift. Throws MaterialValidationError naming the failing field.
 * `rate` must already be a whole number of cents; the caller decides how to default it.
 */
export async function validateTicketMaterialBilling(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string | null,
  fields: { billing_mode: unknown; rate: number; contract_id: string | null | undefined },
): Promise<TicketMaterialBillingFields> {
  const mode = fields.billing_mode as TicketMaterialBillingMode;
  if (!TICKET_MATERIAL_BILLING_MODES.includes(mode)) {
    throw new MaterialValidationError('billing_mode must be billable, non_billable or contract_covered', 'billing_mode');
  }
  if (!Number.isFinite(fields.rate) || fields.rate < 0) {
    throw new MaterialValidationError('rate must be 0 or greater', 'rate');
  }
  if (mode !== 'billable' && fields.rate !== 0) {
    throw new MaterialValidationError(`rate must be 0 for ${mode} materials`, 'rate');
  }
  const contractId = fields.contract_id ?? null;
  if (contractId && mode !== 'contract_covered') {
    throw new MaterialValidationError('contract_id is only valid for contract_covered materials', 'contract_id');
  }
  if (contractId) {
    const active = clientId ? await queryActiveClientContracts(trx, tenant, clientId) : [];
    if (!active.some((contract) => contract.contract_id === contractId)) {
      throw new MaterialValidationError(
        'contract_id must be an active contract assigned to this ticket\'s client',
        'contract_id',
      );
    }
  }
  return { billing_mode: mode, rate: fields.rate, contract_id: contractId };
}

export async function listMaterials(
  db: Knex,
  tenant: string,
  parentType: MaterialParentType,
  parentId: string,
): Promise<MaterialRow[]> {
  const cfg = PARENTS[parentType];
  return runInTransaction(db, async (trx: Knex.Transaction) => {
    const scoped = tenantDb(trx, tenant);
    const query = scoped.table(`${cfg.table} as m`)
      .where({ [`m.${cfg.parentCol}`]: parentId })
      .select(
        'm.*',
        'sc.service_name as service_name',
        'sc.sku as sku',
        'sc.cost as catalog_unit_cost',
        'sc.cost_currency as catalog_cost_currency',
        // Citus only plans this correlated EXISTS when the subquery is pinned to the
        // tenant shard by a literal parameter, not just the correlation to m.tenant.
        trx.raw(`(COALESCE(pis.is_serialized, false) OR EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.tenant = ? AND sm.tenant = m.tenant AND sm.source_doc_type = ?
            AND sm.source_doc_id = m.?? AND sm.unit_id IS NOT NULL
        )) as is_serialized`, [tenant, cfg.sourceDocType, cfg.pk]),
      )
      .orderBy('m.created_at', 'desc');
    scoped.tenantJoin(query, 'service_catalog as sc', 'm.service_id', 'sc.service_id', { type: 'left' });
    scoped.tenantJoin(query, 'product_inventory_settings as pis', 'm.service_id', 'pis.service_id', { type: 'left' });
    if (parentType === 'ticket') {
      scoped.tenantJoin(query, 'contracts as ctr', 'm.contract_id', 'ctr.contract_id', { type: 'left' });
      query.select('ctr.contract_name as contract_name');
      // Ownership of the asset the delivery created: material -> its consume movement's unit ->
      // the unit's linked asset. NULL for rows that delivered no serialized unit / created no asset
      // (and after an unwind, which unlinks the unit). Pinned to the tenant shard like is_serialized.
      query.select(trx.raw(`(
        SELECT a.ownership FROM stock_movements sm
        JOIN stock_units su ON su.tenant = sm.tenant AND su.unit_id = sm.unit_id
        JOIN assets a ON a.tenant = su.tenant AND a.asset_id = su.asset_id
        WHERE sm.tenant = ? AND sm.tenant = m.tenant AND sm.source_doc_type = ?
          AND sm.source_doc_id = m.?? AND sm.movement_type = 'consume' AND sm.unit_id IS NOT NULL
        ORDER BY sm.created_at DESC LIMIT 1
      ) as asset_ownership`, [tenant, cfg.sourceDocType, cfg.pk]));
    }
    if (parentType === 'project') {
      // C6: which materials were installed from staging (the drawer marks them).
      scoped.tenantJoin(query, 'project_staging_lines as psl', 'm.project_material_id', 'psl.project_material_id', { type: 'left' });
      query.select('psl.staging_line_id as from_staging_line_id');
    }
    const materials = (await query) as MaterialRow[];
    if (parentType !== 'ticket' || materials.length === 0) return materials;

    return materials.map((material) => {
      if (!('ticket_material_id' in material)) {
        throw new Error('Ticket material query returned a project material row');
      }
      return { ...material, quantity_locked: material.is_serialized === true };
    });
  });
}

export async function addMaterial(
  db: Knex,
  tenant: string,
  input: AddMaterialInput,
  performedBy: string | null,
  internal: AddMaterialInternalOptions = {},
): Promise<MaterialRow> {
  const cfg = PARENTS[input.parent_type];
  const fromStagingLineId = internal.fromStagingLineId ?? null;
  if (fromStagingLineId && input.parent_type !== 'project') {
    throw new MaterialValidationError('Only project materials can be installed from staging', 'parent_type');
  }

  const quantity = Math.floor(Number(input.quantity));
  if (!Number.isFinite(quantity) || quantity < 1) {
    throw new MaterialValidationError('quantity must be greater than 0', 'quantity');
  }
  let rate = Math.round(Number(input.rate));
  if (!Number.isFinite(rate) || rate < 0) {
    throw new MaterialValidationError('rate must be 0 or greater', 'rate');
  }
  if (input.parent_type === 'project'
    && ((input.billing_mode ?? 'billable') !== 'billable' || input.contract_id)) {
    throw new MaterialValidationError('billing_mode and contract_id are only supported for ticket materials', 'billing_mode');
  }

  if (input.asset_ownership != null && input.asset_ownership !== 'client' && input.asset_ownership !== 'msp') {
    throw new MaterialValidationError("asset_ownership must be 'client' or 'msp'", 'asset_ownership');
  }

  const row = await runInTransaction(db, async (trx: Knex.Transaction) => {
    await admitOperationalWrite(trx, tenant, cfg.table, 'add-material');
    const parent = await trx(cfg.parentTable)
      .where({ tenant, [cfg.parentPk]: input.parent_id })
      .select(cfg.parentPk, 'client_id')
      .first();
    if (!parent) {
      throw new MaterialValidationError(`${cfg.label} not found`, cfg.parentCol);
    }
    const clientId = input.client_id ?? parent.client_id ?? null;
    if (!clientId) {
      throw new MaterialValidationError(`${cfg.label} must be associated with a client`, 'client_id');
    }

    // Validate billing before any stock or unit work so a rejection never touches inventory.
    let ticketBilling: TicketMaterialBillingFields | null = null;
    if (input.parent_type === 'ticket') {
      ticketBilling = await validateTicketMaterialBilling(trx, tenant, clientId, {
        billing_mode: input.billing_mode ?? 'billable',
        rate,
        contract_id: input.contract_id,
      });
      rate = ticketBilling.rate;
    }

    const product = await trx('service_catalog')
      .where({ tenant, service_id: input.service_id, item_kind: 'product' })
      .select('service_id', 'manufacturer')
      .first();
    if (!product) {
      throw new MaterialValidationError('service_id must reference an existing product', 'service_id');
    }

    const settings = await trx('product_inventory_settings')
      .where({ tenant, service_id: input.service_id })
      .select('track_stock', 'is_serialized')
      .first();
    if (settings?.track_stock && settings.is_serialized) {
      if (!input.unit_id) {
        throw new MaterialValidationError('A serial-numbered unit must be selected for this product', 'unit_id');
      }
      if (Number(input.quantity) !== 1) {
        throw new MaterialValidationError('Serialized products are added one unit at a time', 'quantity');
      }
    }

    const materialCurrency = input.currency_code || await resolveTenantCurrency(trx, tenant);
    let projectBillingDestination: ProjectMaterialBillingDestination | undefined;
    let projectBillingScheduleEntryId: string | null = null;
    if (input.parent_type === 'project') {
      const billingConfig = await trx('project_billing_configs')
        .where({ tenant, project_id: input.parent_id })
        .select('config_id', 'currency')
        .first();
      projectBillingDestination = input.billing_destination ?? (billingConfig?.currency
        && billingConfig.currency !== materialCurrency
        ? 'separate'
        : 'next_project_invoice');
      projectBillingScheduleEntryId = input.billing_schedule_entry_id ?? null;
      if (billingConfig?.currency && billingConfig.currency !== materialCurrency && projectBillingDestination !== 'separate') {
        throw new MaterialValidationError(
          `Products in ${materialCurrency} must use a separate product invoice because the project bills in ${billingConfig.currency}`,
          'billing_destination',
        );
      }
      if (projectBillingDestination === 'schedule_entry') {
        if (!projectBillingScheduleEntryId) {
          throw new MaterialValidationError('A billing schedule entry is required', 'billing_schedule_entry_id');
        }
        if (!billingConfig) {
          throw new MaterialValidationError('This project does not have a billing schedule', 'billing_destination');
        }
        const scheduleEntry = await trx('project_billing_schedule_entries')
          .where({
            tenant,
            schedule_entry_id: projectBillingScheduleEntryId,
            config_id: billingConfig.config_id,
          })
          .whereNot('status', 'canceled')
          .first('schedule_entry_id');
        if (!scheduleEntry) {
          throw new MaterialValidationError(
            'The selected billing schedule entry does not belong to this project or is canceled',
            'billing_schedule_entry_id',
          );
        }
      } else if (projectBillingScheduleEntryId) {
        throw new MaterialValidationError(
          'billing_schedule_entry_id is only valid for the schedule entry destination',
          'billing_schedule_entry_id',
        );
      }
    }

    await admitOperationalWrite(trx, tenant, cfg.table, 'insert-material');
    const [row] = await trx(cfg.table)
      .insert({
        tenant,
        [cfg.parentCol]: input.parent_id,
        client_id: clientId,
        service_id: input.service_id,
        quantity,
        rate,
        currency_code: materialCurrency,
        description: input.description ?? null,
        is_billed: false,
        ...(internal.quoteItemId ? { quote_item_id: internal.quoteItemId } : {}),
        ...(ticketBilling ? { billing_mode: ticketBilling.billing_mode, contract_id: ticketBilling.contract_id } : {}),
        ...(projectBillingDestination ? {
          billing_destination: projectBillingDestination,
          billing_schedule_entry_id: projectBillingDestination === 'schedule_entry'
            ? projectBillingScheduleEntryId
            : null,
        } : {}),
      })
      .returning('*');

    // C6: installing a staging line consumes the line's own claim at the claim's location.
    let claimant: ConsumeClaimant | null = null;
    let claimLocationId: string | null = null;
    if (fromStagingLineId) {
      const line = await trx('project_staging_lines')
        .where({ tenant, staging_line_id: fromStagingLineId })
        .forUpdate()
        .first();
      if (
        !line
        || line.project_id !== input.parent_id
        || line.kind !== 'stock'
        || line.service_id !== input.service_id
        || Number(line.quantity) !== quantity
        || (line.unit_id ?? null) !== (input.unit_id ?? null)
      ) {
        throw new MaterialValidationError('The staging line does not match this material', 'staging_line_id');
      }
      if (line.status !== 'reserved' && line.status !== 'staged') {
        throw new MaterialValidationError('Only reserved or staged lines can be installed', 'staging_line_id');
      }
      claimLocationId = line.reserved_location_id ?? null;
      claimant = {
        kind: 'staging_line',
        id: line.staging_line_id,
        counter: !line.unit_id && line.reserved_location_id
          ? { column: line.status === 'staged' ? 'held_quantity' : 'reserved_quantity', quantity: Number(line.quantity) }
          : null,
      };
    }

    // Inventory: decrement stock for track_stock products (serialized delivers the
    // picked unit). No-op for untracked products. Throws InsufficientStockError
    // rather than going negative (F014).
    const consumption = await recordStockConsumption(trx, tenant, {
      service_id: row.service_id,
      quantity: row.quantity,
      source_doc_type: cfg.sourceDocType,
      source_doc_id: row[cfg.pk],
      performed_by: performedBy,
      unit_id: input.unit_id ?? null,
      client_id: clientId,
      allow_reserved_override: input.allow_reserved_override === true,
      ...(claimant ? { claimant, location_id: claimLocationId } : {}),
    });
    const pendingAsset = consumption.pending_asset_link ?? null;

    if (fromStagingLineId) {
      await trx('project_staging_lines')
        .where({ tenant, staging_line_id: fromStagingLineId })
        .update({
          status: 'installed',
          project_material_id: row[cfg.pk],
          installed_at: trx.fn.now(),
          installed_by: performedBy,
          updated_at: trx.fn.now(),
        });
    }

    // A staging install consumed at the line's claim location, so the low-stock signal is evaluated there
    // (serialized units have no claim location and never signal). Ordinary materials use the default location.
    const pendingStockLow = consumption.consumed
      ? (claimLocationId
        ? await collectStockLowSignalAfterConsume(trx, tenant, row.service_id, claimLocationId, row.quantity)
        : await collectDefaultLocationStockLowSignalAfterConsume(trx, tenant, row.service_id, row.quantity))
      : null;

    if (pendingAsset) {
      // F029: delivered assets commit independently, so link them only after this transaction commits.
      // The parent ticket/project is carried along so the asset also lands in the entity's
      // asset section (asset_associations) once created.
      const assetLink = {
        ...pendingAsset,
        manufacturer: (product as { manufacturer?: string | null }).manufacturer ?? null,
        parentType: input.parent_type,
        parentId: input.parent_id,
        createdBy: performedBy,
        assetOwnership: input.asset_ownership ?? null,
        checkoutSource: (fromStagingLineId ? 'staging' : 'delivery') as 'staging' | 'delivery',
        materialId: String(row[cfg.pk]),
      };
      registerAfterCommitWithConnection(trx, async (rootConnection) => {
        try {
          const { createAndLinkDeliveredAsset } = await import('./assetLink');
          await createAndLinkDeliveredAsset(rootConnection, tenant, assetLink);
        } catch (e) {
          console.error(`Asset creation for delivered ${cfg.label}-material unit failed:`, e);
          // Hook errors are swallowed by the flush, so record what the technician should hear here.
          const { DeliveredAssetWarning } = await import('./assetLink');
          internal.assetWarnings?.push(
            e instanceof DeliveredAssetWarning
              ? e.message
              : `Asset creation failed for unit ${assetLink.unit.serial_number || assetLink.unit.unit_id}; the delivery succeeded; create and link the asset manually.`,
          );
        }
      }, `delivered-${cfg.label}-material-asset`);
    }
    if (pendingStockLow) {
      registerAfterCommit(trx, () => publishInventoryEvent('INVENTORY_STOCK_LOW', pendingStockLow),
        `stock-low-after-${cfg.label}-material`);
    }

    return row;
  });
  return row as MaterialRow;
}

export async function updateProjectMaterialBilling(
  db: Knex,
  tenant: string,
  projectMaterialId: string,
  input: UpdateProjectMaterialBillingInput,
): Promise<MaterialRow> {
  const rate = Math.round(Number(input.rate));
  if (!Number.isFinite(rate) || rate < 0) {
    throw new MaterialValidationError('rate must be 0 or greater', 'rate');
  }

  return runInTransaction(db, async (trx) => {
    const material = await trx('project_materials as material')
      .innerJoin('projects as project', function joinProject() {
        this.on('project.tenant', '=', 'material.tenant')
          .andOn('project.project_id', '=', 'material.project_id');
      })
      .leftJoin('project_billing_configs as config', function joinBillingConfig() {
        this.on('config.tenant', '=', 'material.tenant')
          .andOn('config.project_id', '=', 'material.project_id');
      })
      .where({ 'material.tenant': tenant, 'material.project_material_id': projectMaterialId })
      .select('material.*', 'config.config_id', 'config.currency as project_currency')
      // The optional billing config is on the nullable side of the join and
      // cannot be row-locked by PostgreSQL. Lock the material and its parent.
      .forUpdate('material', 'project')
      .first();

    if (!material) {
      throw new MaterialValidationError('Project material not found', 'project_material_id');
    }
    if (material.is_billed) {
      throw new MaterialValidationError('Billed project materials cannot be edited', 'project_material_id');
    }

    const scheduleEntryId = input.billing_schedule_entry_id ?? null;
    if (input.billing_destination === 'schedule_entry') {
      if (!scheduleEntryId) {
        throw new MaterialValidationError('A billing schedule entry is required', 'billing_schedule_entry_id');
      }
      const scheduleEntry = await trx('project_billing_schedule_entries')
        .where({ tenant, schedule_entry_id: scheduleEntryId, config_id: material.config_id })
        .whereNot('status', 'canceled')
        .first('schedule_entry_id');
      if (!scheduleEntry) {
        throw new MaterialValidationError(
          'The selected billing schedule entry does not belong to this project or is canceled',
          'billing_schedule_entry_id',
        );
      }
    } else if (scheduleEntryId) {
      throw new MaterialValidationError(
        'billing_schedule_entry_id is only valid for the schedule entry destination',
        'billing_schedule_entry_id',
      );
    }

    if (
      material.project_currency
      && material.currency_code !== material.project_currency
      && input.billing_destination !== 'separate'
    ) {
      throw new MaterialValidationError(
        `Products in ${material.currency_code} must use a separate product invoice because the project bills in ${material.project_currency}`,
        'billing_destination',
      );
    }

    await admitOperationalWrite(trx, tenant, 'project_materials', 'update-project-material');
    const [updated] = await trx('project_materials')
      .where({ tenant, project_material_id: projectMaterialId, is_billed: false })
      .update({
        rate,
        billing_destination: input.billing_destination,
        billing_schedule_entry_id: input.billing_destination === 'schedule_entry' ? scheduleEntryId : null,
        updated_at: new Date().toISOString(),
      })
      .returning('*');
    if (!updated) {
      throw new MaterialValidationError('Project material changed before it could be updated', 'project_material_id');
    }
    return updated as MaterialRow;
  });
}

/** What reversing a material restored, for callers that re-claim it (C6 undo install). */
export interface RemovedMaterial {
  service_id: string;
  quantity: number;
  restored: boolean;
  location_id: string | null;
  unit_id: string | null;
}

/**
 * Delete an unbilled material and restore the stock it consumed (unwinding the asset a serialized
 * delivery created), inside the caller's transaction.
 * Returns null when the material does not exist; throws on billed materials. Does not touch a
 * staging line that installed it (callers decide: deleteMaterial releases it, undo install
 * re-claims it).
 */
export async function removeMaterialInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  parentType: MaterialParentType,
  materialId: string,
  performedBy: string | null,
): Promise<RemovedMaterial | null> {
  const cfg = PARENTS[parentType];
  await admitOperationalWrite(trx, tenant, cfg.table, 'remove-material');
  const row = await trx(cfg.table)
    .where({ tenant, [cfg.pk]: materialId })
    .select('is_billed', 'service_id', 'quantity', cfg.parentCol)
    .forUpdate()
    .first();

  if (!row) return null;
  if (row.is_billed) {
    throw new Error('Cannot delete a billed material.');
  }

  // Inventory: restore stock consumed when this (unbilled) material was added.
  const restored = await reverseStockConsumption(trx, tenant, {
    service_id: row.service_id,
    quantity: row.quantity,
    source_doc_type: cfg.sourceDocType,
    source_doc_id: materialId,
    performed_by: performedBy,
  });

  // Serialized installs create a client asset linked to this ticket/project; undo it along
  // with the delivery so remove + re-add does not leave a duplicate active asset behind.
  if (restored.unit_id) {
    const { unwindDeliveredAsset } = await import('./assetLink');
    await unwindDeliveredAsset(trx, tenant, {
      unitId: restored.unit_id,
      parentType,
      parentId: row[cfg.parentCol],
      materialId,
    });
  }

  return {
    service_id: row.service_id,
    quantity: Number(row.quantity),
    restored: restored.restored,
    location_id: restored.location_id ?? null,
    unit_id: restored.unit_id ?? null,
  };
}

/** Returns false when the material does not exist. Throws on billed materials. */
export async function deleteMaterial(
  db: Knex,
  tenant: string,
  parentType: MaterialParentType,
  materialId: string,
  performedBy: string | null,
): Promise<boolean> {
  const cfg = PARENTS[parentType];
  return runInTransaction(db, async (trx: Knex.Transaction) => {
    const removed = await removeMaterialInTransaction(trx, tenant, parentType, materialId, performedBy);
    if (!removed) return false;

    // C6 D8: a material installed from staging releases its line (never back to a claim: the
    // restored stock is free again, not silently re-reserved).
    if (parentType === 'project') {
      await trx('project_staging_lines')
        .where({ tenant, project_material_id: materialId })
        .update({
          status: 'released',
          project_material_id: null,
          released_at: trx.fn.now(),
          released_by: performedBy,
          updated_at: trx.fn.now(),
        });
    }

    await admitOperationalWrite(trx, tenant, cfg.table, 'delete-material');
    await trx(cfg.table).where({ tenant, [cfg.pk]: materialId }).delete();
    return true;
  });
}

// ---- Shared picker queries (single implementation behind the tickets/projects wrappers) ----

export interface CatalogPickerSearchOptions {
  category_id?: string;
  search?: string;
  page?: number;
  limit?: number;
  is_active?: boolean;
  item_kinds?: Array<'service' | 'product'>;
  billing_methods?: Array<'fixed' | 'hourly' | 'usage' | 'per_unit'>;
}

export interface CatalogPickerQueryRow {
  service_id: string;
  service_name: string;
  billing_method: string | null;
  unit_of_measure: string | null;
  item_kind: string;
  sku: string | null;
  product_category?: string | null;
  default_rate: number;
  cost: number | null;
  cost_currency: string | null;
  track_stock?: boolean;
  on_hand_total?: number | null;
  free_total?: number | null;
  reorder_point?: number | null;
  creates_asset_on_delivery?: boolean;
  default_asset_ownership?: AssetOwnership | null;
}

export async function queryCatalogPickerItems(
  trx: Knex.Transaction,
  tenant: string,
  options: CatalogPickerSearchOptions = {},
): Promise<{ items: CatalogPickerQueryRow[]; totalCount: number }> {
  const page = options.page ?? 1;
  const limit = options.limit ?? 10;
  const offset = (page - 1) * limit;
  const searchTerm = options.search?.trim() ? `%${options.search.trim()}%` : null;

  const base = trx('service_catalog as sc').where({ 'sc.tenant': tenant });

  if (options.is_active !== undefined) {
    base.andWhere('sc.is_active', options.is_active);
  }
  if (options.item_kinds?.length) {
    base.andWhere((qb) => qb.whereIn('sc.item_kind', options.item_kinds!));
  }
  if (options.billing_methods?.length) {
    base.andWhere((qb) => qb.whereIn('sc.billing_method', options.billing_methods!));
  }
  if (options.category_id) {
    base.andWhere('sc.category_id', options.category_id);
  }
  if (searchTerm) {
    base.andWhere((qb) => {
      qb.whereILike('sc.service_name', searchTerm)
        .orWhereILike('sc.description', searchTerm)
        .orWhereILike('sc.sku', searchTerm)
        .orWhereILike('sc.product_category', searchTerm);
    });
  }

  const countResult = await base.clone().count('sc.service_id as count').first();
  const totalCount = parseInt(countResult?.count as string) || 0;

  const rows = await base
    .clone()
    .leftJoin('product_inventory_settings as pis', function () {
      this.on('pis.service_id', '=', 'sc.service_id').andOn('pis.tenant', '=', 'sc.tenant');
    })
    .select(
      'sc.service_id',
      'sc.service_name',
      'sc.billing_method',
      'sc.unit_of_measure',
      'sc.item_kind',
      'sc.sku',
      'sc.product_category',
      trx.raw('CAST(sc.default_rate AS FLOAT) as default_rate'),
      trx.raw('CAST(sc.cost AS FLOAT) as cost'),
      'sc.cost_currency',
      'pis.track_stock',
      'pis.reorder_point',
      'pis.creates_asset_on_delivery',
      'pis.default_asset_ownership',
      trx.raw(
        `(SELECT COALESCE(SUM(sl.quantity_on_hand), 0) FROM stock_levels sl
          WHERE sl.tenant = sc.tenant AND sl.service_id = sc.service_id) as on_hand_total`
      ),
      // Free stock at the location recordStockConsumption will lock: the product's default
      // location, else the tenant default. Same formula as levels.availableQuantity.
      trx.raw(
        `(SELECT COALESCE(SUM(sl.quantity_on_hand - sl.reserved_quantity - sl.held_quantity), 0) FROM stock_levels sl
          WHERE sl.tenant = sc.tenant AND sl.service_id = sc.service_id
            AND sl.location_id = COALESCE(
              pis.default_location_id,
              (SELECT loc.location_id FROM stock_locations loc WHERE loc.tenant = sc.tenant AND loc.is_default = true LIMIT 1)
            )) as free_total`
      ),
    )
    // An exact SKU hit (a scanned barcode) outranks the name order.
    .modify((qb) => {
      const exactSku = options.search?.trim();
      if (exactSku) qb.orderByRaw('CASE WHEN LOWER(sc.sku) = LOWER(?) THEN 0 ELSE 1 END', [exactSku]);
    })
    .orderBy('sc.service_name', 'asc')
    .limit(limit)
    .offset(offset);

  return {
    items: rows.map((r: any) => ({
      ...r,
      track_stock: !!r.track_stock,
      on_hand_total: r.track_stock ? Number(r.on_hand_total ?? 0) : null,
      free_total: r.track_stock ? Number(r.free_total ?? 0) : null,
      reorder_point: r.reorder_point ?? null,
      creates_asset_on_delivery: !!r.creates_asset_on_delivery,
      default_asset_ownership: r.default_asset_ownership ?? null,
    })) as CatalogPickerQueryRow[],
    totalCount,
  };
}

export async function queryServicePrices(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
): Promise<IServicePrice[]> {
  const rows = await trx('service_prices')
    .where({ tenant, service_id: serviceId })
    .select('*')
    .orderBy('currency_code', 'asc');
  return rows as IServicePrice[];
}

export async function queryAvailableStockUnits(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
): Promise<IStockUnit[]> {
  return (await trx('stock_units')
    .where({ tenant, service_id: serviceId, status: 'in_stock' })
    .orderBy('received_at', 'asc')) as IStockUnit[];
}
