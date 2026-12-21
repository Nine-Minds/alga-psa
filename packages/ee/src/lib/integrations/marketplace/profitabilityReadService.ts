/**
 * Community Edition inert stub for the marketplace profitability dated cost &
 * allocation read service.
 *
 * Returns empty inert results in CE builds without touching the database or
 * importing anything from `ee/`.
 */
import type { Knex } from 'knex';
import type {
  MarketplaceProfitabilityReadResult,
  MarketplaceProfitabilityScope,
  ReadMarketplaceProfitabilityCostsInput,
  ReadMarketplaceProfitabilityOptions,
} from './profitabilityContracts';

export interface ReadProfitabilityCostsByClientInput
  extends ReadMarketplaceProfitabilityOptions {
  readonly clientId: string;
}

export interface ReadProfitabilityCostsByContractInput
  extends ReadMarketplaceProfitabilityOptions {
  readonly clientContractId: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly configId?: string | null;
}

export interface ReadProfitabilityCostsByPoolInput
  extends ReadMarketplaceProfitabilityOptions {
  readonly poolSubjectMappingId: string;
}

function toOptionalIso(value: Date | string | undefined): string | null {
  if (value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function emptyProfitabilityResult(
  tenant: string,
  scope: MarketplaceProfitabilityScope,
  options: ReadMarketplaceProfitabilityOptions
): MarketplaceProfitabilityReadResult {
  const isAsOf = options.asOf !== undefined;
  return {
    tenant,
    scope,
    queryMode: isAsOf ? 'as_of' : 'period',
    asOf: isAsOf ? toOptionalIso(options.asOf) : null,
    periodStart: isAsOf ? null : toOptionalIso(options.periodStart),
    periodEnd: isAsOf ? null : toOptionalIso(options.periodEnd),
    observedAsOf: toOptionalIso(options.observedAsOf),
    lines: [],
    attributedLines: [],
    unattributedResidualLines: [],
    unmatchedStatementLines: [],
    replacedEstimates: [],
    poolResiduals: [],
    currencies: [],
    totalsByCurrency: {},
    reviewFlags: [],
    hasFinalStatements: false,
    hasEstimatedCosts: false,
    hasUnattributedResidual: false,
    hasReviewFlags: false,
  };
}

export async function readMarketplaceProfitabilityCosts(
  _conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadMarketplaceProfitabilityCostsInput
): Promise<MarketplaceProfitabilityReadResult> {
  return emptyProfitabilityResult(tenant, input.scope, input);
}

export async function readProfitabilityCostsByClient(
  _conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadProfitabilityCostsByClientInput
): Promise<MarketplaceProfitabilityReadResult> {
  const { clientId, ...options } = input;
  return emptyProfitabilityResult(tenant, { kind: 'client', clientId }, options);
}

export async function readProfitabilityCostsByContract(
  _conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadProfitabilityCostsByContractInput
): Promise<MarketplaceProfitabilityReadResult> {
  const { clientContractId, contractLineId, serviceId, configId, ...options } = input;
  return emptyProfitabilityResult(
    tenant,
    {
      kind: 'contract',
      clientContractId,
      ...(contractLineId !== undefined ? { contractLineId } : {}),
      ...(serviceId !== undefined ? { serviceId } : {}),
      ...(configId !== undefined ? { configId } : {}),
    },
    options
  );
}

export async function readProfitabilityCostsByPool(
  _conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadProfitabilityCostsByPoolInput
): Promise<MarketplaceProfitabilityReadResult> {
  const { poolSubjectMappingId, ...options } = input;
  return emptyProfitabilityResult(
    tenant,
    { kind: 'pool', poolSubjectMappingId },
    options
  );
}
