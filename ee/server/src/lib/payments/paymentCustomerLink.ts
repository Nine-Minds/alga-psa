/** Unique `(tenant, provider_type, external_customer_id)`: one provider customer, one billing profile. */
export const PAYMENT_CUSTOMER_LINK_INDEX = 'client_payment_customers_external_unique';

/** Citus reports the shard's copy of the index, `<name>_<shardid>`. */
// LEVERAGE: pattern citus-constraint-name — server/src/lib/service-requests/pgUniqueConstraint.ts matches shard suffixes the same way.
const CONSTRAINT = new RegExp(`^${PAYMENT_CUSTOMER_LINK_INDEX}(_\\d+)?$`);

export function isPaymentCustomerLinkViolation(error: unknown): boolean {
  const candidate = error as { code?: unknown; constraint?: unknown } | null;
  return candidate?.code === '23505' && typeof candidate.constraint === 'string' && CONSTRAINT.test(candidate.constraint);
}
