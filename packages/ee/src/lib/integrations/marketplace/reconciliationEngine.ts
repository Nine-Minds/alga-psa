/**
 * Community Edition inert stub for marketplace period reconciliation and
 * dependent-only billing hold evaluation.
 *
 * Returns empty/inert results on client-level reads and fails fast with
 * `edition_unavailable` on single-binding evaluation. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import {
  MarketplaceContractBindingError,
  type MarketplaceContractItemBillingHold,
  type MarketplaceContractItemReconciliationResult,
} from './contractBindingContracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace period reconciliation and billing holds are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceContractBindingError('edition_unavailable', EDITION_ERROR_MESSAGE);
}

export interface ReconcileContractItemBindingInput {
  readonly bindingId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
}

export interface ReconcileClientBindingsInput {
  readonly clientId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
}

export interface ClientPeriodReconciliationSummary {
  readonly tenant: string;
  readonly clientId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly bindingCount: number;
  readonly heldCount: number;
  readonly actionableCount: number;
  readonly expectedUnusedCapacityCount: number;
  readonly inSyncCount: number;
  readonly results: readonly MarketplaceContractItemReconciliationResult[];
  readonly holds: readonly MarketplaceContractItemBillingHold[];
}

export interface EvaluateClientBillingHoldsInput {
  readonly clientId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
}

export interface ClientBillingHoldsResult {
  readonly tenant: string;
  readonly clientId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly bindingCount: number;
  readonly heldCount: number;
  readonly holds: readonly MarketplaceContractItemBillingHold[];
  readonly heldBindings: readonly MarketplaceContractItemBillingHold[];
}

export async function reconcileContractItemBindingForPeriod(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReconcileContractItemBindingInput
): Promise<MarketplaceContractItemReconciliationResult> {
  editionUnavailable();
}

export async function reconcileClientBindingsForPeriod(
  _conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReconcileClientBindingsInput
): Promise<ClientPeriodReconciliationSummary> {
  return {
    tenant,
    clientId: input.clientId,
    periodStart:
      input.periodStart instanceof Date
        ? input.periodStart.toISOString()
        : String(input.periodStart),
    periodEnd:
      input.periodEnd instanceof Date
        ? input.periodEnd.toISOString()
        : String(input.periodEnd),
    bindingCount: 0,
    heldCount: 0,
    actionableCount: 0,
    expectedUnusedCapacityCount: 0,
    inSyncCount: 0,
    results: [],
    holds: [],
  };
}

export async function evaluateContractItemBillingHold(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReconcileContractItemBindingInput
): Promise<MarketplaceContractItemBillingHold> {
  editionUnavailable();
}

export async function evaluateClientBillingHoldsForPeriod(
  _conn: Knex | Knex.Transaction,
  tenant: string,
  input: EvaluateClientBillingHoldsInput
): Promise<ClientBillingHoldsResult> {
  return {
    tenant,
    clientId: input.clientId,
    periodStart:
      input.periodStart instanceof Date
        ? input.periodStart.toISOString()
        : String(input.periodStart),
    periodEnd:
      input.periodEnd instanceof Date
        ? input.periodEnd.toISOString()
        : String(input.periodEnd),
    bindingCount: 0,
    heldCount: 0,
    holds: [],
    heldBindings: [],
  };
}
