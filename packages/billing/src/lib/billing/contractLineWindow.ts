import { assignmentEndExclusive } from '@alga-psa/shared/billingClients/assignmentEndBoundary';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isValidDateOnly } from './dateOnly';
import { normalizeContractLineDate } from './contractLineCoverage';

export { isValidDateOnly } from './dateOnly';

export { normalizeContractLineDate, resolveContractLineBillingWindow } from './contractLineCoverage';
export type { ContractLineBillingWindow } from './contractLineCoverage';

export interface ContractLineWindowInput {
  start_date?: string | null;
  end_date?: string | null;
}

/**
 * Validates authored contract-line start/end dates.
 *
 * Returns a user-safe error string, or null when the dates are valid. Dates must
 * be real calendar dates, must not invert, and must fall inside the active
 * `client_contracts` assignment for the contract. A partial update merges with
 * the line's existing bounds first, so changing only one side cannot silently
 * produce an inverted window. When the contract has no active assignment there
 * is no client period to constrain to, so only intrinsic ordering is enforced.
 */
export async function validateContractLineWindow(
  trx: Knex.Transaction,
  tenant: string,
  contractId: string,
  input: ContractLineWindowInput,
  existing?: ContractLineWindowInput,
): Promise<string | null> {
  const startProvided = input.start_date !== undefined;
  const endProvided = input.end_date !== undefined;

  // A provided null clears the bound; an omitted field keeps the existing one.
  // Existing values may be driver `Date`s, so normalize them before comparing.
  const startText = startProvided
    ? (input.start_date == null ? null : String(input.start_date).trim())
    : normalizeContractLineDate(existing?.start_date);
  const endText = endProvided
    ? (input.end_date == null ? null : String(input.end_date).trim())
    : normalizeContractLineDate(existing?.end_date);

  if (startText && !isValidDateOnly(startText)) {
    return 'Line start date must be a valid date.';
  }
  if (endText && !isValidDateOnly(endText)) {
    return 'Line end date must be a valid date.';
  }

  const start = startText || null;
  const end = endText || null;
  if (start && end && end <= start) {
    return 'Line end date must be after the line start date.';
  }

  // No authored bound means nothing to constrain to the assignment; skip the
  // lookup so flows that never touch dates add no query.
  if (!start && !end) {
    return null;
  }

  const db = tenantDb(trx, tenant);
  const query = db.table('client_contracts as cc');
  db.tenantJoin(query, 'contracts as c', 'c.contract_id', 'cc.contract_id');
  const assignment = await query
    .where({ 'cc.contract_id': contractId, 'cc.is_active': true })
    .first('cc.start_date', 'cc.end_date');

  const assignmentStart = normalizeContractLineDate(assignment?.start_date);
  const assignmentEnd = assignmentEndExclusive(normalizeContractLineDate(assignment?.end_date));

  if (start && assignmentStart && start < assignmentStart) {
    return 'Line start date cannot be before the client contract starts.';
  }
  if (end && assignmentEnd && end > assignmentEnd) {
    return 'Line end date cannot be after the client contract ends.';
  }
  return null;
}
