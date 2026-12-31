import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db/tenantDb';
import { isPaymentTerms } from './paymentPreferences';
import { paymentTermAssignmentSchema } from './paymentTermRules';

export class InvalidPaymentTermError extends Error {
  constructor() {
    super('Choose one of the listed payment terms.');
  }
}

/** Pass only the previous value read from this same record in the caller's transaction. */
export async function assertPaymentTermAssignment(
  trx: Knex, tenant: string, value: unknown, previous?: unknown,
): Promise<void> {
  const parsed = paymentTermAssignmentSchema.safeParse(value);
  if (!parsed.success) {
    // Existing free text can round-trip, but never become a new assignment.
    if (typeof value === 'string' && value === previous) return;
    throw new InvalidPaymentTermError();
  }
  const id = parsed.data;
  if (!id || isPaymentTerms(id)) return;

  const query = tenantDb(trx, tenant).table('tenant_payment_terms').where({ payment_term_id: id });
  if (trx.isTransaction) query.forShare();
  const row = await query.first('is_active');
  if (!row || (!row.is_active && previous !== id)) throw new InvalidPaymentTermError();
}
