import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { BillingArea } from '@alga-psa/authorization/bundles/catalog';
import type { IUser } from '@alga-psa/types';

/**
 * A `billing` permission check that names the billing area it guards. Without a `billing_areas` bundle rule for
 * the user and action this is exactly `hasPermission(user, 'billing', action)`; with one, the check passes only
 * when the rule admits `area`. Untagged billing checks are denied to users narrowed by such a rule.
 */
export function hasBillingAreaPermission(
  user: IUser,
  area: BillingArea,
  action: string,
  knex?: Knex | Knex.Transaction
): Promise<boolean> {
  return hasPermission(user, 'billing', action, knex, { billingAreas: [area] });
}

/** Options for a `billing` check guarding the contracts area: contract templates, client contracts and contract lines. */
export const CONTRACTS_BILLING_AREA = { billingAreas: ['contracts'] } as const satisfies { billingAreas: readonly BillingArea[] };

/** Options for a `billing` check guarding the pricing area: service types, service categories, services and products. */
export const PRICING_BILLING_AREA = { billingAreas: ['pricing'] } as const satisfies { billingAreas: readonly BillingArea[] };

/** Options for a `billing` check that both the contracts and the pricing areas rely on. */
export const CONTRACTS_OR_PRICING_BILLING_AREA = {
  billingAreas: ['contracts', 'pricing'],
} as const satisfies { billingAreas: readonly BillingArea[] };
