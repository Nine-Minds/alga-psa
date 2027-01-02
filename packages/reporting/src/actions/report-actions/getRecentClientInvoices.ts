'use server';

import { createTenantKnex, localDateForInstant, resolveEffectiveTimeZone } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import type { IInvoice } from '@alga-psa/types';
import { z } from 'zod';
import { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { tenantDb } from '@alga-psa/db';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { whereSettledPayment } from '@alga-psa/shared/billingClients/billingProfileAr';
import { isArNonReceivableStatus, isArPaidStatus } from '@alga-psa/shared/billingClients/arAgingReport';
import { clientOutOfScopeError, reportingActionErrorFrom, type ReportingActionError } from './reportingActionErrors';
// Removed safe-action import as it's not the standard pattern here
// Define the schema for the input parameters
const InputSchema = z.object({
  clientId: z.string().guid(),
  limit: z.number().int().positive().optional().default(10),
});

// Define the type for the returned invoice data, selecting only necessary fields
export type RecentInvoice = Pick<IInvoice, 'invoice_id' | 'invoice_number' | 'invoice_date' | 'due_date' | 'total_amount' | 'status' | 'currency_code'> & {
  /**
   * total − credit applied − net payments; null when nothing is owed by rule
   * rather than by arithmetic: a draft is not owed yet, a voided invoice is not
   * owed any more.
   */
  balance_due: number | null;
};

/**
 * Server action to fetch recent invoices for a specific client.
 *
 * @param clientId - The UUID of the client.
 * @param limit - The maximum number of invoices to return (default: 10).
 * @returns A promise that resolves to an array of recent invoices or throws an error.
 */
export const getRecentClientInvoices = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; limit?: number }
): Promise<RecentInvoice[] | ReportingActionError> => {
  // Validate input
  const validationResult = InputSchema.safeParse(input);
  if (!validationResult.success) {
    return reportingActionErrorFrom(validationResult.error)!;
  }
  const { clientId, limit } = validationResult.data;

  const { knex } = await createTenantKnex();

  // Client portal users may only see their own client's invoices: the
  // caller-supplied clientId is never trusted — resolve the client from the
  // session contact and require it to match.
  if (user.user_type === 'client') {
    let portalClientId = typeof user.clientId === 'string' && user.clientId.length > 0
      ? user.clientId
      : null;
    if (!portalClientId && user.contact_id) {
      const contact = await tenantDb(knex, tenant).table('contacts')
        .where({ contact_name_id: user.contact_id })
        .select('client_id')
        .first<{ client_id: string | null }>();
      portalClientId = contact?.client_id ?? null;
    }
    if (!portalClientId || portalClientId !== clientId) {
      return permissionError('Permission denied: cannot access invoices for another client', 'msp/invoicing:errors.permissions.otherClientInvoices');
    }
  }

  // A client-restricted internal user gets no invoices of a client outside their scope.
  const outOfScope = await clientOutOfScopeError(knex, tenant, user, clientId, { resources: ['client', 'billing'] });
  if (outOfScope) return outOfScope;

  console.log(`Fetching recent invoices for client ${clientId} in tenant ${tenant}, limit ${limit}`);

  try {
    const invoices: RecentInvoice[] = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const zone = await resolveEffectiveTimeZone(trx, tenant, user.user_id);
      const today = localDateForInstant(new Date(), zone).toString();
      // `tenant` rides along so the join can match on the distribution key —
      // Citus only pushes the join to a single shard when it does.
      const netPayments = trx('invoice_payments')
        .modify(whereSettledPayment, today, zone)
        .where({ tenant })
        .groupBy('tenant', 'invoice_id')
        .select('tenant', 'invoice_id')
        .sum({ paid_amount: 'amount' })
        .as('ip');

      const rows = await trx('invoices as i')
        .leftJoin(netPayments, function joinNetPayments() {
          this.on('ip.invoice_id', '=', 'i.invoice_id').andOn('ip.tenant', '=', 'i.tenant');
        })
        .select(
          'i.invoice_id',
          'i.invoice_number',
          'i.invoice_date',
          'i.due_date',
          'i.total_amount',
          'i.status',
          'i.currency_code',
          'i.credit_applied',
          'i.finalized_at',
          'ip.paid_amount'
        )
        .where({
          'i.client_id': clientId,
          'i.tenant': tenant,
        })
        .orderBy('i.invoice_date', 'desc')
        .limit(limit);

      return rows.map((row: any): RecentInvoice => {
        const isDraft = row.finalized_at == null && row.status === 'draft';
        // Voiding keeps finalized_at and the gross total and only zeroes the
        // credit, so the formula alone would report a voided invoice's full
        // amount as owed — the row stays listed, with nothing due.
        const isVoided = isArNonReceivableStatus(row.status);
        return {
          invoice_id: row.invoice_id,
          invoice_number: row.invoice_number,
          invoice_date: row.invoice_date,
          due_date: row.due_date,
          total_amount: row.total_amount,
          status: row.status,
          currency_code: row.currency_code,
          balance_due: isDraft || isVoided
            ? null
            // Marked paid by webhook: settled, with no payment row to subtract.
            : isArPaidStatus(row.status) ? 0 : Math.max(0, Number(row.total_amount ?? 0) - Number(row.credit_applied ?? 0) - Number(row.paid_amount ?? 0)),
        };
      });
    });

    console.log(`Found ${invoices.length} recent invoices for client ${clientId}`);
    return invoices;
  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    console.error(`Error fetching recent invoices for client ${clientId} in tenant ${tenant}:`, error);
    throw error;
  }
});
