import { canonicalCadenceName } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { loadLineCycleOverrides } from '@alga-psa/shared/billingClients/billingProfileCadence';
/**
 * @alga-psa/billing - Contract Model
 *
 * Data access layer for contract entities.
 * Migrated from server/src/lib/models/contract.ts
 *
 * Key changes from original:
 * - Tenant is an explicit parameter (not from createTenantKnex)
 * - This decouples the model from Next.js runtime
 */

import type { Knex } from 'knex';
import type { IContract, IContractWithClient, IContractLine } from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import {
  deriveClientContractStatus,
  getTenantLocalToday,
  checkAndReactivateExpiredContract as checkAndReactivateExpiredContractShared,
} from '@alga-psa/shared/billingClients';

const normalizeOwnerClientId = (value: unknown): string | null => (
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
);

const assertNonTemplateContractOwner = (
  contract: Partial<IContract>,
  operation: 'create' | 'update'
): void => {
  const isTemplate = contract.is_template === true;
  if (isTemplate) {
    return;
  }

  if (contract.owner_client_id === undefined && operation === 'update') {
    return;
  }

  const ownerClientId = normalizeOwnerClientId(contract.owner_client_id);
  if (!ownerClientId) {
    throw new Error('Non-template contracts require an owning client');
  }
};

function contractTable<Row extends object = Record<string, unknown>>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  tableExpression: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>(tableExpression);
}

/**
 * Contract model with tenant-explicit methods.
 * All methods require an explicit tenant parameter for multi-tenant safety.
 */
const Contract = {
  /**
   * Check if a contract is in use (has active client assignments).
   */
  isInUse: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string
  ): Promise<boolean> => {
    if (!tenant) {
      throw new Error('Tenant context is required for checking contract usage');
    }

    try {
      const result = await contractTable(knexOrTrx, tenant, 'client_contracts')
        .where({ contract_id: contractId, is_active: true })
        .count('client_contract_id as count')
        .first() as { count?: string };

      return Number(result?.count ?? 0) > 0;
    } catch (error) {
      console.error(`Error checking contract ${contractId} usage:`, error);
      throw error;
    }
  },

  /**
   * Check if a contract has associated invoices.
   */
  hasInvoices: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string
  ): Promise<boolean> => {
    if (!tenant) {
      throw new Error('Tenant context is required for checking contract invoices');
    }

    try {
      const db = tenantDb(knexOrTrx, tenant);
      const query = db.table('invoice_charges as ii');
      db.tenantJoin(query, 'client_contracts as cc', 'ii.client_contract_id', 'cc.client_contract_id');
      const result = await query
        .where({
          'cc.contract_id': contractId
        })
        .count('ii.item_id as count')
        .first() as { count?: string };

      if (Number(result?.count ?? 0) > 0) {
        return true;
      }

      // Invoice headers and period links reference the assignment too, even when no
      // charge row does (e.g. a zero-charge or charge-less invoice).
      const clientContractIds = await contractTable(knexOrTrx, tenant, 'client_contracts')
        .where({ contract_id: contractId })
        .pluck('client_contract_id');
      if (clientContractIds.length === 0) {
        return false;
      }

      const headerInvoice = await contractTable(knexOrTrx, tenant, 'invoices')
        .whereIn('client_contract_id', clientContractIds)
        .first('invoice_id');
      if (headerInvoice) {
        return true;
      }

      const contractLineIds = await contractTable(knexOrTrx, tenant, 'contract_lines')
        .where({ contract_id: contractId })
        .pluck('contract_line_id');
      if (contractLineIds.length === 0) {
        return false;
      }

      const linkedPeriod = await contractTable(knexOrTrx, tenant, 'recurring_service_periods')
        .whereNotNull('invoice_id')
        .whereIn('obligation_id', contractLineIds)
        .first('record_id');
      return Boolean(linkedPeriod);
    } catch (error) {
      console.error(`Error checking contract ${contractId} invoices:`, error);
      throw error;
    }
  },

  /**
   * Delete a contract and all related data.
   */
  delete: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string
  ): Promise<void> => {
    if (!tenant) {
      throw new Error('Tenant context is required for deleting contracts');
    }

    try {
      // Lock before the invoice check and before any row is locked or deleted.
      await lockTenantBilling(knexOrTrx as Knex.Transaction, tenant);

      // Check if contract has any invoices - cannot delete if invoices exist
      const hasInvoices = await Contract.hasInvoices(knexOrTrx, tenant, contractId);
      if (hasInvoices) {
        throw new Error('Cannot delete contract that has associated invoices');
      }

      // Get client_contract_ids that will be deleted
      const clientContractIds = await contractTable(knexOrTrx, tenant, 'client_contracts')
        .where({ contract_id: contractId })
        .pluck('client_contract_id');

      // Delete client contract assignments
      await contractTable(knexOrTrx, tenant, 'client_contracts')
        .where({ contract_id: contractId })
        .delete();

      const contractLineIds = await contractTable(knexOrTrx, tenant, 'contract_lines')
        .where({ contract_id: contractId })
        .pluck('contract_line_id');

      if (contractLineIds.length > 0) {
        await contractTable(knexOrTrx, tenant, 'recurring_service_periods')
          .whereIn('obligation_id', contractLineIds)
          .delete();

        // Clear contract_line_id in time_entries before deleting contract_lines
        await contractTable(knexOrTrx, tenant, 'time_entries')
          .whereIn('contract_line_id', contractLineIds)
          .update({ contract_line_id: null });

        const configIds = await contractTable(knexOrTrx, tenant, 'contract_line_service_configuration')
          .whereIn('contract_line_id', contractLineIds)
          .pluck('config_id');

        if (configIds.length > 0) {
          // Child tables reference contract_line_service_configuration via (tenant, config_id).
          // Citus disallows cascading actions on distributed foreign keys; handle deletes explicitly.
          await contractTable(knexOrTrx, tenant, 'contract_line_service_rate_tiers')
            .whereIn('config_id', configIds)
            .delete();

          await contractTable(knexOrTrx, tenant, 'contract_line_service_fixed_config')
            .whereIn('config_id', configIds)
            .delete();

          await contractTable(knexOrTrx, tenant, 'contract_line_service_bucket_config')
            .whereIn('config_id', configIds)
            .delete();

          await contractTable(knexOrTrx, tenant, 'contract_line_service_hourly_config')
            .whereIn('config_id', configIds)
            .delete();

          await contractTable(knexOrTrx, tenant, 'contract_line_service_hourly_configs')
            .whereIn('config_id', configIds)
            .delete();

          await contractTable(knexOrTrx, tenant, 'contract_line_service_usage_config')
            .whereIn('config_id', configIds)
            .delete();

          await contractTable(knexOrTrx, tenant, 'contract_line_service_configuration')
            .whereIn('config_id', configIds)
            .delete();
        }

        await contractTable(knexOrTrx, tenant, 'contract_line_service_defaults')
          .whereIn('contract_line_id', contractLineIds)
          .delete();

        await contractTable(knexOrTrx, tenant, 'contract_line_services')
          .whereIn('contract_line_id', contractLineIds)
          .delete();

        await contractTable(knexOrTrx, tenant, 'contract_lines')
          .whereIn('contract_line_id', contractLineIds)
          .delete();
      }

      // Unlink rows that point at the contract. The FKs are ON DELETE SET NULL on
      // plain Postgres but Citus rejects that action, so null them explicitly.
      const linkedQuotes = await contractTable(knexOrTrx, tenant, 'quotes')
        .where({ converted_contract_id: contractId })
        .select('quote_id');
      if (linkedQuotes.length > 0) {
        await contractTable(knexOrTrx, tenant, 'quotes')
          .where({ converted_contract_id: contractId })
          .update({ converted_contract_id: null });
        await contractTable(knexOrTrx, tenant, 'quote_activities').insert(
          linkedQuotes.map((quote) => ({
            tenant,
            quote_id: quote.quote_id as string,
            activity_type: 'contract_deleted',
            description: 'Converted contract was deleted',
            performed_by: null,
            metadata: { contract_id: contractId },
          }))
        );
      }
      await contractTable(knexOrTrx, tenant, 'opportunities')
        .where({ converted_contract_id: contractId })
        .update({ converted_contract_id: null });
      await contractTable(knexOrTrx, tenant, 'project_billing_configs')
        .where({ contract_id: contractId })
        .update({ contract_id: null });
      // ticket_materials (tenant, contract_id) FK is NO ACTION on Citus / PG < 15.
      // Only contract_id is nulled: billing_mode stays (contract is optional for
      // 'contract_covered') and tenant stays intact.
      // LEVERAGE: pattern contract-unlink — 4th explicit "null the FK before deleting the contract" site (quotes, opportunities, project_billing_configs, ticket_materials)
      await contractTable(knexOrTrx, tenant, 'ticket_materials')
        .where({ contract_id: contractId })
        .update({ contract_id: null });

      // Delete the contract itself
      const deleted = await contractTable(knexOrTrx, tenant, 'contracts')
        .where({ contract_id: contractId })
        .andWhere((builder) =>
          builder.whereNull('is_template').orWhere('is_template', false)
        )
        .delete();

      if (deleted === 0) {
        throw new Error(`Contract ${contractId} not found`);
      }
    } catch (error) {
      console.error(`Error deleting contract ${contractId}:`, error);
      throw error;
    }
  },

  /**
   * Get all contracts for a tenant.
   */
  getAll: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string
  ): Promise<IContract[]> => {
    if (!tenant) {
      throw new Error('Tenant context is required for fetching contracts');
    }

    try {
      const contracts = await contractTable<IContract>(knexOrTrx, tenant, 'contracts')
        .whereNot('is_template', true)
        .select('*');

      // Update contract statuses
      for (const contract of contracts) {
        await Contract.checkAndUpdateExpiredStatus(knexOrTrx, tenant, contract.contract_id);
      }

      return await contractTable<IContract>(knexOrTrx, tenant, 'contracts')
        .whereNot('is_template', true)
        .select('*');
    } catch (error) {
      console.error('Error fetching contracts:', error);
      throw error;
    }
  },

  /**
   * Get all contracts with client information for list views.
   */
  getAllWithClients: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string
  ): Promise<IContractWithClient[]> => {
    if (!tenant) {
      throw new Error('Tenant context is required for fetching contracts');
    }

    try {
      const db = tenantDb(knexOrTrx, tenant);
      const query = db.table('client_contracts as cc');
      db.tenantJoin(query, 'contracts as co', 'co.contract_id', 'cc.contract_id');
      db.tenantJoin(query, 'contract_templates as template', 'cc.template_contract_id', 'template.template_id', { type: 'left' });
      db.tenantJoin(query, 'clients as c', 'cc.client_id', 'c.client_id', { type: 'left' });
      db.tenantJoin(query, 'clients as owner', 'co.owner_client_id', 'owner.client_id', { type: 'left' });

      const rows = await query
        .where((builder) =>
          builder.whereNull('co.is_template').orWhere('co.is_template', false)
        )
        .whereNotNull('co.owner_client_id')
        .select(
          'co.*',
          'co.status as contract_header_status',
          'cc.client_contract_id',
          'cc.is_active as assignment_is_active',
          'cc.template_contract_id',
          'c.client_id',
          'c.client_name',
          'owner.client_name as owner_client_name',
          'owner.billing_cycle as owner_client_billing_cycle',
          'cc.start_date',
          'cc.end_date',
          'template.template_name as template_contract_name'
        )
        .orderBy('cc.created_at', 'desc');

      // What each listed contract actually bills on: client-cadence lines
      // follow the owning client's billing cycle, contract-cadence lines their
      // own frequency, and the contract-level billing_frequency is a value the
      // engine never reads — the list has to show the same cadence the
      // contract's header does. Grouped on its own rather than as a SELECT-list
      // EXISTS, which Citus refuses on a distributed table.
      //
      // Only lines that can bill: the engine's eligibility (see
      // whereLiveRecurringContractLine) excludes an inactive line, so counting
      // its frequency here would print "Mixed" for a contract whose invoices
      // carry one cadence.
      const listedContractIds = [...new Set((rows as Array<{ contract_id: string }>).map((row) => row.contract_id))];
      const lineCadenceRows = listedContractIds.length === 0
        ? []
        : (await db.table('contract_lines')
          .whereIn('contract_id', listedContractIds)
          .where('is_active', true)
          .groupBy('contract_id', 'cadence_owner', 'billing_frequency')
          .select('contract_id', 'cadence_owner', 'billing_frequency')
          .count({ total: 'contract_line_id' })) as Array<{
            contract_id: string;
            cadence_owner: string | null;
            billing_frequency: string | null;
            total: number | string;
          }>;
      const contractCadenceLineCounts = new Map<string, number>();
      const clientCadenceLineCounts = new Map<string, number>();
      const contractCadenceFrequencies = new Map<string, string[]>();
      for (const row of lineCadenceRows) {
        const total = Number(row.total ?? 0);
        if ((row.cadence_owner ?? 'client') === 'contract') {
          contractCadenceLineCounts.set(row.contract_id, (contractCadenceLineCounts.get(row.contract_id) ?? 0) + total);
          const frequency = canonicalCadenceName(row.billing_frequency);
          if (frequency) {
            const frequencies = contractCadenceFrequencies.get(row.contract_id) ?? [];
            if (!frequencies.includes(frequency)) frequencies.push(frequency);
            contractCadenceFrequencies.set(row.contract_id, frequencies);
          }
        } else {
          clientCadenceLineCounts.set(row.contract_id, (clientCadenceLineCounts.get(row.contract_id) ?? 0) + total);
        }
      }

      // A line whose billing profile sets its own cycle bills on that one, not on
      // the client's: it counts as a line with its own frequency.
      const cycleOverrides = await loadLineCycleOverrides(knexOrTrx, tenant);
      if (cycleOverrides.size > 0) {
        const overriddenLines = await db.table('contract_lines')
          .whereIn('contract_line_id', [...cycleOverrides.keys()])
          .whereIn('contract_id', listedContractIds)
          .where('is_active', true)
          .select('contract_id', 'contract_line_id') as Array<{ contract_id: string; contract_line_id: string }>;
        for (const { contract_id, contract_line_id } of overriddenLines) {
          clientCadenceLineCounts.set(contract_id, (clientCadenceLineCounts.get(contract_id) ?? 1) - 1);
          contractCadenceFrequencies.set(contract_id, [...new Set([
            ...(contractCadenceFrequencies.get(contract_id) ?? []),
            cycleOverrides.get(contract_line_id)!,
          ])]);
        }
      }

      const tenantToday = await getTenantLocalToday(knexOrTrx, tenant);
      return rows.map((row: any) => {
        const assignmentStatus = deriveClientContractStatus({
          now: tenantToday,
          isActive: Boolean(row.assignment_is_active),
          startDate: row.start_date,
          endDate: row.end_date,
          contractStatus: row.contract_header_status,
        });

        return {
          ...row,
          status: assignmentStatus,
          assignment_status: assignmentStatus,
          contract_header_status: row.contract_header_status ?? row.status,
          contract_cadence_line_count: contractCadenceLineCounts.get(row.contract_id) ?? 0,
          client_cadence_line_count: clientCadenceLineCounts.get(row.contract_id) ?? 0,
          contract_cadence_billing_frequencies: contractCadenceFrequencies.get(row.contract_id) ?? [],
        };
      });
    } catch (error) {
      console.error('Error fetching contracts with clients:', error);
      throw error;
    }
  },

  /**
   * Get a contract by ID.
   */
  getById: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string
  ): Promise<IContract | null> => {
    if (!tenant) {
      throw new Error('Tenant context is required for fetching contracts');
    }

    try {
      const contract = await contractTable<IContract>(knexOrTrx, tenant, 'contracts')
        .where({ contract_id: contractId })
        .andWhere((builder) =>
          builder.whereNull('is_template').orWhere('is_template', false)
        )
        .first();

      return contract ?? null;
    } catch (error) {
      console.error(`Error fetching contract ${contractId}:`, error);
      throw error;
    }
  },

  /**
   * Create a new contract.
   */
  create: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contract: Omit<IContract, 'contract_id'>
  ): Promise<IContract> => {
    if (!tenant) {
      throw new Error('Tenant context is required for creating contracts');
    }

    assertNonTemplateContractOwner(contract, 'create');

    const timestamp = new Date().toISOString();
    const payload = {
      ...contract,
      owner_client_id: normalizeOwnerClientId(contract.owner_client_id),
      contract_id: uuidv4(),
      tenant,
      created_at: timestamp,
      updated_at: timestamp
    };

    try {
      const [created] = await contractTable<IContract>(knexOrTrx, tenant, 'contracts').insert(payload).returning('*');
      return created;
    } catch (error) {
      console.error('Error creating contract:', error);
      throw error;
    }
  },

  /**
   * Update a contract.
   */
  update: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string,
    updateData: Partial<IContract>
  ): Promise<IContract> => {
    if (!tenant) {
      throw new Error('Tenant context is required for updating contracts');
    }

    try {
      assertNonTemplateContractOwner(updateData, 'update');

      const sanitized: Partial<IContract> = {
        ...updateData,
        owner_client_id: updateData.owner_client_id === undefined
          ? undefined
          : normalizeOwnerClientId(updateData.owner_client_id),
        tenant: undefined,
        contract_id: undefined,
        created_at: undefined,
        updated_at: new Date().toISOString()
      };

      const [updated] = await contractTable<IContract>(knexOrTrx, tenant, 'contracts')
        .where({ contract_id: contractId })
        .andWhere((builder) =>
          builder.whereNull('is_template').orWhere('is_template', false)
        )
        .update(sanitized)
        .returning('*');

      if (!updated) {
        throw new Error(`Contract ${contractId} not found`);
      }

      return updated;
    } catch (error) {
      console.error(`Error updating contract ${contractId}:`, error);
      throw error;
    }
  },

  /**
   * Get contract lines for a contract.
   */
  getContractLines: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string
  ): Promise<IContractLine[]> => {
    if (!tenant) {
      throw new Error('Tenant context is required for fetching contract lines');
    }

    try {
      return await contractTable<IContractLine>(knexOrTrx, tenant, 'contract_lines as cl')
        .where('cl.contract_id', contractId)
        .select(
          'cl.tenant',
          'cl.contract_id',
          'cl.contract_line_id',
          'cl.display_order',
          'cl.custom_rate',
          'cl.billing_timing',
          'cl.created_at',
          'cl.updated_at',
          'cl.contract_line_name',
          'cl.billing_frequency',
          'cl.contract_line_type',
          'cl.description',
          'cl.service_category'
        );
    } catch (error) {
      console.error(`Error fetching contract lines for contract ${contractId}:`, error);
      throw error;
    }
  },

  /**
   * Check if an expired contract should be reactivated based on its end dates.
   * If an expired contract has end dates extended to the future, reactivate it.
   */
  checkAndReactivateExpiredContract: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string
  ): Promise<void> => {
    if (!tenant) {
      throw new Error('Tenant context is required for checking contract reactivation');
    }

    try {
      await checkAndReactivateExpiredContractShared(knexOrTrx, tenant, contractId);
    } catch (error) {
      console.error(`Error checking contract ${contractId} reactivation:`, error);
      throw error;
    }
  },

  /**
   * Check if a contract should be expired based on its end date and update if necessary.
   * A contract is expired if ALL of its client assignments have end dates in the past.
   */
  checkAndUpdateExpiredStatus: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string
  ): Promise<void> => {
    if (!tenant) {
      throw new Error('Tenant context is required for checking contract expiration');
    }

    try {
      const contract = await contractTable<IContract>(knexOrTrx, tenant, 'contracts')
        .where({ contract_id: contractId })
        .first();

      if (!contract) {
        return;
      }

      if (contract.status !== 'active') {
        return;
      }

      const assignments = await contractTable(knexOrTrx, tenant, 'client_contracts')
        .where({ contract_id: contractId })
        .select('end_date');

      if (assignments.length === 0) {
        return;
      }

      const endDates = assignments
        .map((a) => a.end_date)
        .filter((date): date is string => date !== null && date !== undefined);

      if (endDates.length === 0) {
        return;
      }

      if (endDates.length < assignments.length) {
        return;
      }

      const latestEndDate = endDates.sort().reverse()[0];
      const now = new Date();
      const latestEndDateObj = new Date(latestEndDate);

      if (latestEndDateObj < now) {
        await contractTable(knexOrTrx, tenant, 'contracts')
          .where({ contract_id: contractId })
          .update({
            status: 'expired',
            updated_at: new Date().toISOString()
          });
      }
    } catch (error) {
      console.error(`Error checking contract ${contractId} expiration:`, error);
      // Don't throw - this is a background check, don't fail the main operation
    }
  }
};

export default Contract;
