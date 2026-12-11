import type { Knex } from 'knex';

/**
 * Charge-creation policy for invoices that delegate tax to an accounting
 * system.
 *
 * Delegating tax (`tax_source` `pending_external` / `external`) is not enough
 * on its own to change how charges are persisted. The no-rate-is-taxable rule
 * and the `region_code`-first region fallback are a contract with a specific
 * provider's tax mapping, so they apply only when the tenant's active
 * accounting adapter opts in via `taxesUnratedDelegatedLines` in
 * `adapters/accounting/registry.ts` (Xero today). For every other adapter, and
 * with no connection, charges keep exactly the internal-tax rules.
 *
 * The active adapter is resolved with the same selection rules as outbound
 * sync (`resolveConnectedAccountingIntegration`). It is resolved only when the
 * invoice delegates tax (internal-tax invoices pay no extra reads) and at most
 * once per transaction, so a generation or edit that persists several charge
 * families shares one resolution.
 */
export interface DelegatedChargeTaxPolicy {
  /** The invoice's tax is calculated by the accounting system. */
  invoiceDelegatesTax: boolean;
  /**
   * The invoice delegates tax AND the active adapter taxes unrated lines:
   * no-rate charges persist as taxable and take the client's `region_code`
   * first. False means the internal-tax rules apply unchanged.
   */
  providerTaxesUnratedLines: boolean;
}

export function taxSourceDelegatesTax(taxSource: string | null | undefined): boolean {
  return taxSource === 'pending_external' || taxSource === 'external';
}

const perTransaction = new WeakMap<object, Map<string, Promise<boolean>>>();

async function resolveActiveAdapterTaxesUnratedLines(knex: Knex, tenant: string): Promise<boolean> {
  const { resolveConnectedAccountingIntegration } = await import('./connectedAccountingIntegration');
  const { adapterTaxesUnratedDelegatedLines } = await import('../../adapters/accounting/registry');
  try {
    const integration = await resolveConnectedAccountingIntegration(knex, tenant);
    return adapterTaxesUnratedDelegatedLines(integration?.adapterType ?? null);
  } catch {
    // Unknown provider: fall back to the internal-tax rules rather than
    // inventing a taxability the provider may not honour.
    return false;
  }
}

/**
 * Whether the tenant's active accounting adapter taxes unrated delegated
 * lines. Memoized per transaction object; a root (non-transaction) knex is
 * never memoized because connections can change between requests.
 */
export function activeAdapterTaxesUnratedLines(knex: Knex, tenant: string): Promise<boolean> {
  const isTransaction = Boolean((knex as unknown as { isTransaction?: boolean }).isTransaction);
  if (!isTransaction) {
    return resolveActiveAdapterTaxesUnratedLines(knex, tenant);
  }
  let byTenant = perTransaction.get(knex);
  if (!byTenant) {
    byTenant = new Map();
    perTransaction.set(knex, byTenant);
  }
  let pending = byTenant.get(tenant);
  if (!pending) {
    pending = resolveActiveAdapterTaxesUnratedLines(knex, tenant);
    byTenant.set(tenant, pending);
  }
  return pending;
}

export async function resolveDelegatedChargeTaxPolicy(
  knex: Knex,
  tenant: string,
  taxSource: string | null | undefined
): Promise<DelegatedChargeTaxPolicy> {
  const invoiceDelegatesTax = taxSourceDelegatesTax(taxSource);
  if (!invoiceDelegatesTax) {
    return { invoiceDelegatesTax: false, providerTaxesUnratedLines: false };
  }
  return {
    invoiceDelegatesTax,
    providerTaxesUnratedLines: await activeAdapterTaxesUnratedLines(knex, tenant),
  };
}
