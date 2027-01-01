'use server';

import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createTenantKnex } from '../db';
import { IClientContractLine } from '../../interfaces/billing.interfaces';
import { formatISO } from 'date-fns';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { assertCommercialReadPermission } from '@alga-psa/auth/lib/commercialAccess';

type EligibleContractLine = IClientContractLine & {
  contract_line_type: string;
  bucket_overlay?: {
    config_id: string;
    total_minutes?: number | null;
    overage_rate?: number | null;
    allow_rollover?: boolean | null;
  };
};

/**
 * Determines the default contract line for a time entry or usage record
 * @param clientId The client ID
 * @param serviceId The service ID
 * @returns The recommended contract line ID or null if explicit selection is required
 */
export async function determineDefaultContractLine(
  clientId: string,
  serviceId: string
): Promise<string | null> {
  const { knex, tenant } = await createTenantKnex();
  
  if (!tenant) {
    throw new Error("Tenant context not found");
  }

  try {
    // Get all contract lines for the client that include this service
    const eligibleContractLines = await getEligibleContractLines(knex, tenant, clientId, serviceId);

    // If only one contract line exists, use it
    if (eligibleContractLines.length === 1) {
      return eligibleContractLines[0].client_contract_line_id;
    }

    // If no contract lines exist, return null
    if (eligibleContractLines.length === 0) {
      return null;
    }

    // Prefer contract lines that have a bucket overlay configuration
    const overlayContractLines = eligibleContractLines.filter(contractLine => contractLine.bucket_overlay?.config_id);
    if (overlayContractLines.length === 1) {
      return overlayContractLines[0].client_contract_line_id;
    }

    // If we have multiple contract lines and no clear default, return null to require explicit selection
    return null;
  } catch (error) {
    console.error('Error determining default contract line:', error);
    return null;
  }
}

/**
 * Gets all eligible contract lines for a client and service
 * @param knex The Knex instance
 * @param tenant The tenant ID
 * @param clientId The client ID
 * @param serviceId The service ID
 * @returns Array of eligible contract lines
 */
export async function getEligibleContractLines(
  knex: Knex,
  tenant: string,
  clientId: string,
  serviceId: string
): Promise<EligibleContractLine[]> {
  if (typeof clientId !== 'string' || clientId.trim().length === 0) return [];
  const db = tenantDb(knex, tenant);

  // First, get the service category for the given service
  const serviceInfo = await db.table('service_catalog')
    .where('service_catalog.service_id', serviceId)
    .first('category_id', 'custom_service_type_id as service_type_id');
  
  if (!serviceInfo) {
    console.warn(`Service not found: ${serviceId}`);
    return [];
  }
  
  // Build the query to get eligible contract lines
  // NOTE: client_contract_lines table was dropped - contracts are now client-specific via client_contracts
  // Path: client_contracts -> contracts -> contract_lines -> contract_line_services
  const query = db.table('client_contracts');
  db.tenantJoin(query, 'contracts', 'client_contracts.contract_id', 'contracts.contract_id');
  db.tenantJoin(query, 'contract_lines', 'contracts.contract_id', 'contract_lines.contract_id');
  db.tenantJoin(
    query,
    'contract_line_services',
    'contract_lines.contract_line_id',
    'contract_line_services.contract_line_id'
  );
  // Scope-resolution rule (weighted-burn model): the service draws from a pool
  // when it is an explicit member of a line bucket OR the line has a catch-all
  // (covers_all_services) bucket. Replacement for the legacy per-service
  // configuration_type='Bucket' overlay join.
  db.tenantJoin(
    query,
    'contract_line_bucket_services as member',
    'member.contract_line_id',
    'contract_lines.contract_line_id',
    {
      type: 'left',
      on: (join) => {
        join.andOn('member.service_id', '=', 'contract_line_services.service_id');
      },
    }
  );
  db.tenantJoin(
    query,
    'contract_line_buckets as catch_all',
    'catch_all.contract_line_id',
    'contract_lines.contract_line_id',
    {
      type: 'left',
      on: (join) => {
        join.andOnVal('catch_all.covers_all_services', '=', true);
      },
    }
  );
  query.where({
      'client_contracts.client_id': clientId,
      'client_contracts.is_active': true,
      'contract_lines.is_active': true,
      'contract_line_services.service_id': serviceId
    })
    .where(function(this: Knex.QueryBuilder) {
      this.whereNull('contracts.is_system_managed_default')
        .orWhere('contracts.is_system_managed_default', false);
    })
    .where(function(this: Knex.QueryBuilder) {
      this.whereNull('client_contracts.end_date')
        .orWhere('client_contracts.end_date', '>', new Date().toISOString());
    });

  // Execute the query and return the results
  // Use contract_line_id as the identifier (since client_contract_lines table no longer exists)
  const rows = await query.select(
    'contract_lines.contract_line_id as client_contract_line_id', // Map to expected field name for compatibility
    'client_contracts.client_id',
    'contract_lines.contract_line_id',
    'client_contracts.start_date',
    'client_contracts.end_date',
    'client_contracts.is_active',
    'client_contracts.tenant',
    'client_contracts.client_contract_id',
    'contracts.contract_id',
    'contract_lines.contract_line_type',
    'contract_lines.contract_line_name',
    'contracts.contract_name',
    'member.bucket_id as member_bucket_id',
    'catch_all.bucket_id as catch_all_bucket_id'
  );

  return rows.map(row => {
    const {
      member_bucket_id,
      catch_all_bucket_id,
      start_date,
      end_date,
      ...rest
    } = row as Record<string, any>;

    const { bucket_overlay: existingOverlay, ...restWithoutOverlay } = rest;

    const bucket_config_id = member_bucket_id ?? catch_all_bucket_id ?? null;

    const bucket_overlay = bucket_config_id
      ? {
          config_id: bucket_config_id,
          total_minutes: null,
          overage_rate: null,
          allow_rollover: null
        }
      : existingOverlay;

    return {
      ...restWithoutOverlay,
      // Format dates to ISO strings
      start_date: start_date ? formatISO(start_date) : '',
      end_date: end_date ? formatISO(end_date) : null,
      bucket_overlay
    } as EligibleContractLine;
  });
}

/**
 * Validates if a contract line is valid for a given service
 * @param clientId The client ID
 * @param serviceId The service ID
 * @param contractLineId The contract line ID to validate
 * @returns True if the contract line is valid for the service, false otherwise
 */
export async function validateContractLineForService(
  clientId: string,
  serviceId: string,
  contractLineId: string
): Promise<boolean> {
  const { knex, tenant } = await createTenantKnex();
  
  if (!tenant) {
    throw new Error("Tenant context not found");
  }

  try {
    const eligibleContractLines = await getEligibleContractLines(knex, tenant, clientId, serviceId);
    return eligibleContractLines.some(contractLine => contractLine.client_contract_line_id === contractLineId);
  } catch (error) {
    console.error('Error validating contract line for service:', error);
    return false;
  }
}

/**
 * Allocates unassigned time entries or usage records to the appropriate contract line
 * @param clientId The client ID
 * @param serviceId The service ID
 * @param contractLineId The contract line ID to check against
 * @returns True if the unassigned entry should be allocated to this contract line, false otherwise
 */
export async function shouldAllocateUnassignedEntry(
  clientId: string,
  serviceId: string,
  contractLineId: string
): Promise<boolean> {
  const { knex, tenant } = await createTenantKnex();

  if (!tenant) {
    throw new Error("Tenant context not found");
  }

  try {
    const eligibleContractLines = await getEligibleContractLines(knex, tenant, clientId, serviceId);

    // If this is the only eligible contract line, allocate to it
    if (eligibleContractLines.length === 1 && eligibleContractLines[0].client_contract_line_id === contractLineId) {
      return true;
    }

    // If there are multiple eligible contract lines, prefer ones with bucket overlays
    const overlayContractLines = eligibleContractLines.filter(contractLine => contractLine.bucket_overlay?.config_id);
    if (overlayContractLines.length === 1 && overlayContractLines[0].client_contract_line_id === contractLineId) {
      return true;
    }

    // Otherwise, don't allocate unassigned entries to this contract line
    return false;
  } catch (error) {
    console.error('Error determining if unassigned entry should be allocated:', error);
    return false;
  }
}

/**
 * Gets eligible contract lines for a client and service - UI friendly version
 * @param clientId The client ID
 * @param serviceId The service ID
 * @returns Array of eligible contract lines with simplified structure
 */
// LEVERAGE: pattern eligible-contract-lines-for-ui — three near-identical copies of this lookup (packages/billing/src/lib, packages/scheduling/src/lib, server/src/lib/utils); the guard is shared (@alga-psa/auth/lib/commercialAccess), the body is not. A package-direction-safe shared implementation would remove two.
export async function getEligibleContractLinesForUI(
  clientId: string,
  serviceId: string
): Promise<Array<{
  client_contract_line_id: string;
  contract_line_name: string;
  contract_line_type: string;
  contract_name?: string;
  start_date: string;
  end_date: string | null;
  has_bucket_overlay: boolean;
  bucket_overlay?: EligibleContractLine['bucket_overlay'];
}>> {
  const currentUser = await getCurrentUser();
  if (!currentUser) {
    throw new Error('User not authenticated');
  }
  await assertCommercialReadPermission(currentUser);
  const { knex, tenant } = await createTenantKnex();

  if (!tenant) {
    throw new Error("Tenant context not found");
  }

  try {
    const contractLines = await getEligibleContractLines(knex, tenant, clientId, serviceId);

    // Transform to a simpler structure for UI
    // Transform to the structure expected by the UI, including dates
    return contractLines.map(contractLine => {
      const hasBucketOverlay = Boolean(contractLine.bucket_overlay?.config_id);

      return {
        client_contract_line_id: contractLine.client_contract_line_id,
        contract_line_name: contractLine.contract_line_name || 'Unnamed Contract Line',
        contract_line_type: contractLine.contract_line_type,
        contract_name: contractLine.contract_name,
        start_date: contractLine.start_date,
        end_date: contractLine.end_date,
        has_bucket_overlay: hasBucketOverlay,
        bucket_overlay: contractLine.bucket_overlay
      };
    });
  } catch (error) {
    console.error('Error getting eligible contract lines for UI:', error);
    return [];
  }
}

/**
 * Gets the client ID for a work item
 * @param workItemId The work item ID
 * @param workItemType The work item type ('project_task' or 'ticket')
 * @returns The client ID or null if not found
 */
export async function getClientIdForWorkItem(
  workItemId: string,
  workItemType: string
): Promise<string | null> {
  const { knex, tenant } = await createTenantKnex();
  
  if (!tenant) {
    throw new Error("Tenant context not found");
  }

  try {
    if (workItemType === 'project_task') {
      const db = tenantDb(knex, tenant);
      const query = db.table('project_tasks');
      db.tenantJoin(query, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
      db.tenantJoin(query, 'projects', 'project_phases.project_id', 'projects.project_id');
      const result = await query
        .where('project_tasks.task_id', workItemId)
        .first('projects.client_id');
      
      return result?.client_id || null;
    } else if (workItemType === 'ticket') {
      const result = await tenantDb(knex, tenant).table('tickets')
        .where('ticket_id', workItemId)
        .first('client_id');
      
      return result?.client_id || null;
    } else if (workItemType === 'interaction') {
      const result = await tenantDb(knex, tenant).table('interactions')
        .where('interaction_id', workItemId)
        .first('client_id');
      
      return result?.client_id || null;
    }
    
    return null;
  } catch (error) {
    console.error('Error getting client ID for work item:', error);
    return null;
  }
}
