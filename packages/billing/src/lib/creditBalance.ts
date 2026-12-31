import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

type CreditTarget = { billing_profile_id?: string | null; currency_code?: string | null };

/**
 * The S8 origin FK pins the tracking row to its source profile. Match the
 * immutable adjustment as well so spendability depends on the original
 * client and currency. The correlated subquery keeps credit row locks and
 * pagination on credit_tracking.
 * Listing callers use this predicate alone to preserve their ordinary-credit
 * filters. Drawdown callers use scopeCreditsToInvoice.
 */
export function restrictRefundCreditEligibility(
    query: Knex.QueryBuilder,
    conn: Knex | Knex.Transaction,
    tenant: string,
    target?: CreditTarget | 'profile-currency-groups',
    now = new Date().toISOString()
): void {
    if (target !== 'profile-currency-groups' && (!target?.billing_profile_id || !target.currency_code)) {
        query.whereNull('credit_tracking.refund_origin_leg_id');
        return;
    }

    const db = tenantDb(conn, tenant);
    const activeSource = db.table('algapay_adjustment_legs as leg')
        .select('leg.leg_id')
        .whereRaw('?? = ??', ['leg.leg_id', 'credit_tracking.refund_origin_leg_id'])
        .whereRaw('?? = ??', ['leg.billing_profile_id', 'credit_tracking.billing_profile_id'])
        .whereRaw('?? = ??', ['source.client_id', 'credit_tracking.client_id'])
        .whereRaw('?? = ??', ['source.currency_code', 'credit_tracking.currency_code'])
        .whereNot('source.currency_code', '')
        .where('profile.is_active', true);
    db.tenantWhereColumn(activeSource, 'leg.tenant', 'credit_tracking.tenant');
    db.tenantJoin(activeSource, 'algapay_adjustments as source', 'leg.adjustment_id', 'source.adjustment_id');
    db.tenantJoin(activeSource, 'client_billing_profiles as profile', 'leg.billing_profile_id', 'profile.billing_profile_id', {
        on: (join) => { join.on('profile.client_id', '=', 'source.client_id'); },
    });

    query.where((credits) => {
        credits.whereNull('credit_tracking.refund_origin_leg_id').orWhere((refunds) => {
            refunds.where('credit_tracking.remaining_amount', '>', 0)
                .where('credit_tracking.is_expired', false)
                .where((dates) => {
                    dates.whereNull('credit_tracking.expiration_date')
                        .orWhere('credit_tracking.expiration_date', '>', now);
                })
                .whereExists(activeSource);
            if (target !== 'profile-currency-groups') {
                refunds.where('credit_tracking.billing_profile_id', target.billing_profile_id)
                    .where('credit_tracking.currency_code', target.currency_code);
            }
        });
    });
}

function scopeCreditProfile(query: Knex.QueryBuilder, billingProfileId?: string | null): void {
    if (billingProfileId) {
        query.where((credits) => {
            // The invoice scope keeps client-wide legacy credit available.
            credits.where('credit_tracking.billing_profile_id', billingProfileId)
                .orWhereNull('credit_tracking.billing_profile_id');
        });
    }
}

export function scopeCreditsToInvoice(
    query: Knex.QueryBuilder,
    conn: Knex | Knex.Transaction,
    tenant: string,
    invoice: CreditTarget,
    now = new Date().toISOString()
): void {
    // The pre-existing currency fallback applies to ordinary credit only.
    query.where('credit_tracking.is_expired', false)
        .where('credit_tracking.remaining_amount', '>', 0)
        .where('credit_tracking.currency_code', invoice.currency_code || 'USD')
        .where((credits) => {
            credits.whereNull('credit_tracking.expiration_date')
                .orWhere('credit_tracking.expiration_date', '>', now);
        });
    scopeCreditProfile(query, invoice.billing_profile_id);
    restrictRefundCreditEligibility(query, conn, tenant, invoice, now);
}

export async function findCreditTargetInvoice(
    conn: Knex | Knex.Transaction,
    tenant: string,
    clientId: string | undefined,
    invoiceId: string
): Promise<(CreditTarget & {
    project_id: string | null;
    status: string;
    invoice_type: string | null;
    is_prepayment: boolean | null;
    finalized_at: string | null;
    total_amount: number | string;
    credit_applied: number | string | null;
}) | undefined> {
    if (!clientId) return undefined;
    return tenantDb(conn, tenant).table('invoices')
        .where({ invoice_id: invoiceId, client_id: clientId })
        .first('billing_profile_id', 'currency_code', 'total_amount', 'credit_applied', 'project_id',
            'status', 'invoice_type', 'is_prepayment', 'finalized_at');
}

function activeCreditRows(
    conn: Knex | Knex.Transaction,
    tenant: string
): Knex.QueryBuilder {
    return tenantDb(conn, tenant)
        .table('credit_tracking')
        .where('credit_tracking.tenant', tenant)
        .where('credit_tracking.is_expired', false)
        .where((qb) => {
            qb.whereNull('credit_tracking.expiration_date')
              .orWhere('credit_tracking.expiration_date', '>', new Date().toISOString());
        });
}

/**
 * Available credit for one client, in minor units. The generic pool includes
 * ordinary credit. Refund credit requires both an explicit profile and currency.
 */
export async function getAvailableCredit(
    conn: Knex | Knex.Transaction,
    tenant: string,
    clientId: string,
    currencyCode?: string,
    billingProfileId?: string | null
): Promise<number> {
    let query = activeCreditRows(conn, tenant)
        .where('credit_tracking.client_id', clientId);
    if (currencyCode) {
        query = query.where('credit_tracking.currency_code', currencyCode);
    }
    scopeCreditProfile(query, billingProfileId);
    restrictRefundCreditEligibility(query, conn, tenant, {
        billing_profile_id: billingProfileId, currency_code: currencyCode,
    });
    const row = await query
        .sum({ total: 'credit_tracking.remaining_amount' })
        .first();
    return Number(row?.total ?? 0);
}

/** Tracking balance for an invoice before headroom and policy checks. */
export async function getInvoiceAvailableCredit(
    conn: Knex | Knex.Transaction,
    tenant: string,
    clientId: string,
    invoice: CreditTarget
): Promise<number> {
    const query = tenantDb(conn, tenant).table('credit_tracking').where('credit_tracking.client_id', clientId);
    scopeCreditsToInvoice(query, conn, tenant, invoice);
    const row = await query.sum({ total: 'credit_tracking.remaining_amount' }).first();
    return Number(row?.total ?? 0);
}

export async function getProfileCreditsByCurrency(conn: Knex, tenant: string, clientId: string) {
    const query = activeCreditRows(conn, tenant).where('credit_tracking.client_id', clientId);
    restrictRefundCreditEligibility(query, conn, tenant, 'profile-currency-groups');
    return query
        .select('credit_tracking.currency_code', 'credit_tracking.billing_profile_id')
        .sum({ total: 'credit_tracking.remaining_amount' })
        .groupBy('credit_tracking.currency_code', 'credit_tracking.billing_profile_id');
}

/**
 * Available credit per billing profile for one client (F112, F115).
 *
 * Client-level views sum these; a profile's own invoice may only draw on its
 * own row. Sibling profiles often have different owners, and a credit silently
 * paying another entity's invoice is a real AR defect (decision D7).
 */
export async function getAvailableCreditByProfile(
    conn: Knex | Knex.Transaction,
    tenant: string,
    clientId: string,
    currencyCode?: string
): Promise<Map<string, number>> {
    let query = activeCreditRows(conn, tenant)
        .where('credit_tracking.client_id', clientId);
    if (currencyCode) {
        query = query.where('credit_tracking.currency_code', currencyCode);
    }
    restrictRefundCreditEligibility(query, conn, tenant, currencyCode ? 'profile-currency-groups' : undefined);
    const rows = await query
        .select('credit_tracking.billing_profile_id')
        .sum({ total: 'credit_tracking.remaining_amount' })
        .groupBy('credit_tracking.billing_profile_id');
    return new Map(
        rows
            .filter((row: any) => row.billing_profile_id)
            .map((row: any) => [row.billing_profile_id as string, Number(row.total ?? 0)])
    );
}

/**
 * Credit the client holds that belongs to no profile — issued before this
 * feature existed.
 *
 * Reported apart from the per-profile figures so a client-level rollup adds it
 * once rather than once per profile. Reporting folds it into the default
 * profile's row, which is the profile that represents the client as a whole.
 */
export async function getUnattributedCredit(
    conn: Knex | Knex.Transaction,
    tenant: string,
    clientId: string,
    currencyCode?: string
): Promise<number> {
    let query = activeCreditRows(conn, tenant)
        .where('credit_tracking.client_id', clientId)
        .whereNull('credit_tracking.billing_profile_id')
        .whereNull('credit_tracking.refund_origin_leg_id');
    if (currencyCode) {
        query = query.where('credit_tracking.currency_code', currencyCode);
    }
    const row = await query.sum({ total: 'credit_tracking.remaining_amount' }).first();
    return Number(row?.total ?? 0);
}

/**
 * Per-client credit holdings, for joining into client lists, stats, and
 * reports. Yields (tenant, client_id, available_credit) rows; callers must join
 * on (tenant, client_id) so the join stays co-located on one Citus shard.
 */
export function availableCreditByClientQuery(
    conn: Knex | Knex.Transaction,
    tenant: string
): Knex.QueryBuilder {
    return activeCreditRows(conn, tenant)
        .select('credit_tracking.tenant', 'credit_tracking.client_id')
        .sum({ available_credit: 'credit_tracking.remaining_amount' })
        .groupBy('credit_tracking.tenant', 'credit_tracking.client_id');
}

/**
 * Raw SQL scalar subquery yielding a client's credit holdings, for embedding
 * in query builders that select from `clients` (aliased or not). `clientsRef`
 * is the SQL reference to the clients table/alias in the outer query.
 */
export function availableCreditSubquerySql(clientsRef = 'clients'): string {
    return `COALESCE((
        SELECT SUM(ct.remaining_amount)
        FROM credit_tracking ct
        WHERE ct.tenant = ${clientsRef}.tenant
          AND ct.client_id = ${clientsRef}.client_id
          AND ct.is_expired = false
          AND (ct.expiration_date IS NULL OR ct.expiration_date > NOW())
    ), 0)`;
}
