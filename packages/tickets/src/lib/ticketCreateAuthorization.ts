import type { Knex } from 'knex';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import {
  authorizeTicketRecordCandidate,
  type TicketCandidate,
} from '@alga-psa/authorization/ticketRecordAuthorization';

/** Compatibility entry point for existing MSP creation commands. */
export function assertTicketCreateAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  candidate: TicketCandidate,
  options: { inheritedBillingProfile?: boolean } = {},
): Promise<void> {
  return authorizeTicketRecordCandidate({ trx, tenant, user, candidate, requireCreatePermission: true, ...options });
}
