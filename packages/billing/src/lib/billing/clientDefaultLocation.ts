import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

type TenantScopedKnex = Knex | Knex.Transaction;

/**
 * Normalize an explicit location/entity ID string so non-empty trimmed IDs win
 * and blank/whitespace-only strings are treated as unset (`null`).
 */
export function normalizeExplicitLocationId(
  locationId: string | null | undefined,
): string | null {
  if (typeof locationId !== 'string') {
    return null;
  }
  const trimmed = locationId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolve the client's default active location ID for billing flows.
 *
 * Precedence matches `getActiveClientLocationsForBilling` and `pickDefaultLocation`:
 *   1. `is_default` DESC
 *   2. `is_billing_address` DESC
 *   3. `location_name` ASC
 *
 * Returns `null` when `clientId` is absent/blank or the client has no active locations.
 */
export async function resolveDefaultClientLocationId(
  knexOrTrx: TenantScopedKnex,
  tenant: string,
  clientId: string | null | undefined,
): Promise<string | null> {
  const normalizedClientId = normalizeExplicitLocationId(clientId);
  if (!normalizedClientId) {
    return null;
  }

  const row = (await tenantDb(knexOrTrx, tenant)
    .table('client_locations')
    .where({
      client_id: normalizedClientId,
      is_active: true,
    })
    .orderBy('is_default', 'desc')
    .orderBy('is_billing_address', 'desc')
    .orderBy('location_name', 'asc')
    .select('location_id')
    .first()) as { location_id?: string | null } | undefined;

  return normalizeExplicitLocationId(row?.location_id);
}

/**
 * Resolve the default active location ID for a live contract's owning client.
 *
 * Skips template contracts (`contracts.is_template === true`) and resolves the
 * client from `client_contracts` first (preferring active assignments
 * deterministically), falling back to `contracts.owner_client_id` for contracts
 * inserted before their `client_contracts` assignment row (e.g. wizard saves).
 */
export async function resolveDefaultLocationIdForContract(
  knexOrTrx: TenantScopedKnex,
  tenant: string,
  contractId: string | null | undefined,
): Promise<string | null> {
  const normalizedContractId = normalizeExplicitLocationId(contractId);
  if (!normalizedContractId) {
    return null;
  }

  const db = tenantDb(knexOrTrx, tenant);
  const contract = (await db
    .table('contracts')
    .where({ contract_id: normalizedContractId })
    .first('is_template', 'owner_client_id')) as
    | { is_template?: boolean | null; owner_client_id?: string | null }
    | undefined;

  if (contract?.is_template === true) {
    return null;
  }

  const assignment = (await db
    .table('client_contracts')
    .where({ contract_id: normalizedContractId })
    .orderBy('is_active', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('client_contract_id', 'asc')
    .first('client_id')) as { client_id?: string | null } | undefined;

  const clientId =
    normalizeExplicitLocationId(assignment?.client_id) ??
    normalizeExplicitLocationId(contract?.owner_client_id);

  if (!clientId) {
    return null;
  }

  return resolveDefaultClientLocationId(knexOrTrx, tenant, clientId);
}
