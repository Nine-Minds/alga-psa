import type { Knex } from 'knex';
import { BILLABLE_TICKET_MATERIAL_MODE } from './ticketMaterialBilling';

export type TicketChargeSourceKind = 'ticket_material' | 'ticket_fixed_fee';

export interface TicketChargeSourceClaim {
  sourceId: string;
  sourceUpdatedAt: string;
  expected?: {
    clientId?: string;
    serviceId?: string;
    quantity?: number;
    rate?: number;
    currencyCode?: string;
  };
}

const sourceConfig: Record<TicketChargeSourceKind, { table: string; idColumn: string; billableOnly: boolean }> = {
  ticket_material: { table: 'ticket_materials', idColumn: 'ticket_material_id', billableOnly: true },
  ticket_fixed_fee: { table: 'ticket_fixed_fee_services', idColumn: 'entry_id', billableOnly: false },
};

// Only ticket_materials carries billing_mode: a non-billable or contract-covered row must never be
// claimed. The mode is a compile-time constant, inlined so the tenant stays the last binding.
export async function claimTicketChargeSources(
  trx: Knex.Transaction,
  tenant: string,
  sourceKind: TicketChargeSourceKind,
  claims: TicketChargeSourceClaim[],
  invoiceId: string,
  claimedAt: string,
): Promise<Set<string>> {
  if (claims.length === 0) return new Set();

  const { table, idColumn, billableOnly } = sourceConfig[sourceKind];
  const orderedClaims = [...claims].sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  if (orderedClaims.some(({ sourceUpdatedAt }) => !sourceUpdatedAt)) {
    throw new Error(`${sourceKind} source versions are required.`);
  }
  // Each source may back exactly one invoice line; a repeated id would make
  // the claimed-count check pass for the wrong reason.
  const duplicate = orderedClaims.find((claim, index) => index > 0 && orderedClaims[index - 1].sourceId === claim.sourceId);
  if (duplicate) {
    throw new Error(`${sourceKind} source ${duplicate.sourceId} appears on more than one invoice line; each source can be billed only once.`);
  }

  const values = orderedClaims.map(() => (
    '(?::uuid, ?::timestamptz, ?::uuid, ?::uuid, ?::integer, ?::bigint, ?::text)'
  )).join(', ');
  const bindings: Array<string | number | null> = [invoiceId, claimedAt, claimedAt];
  bindings.push(...orderedClaims.flatMap(({ sourceId, sourceUpdatedAt, expected }) => [
    sourceId,
    sourceUpdatedAt,
    expected?.clientId ?? null,
    expected?.serviceId ?? null,
    expected?.quantity ?? null,
    expected?.rate ?? null,
    expected?.currencyCode ?? null,
  ]));
  bindings.push(tenant);

  const result = await trx.raw(
    `UPDATE ${table} AS source
     SET is_billed = TRUE,
         billed_invoice_id = ?,
         billed_at = ?,
         updated_at = ?
     FROM (VALUES ${values}) AS requested(
       source_id, source_updated_at, client_id, service_id, quantity, rate, currency_code
     )
     WHERE source.tenant = ?
       AND source.${idColumn} = requested.source_id
       AND source.updated_at = requested.source_updated_at
       AND source.is_billed = FALSE
       ${billableOnly ? `AND source.billing_mode = '${BILLABLE_TICKET_MATERIAL_MODE}'` : ''}
       AND (requested.client_id IS NULL OR source.client_id = requested.client_id)
       AND (requested.service_id IS NULL OR source.service_id = requested.service_id)
       AND (requested.quantity IS NULL OR source.quantity = requested.quantity)
       AND (requested.rate IS NULL OR source.rate = requested.rate)
       AND (requested.currency_code IS NULL OR source.currency_code = requested.currency_code)
     RETURNING source.${idColumn} AS source_id`,
    bindings,
  ) as { rows: Array<{ source_id: string }> };

  return new Set(result.rows.map(({ source_id }) => source_id));
}
