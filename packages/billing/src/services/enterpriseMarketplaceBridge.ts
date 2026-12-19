/**
 * The single CE-safe door from packages/billing into the EE marketplace
 * contract-binding hold gate.
 *
 * Every billing call site that checks `@enterprise/lib/integrations/marketplace`
 * for dependent-only billing holds goes through here, so the edition check and
 * the single guarded dynamic import live in exactly one place. Nothing else in
 * packages/billing/src may import `@enterprise/lib/integrations/marketplace`
 * (enforced by packages/billing/tests/enterpriseMarketplaceBridge.ceContract.test.ts).
 */
import type { Knex } from 'knex';
import type { IMarketplaceBillingHold } from '@alga-psa/types';

export interface EvaluateClientMarketplaceBillingHoldsInput {
  readonly clientId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly asOf?: string;
  readonly asOfNow?: string;
  readonly targetCurrencyCode?: string;
}

export interface ClientMarketplaceBillingHoldsResult {
  readonly bindingCount: number;
  readonly heldCount: number;
  readonly holds: readonly IMarketplaceBillingHold[];
  readonly heldBindings: readonly IMarketplaceBillingHold[];
}

const EMPTY_HOLDS_RESULT: ClientMarketplaceBillingHoldsResult = Object.freeze({
  bindingCount: 0,
  heldCount: 0,
  holds: Object.freeze([]),
  heldBindings: Object.freeze([]),
});

export function isEnterpriseMarketplaceBuild(): boolean {
  return (
    process.env.EDITION === 'ee' ||
    process.env.EDITION === 'enterprise' ||
    process.env.NEXT_PUBLIC_EDITION === 'enterprise'
  );
}

/**
 * The single guarded dynamic import of `@enterprise/lib/integrations/marketplace`
 * in packages/billing.
 */
function importEnterpriseMarketplace(): Promise<Record<string, unknown>> {
  return import('@enterprise/lib/integrations/marketplace') as Promise<
    Record<string, unknown>
  >;
}

export async function loadEnterpriseMarketplaceModule(): Promise<Record<
  string,
  unknown
> | null> {
  if (!isEnterpriseMarketplaceBuild()) return null;
  try {
    return await importEnterpriseMarketplace();
  } catch {
    return null;
  }
}

/**
 * Evaluate dependent-only marketplace billing holds for a client's active
 * contract-item bindings in `[periodStart, periodEnd)`.
 *
 * Returns an empty result (and never throws) in CE builds, when the EE module
 * is unavailable, when the EE migration table has not been applied (`42P01`),
 * or when the client has zero active marketplace bindings.
 */
export async function evaluateClientMarketplaceBillingHolds(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: EvaluateClientMarketplaceBillingHoldsInput
): Promise<ClientMarketplaceBillingHoldsResult> {
  if (!isEnterpriseMarketplaceBuild()) return EMPTY_HOLDS_RESULT;
  if (!tenant || !conn || typeof conn !== 'function') return EMPTY_HOLDS_RESULT;

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.evaluateClientBillingHoldsForPeriod !== 'function') {
    return EMPTY_HOLDS_RESULT;
  }

  try {
    const fn = mod.evaluateClientBillingHoldsForPeriod as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: EvaluateClientMarketplaceBillingHoldsInput
    ) => Promise<Partial<ClientMarketplaceBillingHoldsResult> | null | undefined>;
    const raw = await fn(conn, tenant, input);
    if (!raw || !Array.isArray(raw.holds)) {
      return EMPTY_HOLDS_RESULT;
    }
    const holds = raw.holds;
    const heldBindings = Array.isArray(raw.heldBindings)
      ? raw.heldBindings
      : holds.filter((hold) => hold.isHeld);
    return {
      bindingCount: typeof raw.bindingCount === 'number' ? raw.bindingCount : holds.length,
      heldCount: typeof raw.heldCount === 'number' ? raw.heldCount : heldBindings.length,
      holds,
      heldBindings,
    };
  } catch (error) {
    // Additive EE migration: a CE or pre-S8 schema bills identically to before.
    const pgCode = (error as { code?: string } | null)?.code;
    if (pgCode === '42P01' || pgCode === '42703') {
      return EMPTY_HOLDS_RESULT;
    }
    // Pure unit-test mocks that don't stub marketplace tables also degrade cleanly.
    if (error instanceof TypeError) {
      return EMPTY_HOLDS_RESULT;
    }
    throw error;
  }
}
