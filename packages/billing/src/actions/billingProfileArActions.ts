'use server';

import type { Knex } from 'knex';
import { createTenantKnex, localDateForInstant, resolveEffectiveTimeZone, withTransaction } from '@alga-psa/db';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { actionError, type ActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import { listClientBillingProfiles } from '@alga-psa/shared/billingClients/billingProfiles';
import {
  clientArByCurrency,
  buildProfileStatement,
  whereInvoiceIsFinalized,
  whereInvoiceIsReceivable,
  whereInvoiceIsUnpaid,
  whereSettledPayment,
  type CurrencyArSummary,
  type ProfileStatement,
} from '@alga-psa/shared/billingClients/billingProfileAr';
import { getProfileCreditsByCurrency } from '../lib/creditBalance';

/**
 * Profile-scoped AR: balances, aging, credit, and statements (F112–F115).
 *
 * Decision D7 is what these read: a segmented client's receivable is one figure
 * per entity that gets billed, and the client figure is their sum. Both come
 * out of the same query here so the parts provably add up — a breakdown that
 * disagreed with the total would leave a collector with no way to tell which
 * number to trust.
 */

export type BillingProfileArError = ActionMessageError;

const permissionDenied = (): BillingProfileArError =>
  actionError('Permission denied: you do not have access to this client’s billing.', 'msp/billing:errors.permissions.clientBillingAccess');

/**
 * The client's AR, per billing profile and in total (F113, F115).
 *
 * A client with one profile gets one row equal to the totals — the same figure
 * it has always had — and `isSegmented` is false, which is the signal every
 * profile surface uses to stay hidden (decision D6).
 */
export const getClientArSummary = withAuth(async (
  user,
  { tenant },
  clientId: string,
): Promise<(CurrencyArSummary & { byCurrency: CurrencyArSummary[] }) | BillingProfileArError> => {
  if (!(await hasPermission(user, 'invoice', 'read'))) {
    return permissionDenied();
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const scope = await createClientScopeContext(trx, tenant, user);
    if (!(await scope.permits('client', clientId))) return permissionDenied();

    const db = (await import('@alga-psa/db')).tenantDb(trx, tenant);

    // Outstanding balance per invoice, net of recorded payments and applied
    // credit — the same definition the client command centre ages on, so the
    // two surfaces cannot disagree about what is owed.
    // `tenant` is selected and grouped so the join can match on the
    // distribution key as well as the invoice: Citus only pushes a join to a
    // single shard when the distribution column is part of it.
    const zone = await resolveEffectiveTimeZone(trx, tenant, user.user_id);
    const today = localDateForInstant(new Date(), zone).toString();
    const paidSubquery = db
      .table('invoice_payments')
      .modify(whereSettledPayment, today, zone)
      .select('tenant', 'invoice_id')
      .sum({ paid_amount: 'amount' })
      .groupBy('tenant', 'invoice_id')
      .as('ip');

    const query = db.table('invoices as i');
    query.leftJoin(paidSubquery, function joinPayments(this: Knex.JoinClause) {
      this.on('ip.invoice_id', '=', 'i.invoice_id').andOn('ip.tenant', '=', 'i.tenant');
    });
    // A voided invoice keeps its finalized_at and its gross total and loses its
    // applied credit, so without this it carries a full balance here while the
    // AR aging report leaves it out — one client, two different figures.
    whereInvoiceIsReceivable(query, 'i');
    whereInvoiceIsUnpaid(query, 'i');
    // Finalized means stamped OR no longer a draft — the rule the command
    // centre's AR card and the AR aging report read. Taking `finalized_at` as
    // the whole test left a client's per-profile balance at 0 while both of
    // those surfaces, on the same invoices, showed the money owed.
    whereInvoiceIsFinalized(query, 'i');
    const invoices = await query
      .where('i.client_id', clientId)
      .andWhere(function nonPrepayment(this: Knex.QueryBuilder) {
        this.whereNull('i.is_prepayment').orWhere('i.is_prepayment', false);
      })
      .select(
        'i.billing_profile_id',
        'i.currency_code',
        trx.raw("to_char(i.due_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') as due_date"),
        'i.total_amount',
        'i.credit_applied',
        'ip.paid_amount',
      );

    const profiles = await listClientBillingProfiles(trx, tenant, clientId, {
      includeInactive: true,
    });
    const credits = await getProfileCreditsByCurrency(trx, tenant, clientId);
    const client = await db.table('clients').where({ client_id: clientId }).first('default_currency_code');
    const byCurrency = clientArByCurrency(
      profiles, invoices, Date.parse(today), client?.default_currency_code || 'USD', credits,
    );
    return { ...byCurrency[0], byCurrency };
  });
});

/**
 * A statement for one billing profile over one period (F114).
 *
 * The profile is required rather than optional: a statement is a demand
 * addressed to whoever pays it, and a client-wide statement sent to a franchise
 * site would both disclose figures it has no right to and ask it to reconcile
 * money it never owed. A client-level view is the set of these, one per profile.
 */
export const getBillingProfileStatement = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingProfileId: string; periodStart: string; periodEnd: string },
): Promise<ProfileStatement | BillingProfileArError> => {
  if (!(await hasPermission(user, 'invoice', 'read'))) {
    return permissionDenied();
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const scope = await createClientScopeContext(trx, tenant, user);
    if (!(await scope.permits('client', input.clientId))) return permissionDenied();

    const profiles = await listClientBillingProfiles(trx, tenant, input.clientId, {
      includeInactive: true,
    });
    if (!profiles.some((profile) => profile.billing_profile_id === input.billingProfileId)) {
      // A profile from another client would produce a statement addressed to
      // the wrong entity, which is worse than producing nothing.
      return actionError('That billing profile does not belong to this client.', 'msp/billing:errors.billingProfile.notThisClient');
    }

    const zone = await resolveEffectiveTimeZone(trx, tenant, user.user_id);
    return buildProfileStatement(trx, tenant, input.clientId, input.billingProfileId, {
      start: input.periodStart,
      end: input.periodEnd,
    }, localDateForInstant(new Date(), zone).toString(), zone);
  });
});
