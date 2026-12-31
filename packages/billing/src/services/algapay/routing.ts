import type {
  AlgapayConnectionRow,
  AlgapayInvoiceDelegationRow,
  AlgapayMerchantMappingRow,
} from '@alga-psa/db';
import { AlgaPayPublishGateError } from './types';

/** Immutable merchant/connection ownership pinned on an `algapay_invoice_delegations` row. */
export interface PinnedAlgaPayRoute {
  connectionId: string;
  mappingId: string;
  merchantRef: string;
  provider: string;
}

/**
 * Validated outbound route returned by the canonical publish gate (`assertAlgaPayPublishAllowed`)
 * and routing resolvers (`resolveNewInvoiceRoute`, `resolveExistingDelegationRoute`).
 */
export interface ResolvedAlgaPayRoute extends PinnedAlgaPayRoute {
  tenant: string;
  writerGeneration: number;
  connection: AlgapayConnectionRow;
  mapping: AlgapayMerchantMappingRow;
  delegation?: AlgapayInvoiceDelegationRow;
}

/**
 * Extracts the immutable pinned route identity from a delegation row.
 */
export function pinnedRouteFromDelegation(
  delegation: Pick<AlgapayInvoiceDelegationRow, 'connection_id' | 'mapping_id' | 'merchant_ref' | 'provider'>,
): PinnedAlgaPayRoute {
  return {
    connectionId: delegation.connection_id,
    mappingId: delegation.mapping_id,
    merchantRef: delegation.merchant_ref,
    provider: delegation.provider,
  };
}

/**
 * Immutability guard: refuses any attempt to re-route or mutate an existing delegation
 * to a different connection, mapping, merchant_ref, or provider (CONTRACT §3).
 */
export function assertDelegationRoutingImmutable(
  existing: Pick<
    AlgapayInvoiceDelegationRow,
    'connection_id' | 'mapping_id' | 'merchant_ref' | 'provider'
  > & { delegation_id?: string },
  proposed: Partial<PinnedAlgaPayRoute>,
): void {
  const mismatches: string[] = [];
  if (proposed.connectionId !== undefined && proposed.connectionId !== existing.connection_id) {
    mismatches.push('connection_id');
  }
  if (proposed.mappingId !== undefined && proposed.mappingId !== existing.mapping_id) {
    mismatches.push('mapping_id');
  }
  if (proposed.merchantRef !== undefined && proposed.merchantRef !== existing.merchant_ref) {
    mismatches.push('merchant_ref');
  }
  if (proposed.provider !== undefined && proposed.provider !== existing.provider) {
    mismatches.push('provider');
  }
  if (mismatches.length > 0) {
    throw new AlgaPayPublishGateError(
      'immutable_routing',
      `Refusing to re-route existing invoice delegation; immutable fields differ: ${mismatches.join(', ')}.`,
      {
        connectionId: existing.connection_id,
        mappingId: existing.mapping_id,
        delegationId: existing.delegation_id,
      },
    );
  }
}

/**
 * Verifies that an existing delegation's pinned routing exactly matches the target merchant mapping.
 */
export function assertDelegationMatchesMapping(
  delegation: Pick<
    AlgapayInvoiceDelegationRow,
    'delegation_id' | 'connection_id' | 'mapping_id' | 'merchant_ref' | 'provider'
  >,
  mapping: Pick<AlgapayMerchantMappingRow, 'connection_id' | 'mapping_id' | 'merchant_ref' | 'provider'>,
): void {
  assertDelegationRoutingImmutable(delegation, {
    connectionId: mapping.connection_id,
    mappingId: mapping.mapping_id,
    merchantRef: mapping.merchant_ref,
    provider: mapping.provider,
  });
}
