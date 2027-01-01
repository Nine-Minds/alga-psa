'use server'

import { tenantDb, withTransaction } from '@alga-psa/db';
import { auditLog } from '@alga-psa/db';
import { createTenantKnex } from '@alga-psa/db';
import { IInvoice, ITransaction, ICreditTracking } from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';
import { generateInvoiceNumber } from './invoiceGeneration';
import { Knex } from 'knex';
import { resolveCreditDrawdownPolicy } from '@shared/billingClients/billingSettings';
import type { CreditDrawdownPolicy } from '@shared/billingClients/billingSettings';
import { findCreditTargetInvoice, getAvailableCredit, restrictRefundCreditEligibility, scopeCreditsToInvoice } from '../lib/creditBalance';
import { resolveCreditExpirationDate } from '../lib/creditExpirationDate';
import { resolvePaymentBillingProfileId } from '@alga-psa/shared/billingClients/billingProfilePayments';
import { invoiceTermSnapshot } from '@alga-psa/shared/billingClients/invoiceTermSnapshot';
import { resolveInvoiceDates } from '../lib/billing/invoiceDueDate';
import {
    applyCreditToInvoiceInternal,
    computeEligibleCreditAmount,
    DIRECT_COLLECTION_IN_PROGRESS,
    positiveCreditRequestError,
    refundCreditPrecisionError,
    restrictProjectDepositEligibility,
    loadCreditLineageInvoice,
    reconcileInvoicePaymentLinksAfterCredit,
    tenantScopedTable,
    type CreditInvoicePeriodSummary,
    type CreditLineageInvoiceContext,
    type CreditTrackingRow,
    type DbRow,
} from '../services/creditApplicationService';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getAnalyticsAsync } from '../lib/authHelpers';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
    buildCreditNoteCreatedPayload,
} from '@alga-psa/workflow-streams';
import { LinkedRefundNoteError } from '../lib/algapayLinkedRecords';
import { canApplyRefundCredit, hasAppliedRefundCredit } from '../lib/refundCreditApplication';
import {
    isAlgaPayDelegationBlockedError,
} from '../services/algapay/delegationMutationGuard';
import {
    actionError,
    getErrorMessage,
    permissionError,
    type ActionMessageError,
    type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export type CreditActionError = ActionMessageError | ActionPermissionError;

function creditActionErrorFrom(error: unknown): CreditActionError | null {
    if (isAlgaPayDelegationBlockedError(error)) {
        return actionError(error.message);
    }
    if (error instanceof LinkedRefundNoteError) {
        return actionError(error.message, error.messageKey);
    }
    if (error instanceof Error) {
        if (error.message.startsWith('Permission denied')) {
            return permissionError(error.message);
        }
        if (error.message === 'Client ID is required') {
            return actionError('Client ID is required.', 'msp/billing:errors.client.idRequired');
        }
        if (error.message === 'Client not found') {
            return actionError('Client not found. It may have been updated or deleted. Please refresh and try again.', 'msp/billing:errors.client.notFoundRefresh');
        }
        if (/^Invoice .+ not found$/.test(error.message)) {
            return actionError('Invoice not found. It may have been updated or deleted. Please refresh and try again.', 'msp/invoicing:errors.invoice.notFoundRefresh');
        }
        if (/^Credit with ID .+ not found$/.test(error.message)) {
            return actionError('Credit not found. It may have been updated or deleted. Please refresh and try again.', 'msp/credits:errors.credit.notFoundRefresh');
        }
        if (/^Original transaction for credit .+ not found$/.test(error.message)) {
            return actionError('The original credit transaction could not be found. Please refresh and try again.', 'msp/credits:errors.credit.originalTransactionMissing');
        }
        if (/^Source credit with ID .+ not found$/.test(error.message)) {
            return actionError('Source credit not found. It may have been updated or deleted. Please refresh and try again.', 'msp/credits:errors.credit.sourceNotFound');
        }
        if (/^Target client with ID .+ not found$/.test(error.message)) {
            return actionError('Target client not found. It may have been updated or deleted. Please refresh and try again.', 'msp/credits:errors.credit.targetClientNotFound');
        }
        if (/^Insufficient remaining amount .+ for transfer of .+$/.test(error.message)) {
            return actionError('Insufficient remaining amount for transfer.', 'msp/credits:errors.credit.insufficientTransferAmount');
        }
        if (error.message.startsWith('No ') && error.message.includes(' credits available. Credits exist in other currencies')) {
            return actionError(error.message);
        }

        const expectedMessages = new Set([
            DIRECT_COLLECTION_IN_PROGRESS,
            'Insufficient credit balance',
            'Credit balance validation failed',
            'Cannot update expiration date for an expired credit',
            'Credit is already expired',
            'Cannot expire a credit with no remaining amount',
            'Transfer amount must be greater than zero',
            'Cannot transfer from an expired credit',
            positiveCreditRequestError,
            refundCreditPrecisionError,
            'Refund credits do not expire',
            'Refund credits cannot be transferred',
        ]);
        if (expectedMessages.has(error.message)) {
            return actionError(error.message);
        }
    }

    const dbError = error as { code?: string; column?: string };
    if (dbError?.code === '22P02') {
        return actionError('One of the selected credit values is invalid. Please refresh and try again.', 'msp/credits:errors.credit.invalidValue');
    }
    if (dbError?.code === '23502') {
        return dbError.column
          ? actionError(
              `Missing required credit field: ${dbError.column}.`,
              'msp/credits:errors.credit.missingFieldNamed',
              { field: dbError.column },
            )
          : actionError('Missing required credit field.', 'msp/credits:errors.credit.missingField');
    }
    if (dbError?.code === '23503') {
        return actionError('The selected credit, client, invoice, or transaction no longer exists. Please refresh and try again.', 'msp/credits:errors.credit.referenceMissing');
    }
    if (dbError?.code === '23505') {
        return actionError('A conflicting credit transaction already exists. Please refresh and try again.', 'msp/credits:errors.credit.duplicate');
    }
    if (dbError?.code === '23514') {
        return actionError('One of the credit values is not allowed. Please review the form and try again.', 'msp/credits:errors.credit.notAllowed');
    }

    return null;
}

async function withCreditActionErrors<T>(work: () => Promise<T>): Promise<T | CreditActionError> {
    try {
        return await work();
    } catch (error) {
        const expected = creditActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
}

function isCreditActionError(value: unknown): value is CreditActionError {
    return (
        typeof value === 'object' &&
        value !== null &&
        (
            typeof (value as { actionError?: unknown }).actionError === 'string' ||
            typeof (value as { permissionError?: unknown }).permissionError === 'string'
        )
    );
}

async function attachInvoiceContextToTransaction(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    transaction: ITransaction,
    invoiceCache: Map<string, Promise<CreditLineageInvoiceContext>>
): Promise<ITransaction> {
    const cacheKey = JSON.stringify({
        invoiceId: transaction.invoice_id ?? null,
        sourceInvoiceId:
            typeof transaction.metadata?.source_invoice_id === 'string'
                ? transaction.metadata.source_invoice_id
                : null,
        sourceCreditId:
            typeof transaction.metadata?.source_credit_id === 'string'
                ? transaction.metadata.source_credit_id
                : null,
    });

    let invoiceLoad = invoiceCache.get(cacheKey);
    if (!invoiceLoad) {
        invoiceLoad = loadCreditLineageInvoice(
            knexOrTrx,
            tenant,
            transaction.invoice_id,
            transaction.metadata,
        );
        invoiceCache.set(cacheKey, invoiceLoad);
    }

    const { invoice, summary, sourceCreditId, sourceInvoiceId, lineageOrigin } = await invoiceLoad;

    return {
        ...transaction,
        invoice_id: transaction.invoice_id ?? sourceInvoiceId ?? undefined,
        invoice_number: invoice?.invoice_number,
        invoice_status: invoice?.status,
        invoice_service_period_start: summary.service_period_start,
        invoice_service_period_end: summary.service_period_end,
        invoice_date_basis: summary.invoice_date_basis,
        invoice_context_status: summary.invoice_context_status,
        metadata: transaction.metadata,
        source_credit_id: sourceCreditId ?? undefined,
        source_invoice_id: sourceInvoiceId ?? undefined,
        lineage_origin: lineageOrigin,
    };
}



/**
 * Guard used before writing a credit-consuming transaction: the client's
 * derived available credit (non-expired credit_tracking remainders) plus the
 * change must not go negative.
 */
export async function validateTransactionBalance(
    clientId: string,
    amount: number,
    trx: Knex.Transaction,
    tenant: string,
    skipCreditBalanceCheck: boolean = false
): Promise<void> {
    if (!skipCreditBalanceCheck) {
        const availableBalance = await getAvailableCredit(trx, tenant, clientId);
        if (availableBalance + amount < 0) {
            throw new Error('Insufficient credit balance');
        }
    }
}

export { resolveCreditDrawdownPolicy, resolveCreditExpirationDate };

/**
 * Server-action wrapper over resolveCreditDrawdownPolicy so client components
 * can surface the resolved draw-down policy (the "Use Default" inherited
 * display and the order note on the manual credit-application dialog).
 */
export const getResolvedCreditDrawdownPolicy = withAuth(async (
    user,
    { tenant },
    clientId: string
): Promise<CreditDrawdownPolicy | CreditActionError> => {
    return withCreditActionErrors(async () => {
        if (!await hasPermission(user, 'credit', 'read')) {
            throw new Error('Permission denied: Cannot read client credits');
        }

        const { knex } = await createTenantKnex();
        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            return resolveCreditDrawdownPolicy(trx, tenant, clientId);
        });
    });
});

/**
 * Grant credit to a client directly — no invoice is created. Writes the
 * credit_issuance transaction and credit_tracking entry atomically, so the
 * derived balance makes the credit spendable immediately.
 */
export const grantCredit = withAuth(async (
    user,
    { tenant },
    clientId: string,
    amount: number,
    manualExpirationDate?: string,
    description?: string,
    /**
     * Which of the client's billing entities holds this credit (F108).
     * Omitted for an unsegmented client, where it resolves to the only profile
     * there is. Once a client is segmented, issuing to the wrong profile means
     * the credit cannot pay the invoice it was meant for — so this is asked
     * explicitly rather than guessed from the invoice that prompted it.
     */
    billingProfileId?: string
): Promise<ICreditTracking | CreditActionError> => {
    return withCreditActionErrors(async () => {
    if (!await hasPermission(user, 'credit', 'create')) {
        throw new Error('Permission denied: Cannot issue credits');
    }

    if (!clientId) {
        throw new Error('Client ID is required');
    }
    if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error('Credit amount must be greater than zero');
    }

    const { knex } = await createTenantKnex();

    const createdCredit = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const client = await tenantScopedTable(trx, tenant, 'clients')
            .where({ client_id: clientId, tenant })
            .first();
        if (!client) {
            throw new Error('Client not found');
        }

        const clientCurrency = client.default_currency_code || 'USD';
        const creditBillingProfileId = await resolvePaymentBillingProfileId(
            trx,
            tenant,
            clientId,
            billingProfileId ?? null
        );
        const expirationDate = await resolveCreditExpirationDate(trx, tenant, clientId, manualExpirationDate);

        const currentBalance = await tenantScopedTable(trx, tenant, 'transactions')
            .where({ client_id: clientId, tenant })
            .orderBy('created_at', 'desc')
            .first()
            .then(lastTx => lastTx?.balance_after || 0);

        const now = new Date().toISOString();
        const transactionId = uuidv4();
        await tenantScopedTable(trx, tenant, 'transactions').insert({
            transaction_id: transactionId,
            client_id: clientId,
            billing_profile_id: creditBillingProfileId,
            amount,
            type: 'credit_issuance',
            status: 'completed',
            description: description?.trim() || 'Credit granted',
            created_at: now,
            balance_after: currentBalance + amount,
            tenant,
            expiration_date: expirationDate,
            currency_code: clientCurrency
        });

        const creditId = uuidv4();
        const [creditTracking] = await tenantScopedTable(trx, tenant, 'credit_tracking')
            .insert({
                credit_id: creditId,
                tenant,
                client_id: clientId,
                billing_profile_id: creditBillingProfileId,
                transaction_id: transactionId,
                amount,
                remaining_amount: amount,
                created_at: now,
                expiration_date: expirationDate,
                is_expired: false,
                updated_at: now,
                currency_code: clientCurrency
            })
            .returning('*');

        return {
            creditTracking: {
                ...creditTracking,
                expiration_date: creditTracking.expiration_date ?? undefined,
            },
            currency: clientCurrency,
            createdAt: now,
        };
    });

    await publishWorkflowEvent({
        eventType: 'CREDIT_NOTE_CREATED',
        payload: buildCreditNoteCreatedPayload({
            creditNoteId: createdCredit.creditTracking.credit_id,
            clientId,
            createdByUserId: user.user_id,
            createdAt: createdCredit.createdAt,
            amount,
            currency: createdCredit.currency,
            status: 'issued',
            sourceDocumentKind: 'direct_grant',
            sourceInvoiceId: null,
            sourceInvoiceNumber: null,
            sourceInvoiceStatus: null,
            sourceInvoiceDateBasis: 'financial_document_date',
            sourceServicePeriodStart: null,
            sourceServicePeriodEnd: null,
        }),
        ctx: {
            tenantId: tenant,
            occurredAt: createdCredit.createdAt,
            actor: { actorType: 'USER', actorUserId: user.user_id },
        },
        idempotencyKey: `credit_note_created:${createdCredit.creditTracking.credit_id}`,
    });

    return createdCredit.creditTracking;
    });
});

export const createPrepaymentInvoice = withAuth(async (
    user,
    { tenant },
    clientId: string,
    amount: number,
    manualExpirationDate?: string,
    /**
     * Which entity is prepaying (F096). Omitted for an unsegmented client,
     * where it resolves to the only profile there is. The credit this invoice
     * issues inherits the same profile, so it can pay that entity's invoices.
     */
    billingProfileId?: string,
    description?: string,
): Promise<IInvoice | CreditActionError> => {
    return withCreditActionErrors(async () => {
    // Check permission for credit creation
    if (!await hasPermission(user, 'credit', 'create')) {
        throw new Error('Permission denied: Cannot create prepayment invoices or issue credits');
    }

    const { knex } = await createTenantKnex();

    if (!clientId) {
        throw new Error('Client ID is required');
    }

    // Verify client exists
    const client = await withTransaction(knex, async (trx: Knex.Transaction) => {
        return await tenantScopedTable(trx, tenant, 'clients')
            .where({
                client_id: clientId,
                tenant
            })
            .first();
    });

    if (!client) {
        throw new Error('Client not found');
    }

    const createdInvoice = await withTransaction(knex, async (trx: Knex.Transaction) => {
        // Only a manually chosen expiration is stamped on the invoice; when
        // null, finalization resolves the client/default settings at issue time.
        const expirationDate = manualExpirationDate
            ? new Date(manualExpirationDate).toISOString()
            : undefined;

        return createPrepaymentInvoiceInternal(
            trx,
            tenant,
            clientId,
            client,
            amount,
            await generateInvoiceNumber(),
            expirationDate,
            billingProfileId,
            description,
        );
    });

    return createdInvoice;
    });
});

/** Shared draft prepayment core used by the authenticated action and system replenishment. */
export async function createPrepaymentInvoiceInternal(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string,
    client: DbRow,
    amount: number,
    invoiceNumber: string,
    manualExpirationDate?: string,
    billingProfileId?: string,
    description?: string,
): Promise<IInvoice> {
    if (!Number.isInteger(amount) || amount <= 0) {
        throw new Error('Prepayment amount must be a positive integer in minor units');
    }
    const prepaymentProfileId = await resolvePaymentBillingProfileId(
        trx,
        tenant,
        clientId,
        billingProfileId ?? null,
    );
    const { invoiceDate, billingTerms } = await resolveInvoiceDates(trx, tenant, {
        clientId,
        billingProfileId: prepaymentProfileId,
    });
    const [createdInvoice] = await tenantScopedTable(trx, tenant, 'invoices')
        .insert({
            client_id: clientId,
            billing_profile_id: prepaymentProfileId,
            payment_method: billingTerms!.paymentMethod,
            tenant,
            invoice_date: invoiceDate,
            ...invoiceTermSnapshot(billingTerms!, invoiceDate),
            subtotal: amount,
            tax: 0,
            total_amount: amount,
            status: 'draft',
            invoice_number: invoiceNumber,
            billing_period_start: invoiceDate,
            billing_period_end: invoiceDate,
            credit_applied: 0,
            currency_code: client.default_currency_code || 'USD',
            is_prepayment: true,
            credit_expiration_date: manualExpirationDate,
            prepayment_description: description,
        })
        .returning('*');
    return createdInvoice as IInvoice;
}


export const applyCreditToInvoice = withAuth(async (
    user,
    { tenant },
    clientId: string,
    invoiceId: string,
    requestedAmount: number
): Promise<void | CreditActionError> => {
    return withCreditActionErrors(async () => {
    // Check permission for credit updates (applying credits modifies credit balances)
    if (!await hasPermission(user, 'credit', 'update')) {
        throw new Error('Permission denied: Cannot apply credits to invoices');
    }

    const { knex } = await createTenantKnex();
    const invoice = await tenantDb(knex, tenant).table('invoices')
        .where({ invoice_id: invoiceId })
        .select('client_id')
        .first();
    if (!invoice) {
        throw new Error(`Invoice ${invoiceId} not found`);
    }

    const invoiceClientId = String(invoice.client_id);
    if (invoiceClientId.toLowerCase() !== String(clientId).toLowerCase()) {
        throw new Error('Credit client does not own the invoice');
    }

    const { appliedAmount } = await applyCreditToInvoiceInternal(tenant, user, invoiceClientId, invoiceId, requestedAmount);

    // Reconcile any still-active Checkout links now that the balance changed:
    // a customer must not be able to pay the pre-credit amount through an old
    // email link. The credit engine deliberately does not derive invoice
    // status, so the invoice still carries its pre-credit status here; the
    // reduced balanceDue makes the terminal-status registry retire every
    // active link whose stored amount no longer matches (a full application
    // leaves balanceDue 0 and retires every link).
    if (appliedAmount > 0) {
        await reconcileInvoicePaymentLinksAfterCredit(tenant, invoiceId);
    }
    });
});

export const getCreditHistory = withAuth(async (
    user,
    { tenant },
    clientId: string,
    startDate?: string,
    endDate?: string
): Promise<ITransaction[] | CreditActionError> => {
    return withCreditActionErrors(async () => {
    // Check permission for credit reading
    if (!await hasPermission(user, 'credit', 'read')) {
        throw new Error('Permission denied: Cannot read credit history');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        const query = tenantScopedTable(trx, tenant, 'transactions')
            .where({
                client_id: clientId,
                tenant
            })
            .whereIn('type', ['credit', 'prepayment', 'credit_application', 'credit_refund', 'credit_issuance'])
            .orderBy('created_at', 'desc');

        if (startDate) {
            query.where('created_at', '>=', startDate);
        }
        if (endDate) {
            query.where('created_at', '<=', endDate);
        }

        return await query as unknown as ITransaction[];
    });
    });
});

/**
 * List all credits for a client with detailed information
 * @param clientId The ID of the client
 * @param includeExpired Whether to include expired credits (default: false)
 * @param page Page number for pagination (default: 1)
 * @param pageSize Number of items per page (default: 20)
 * @param spendableOnly Request application amounts when protected credit is in scope
 * @returns Paginated list of credits with detailed information
 */
export const listClientCredits = withAuth(async (
    user,
    { tenant },
    clientId: string | undefined,
    includeExpired: boolean = false,
    page: number = 1,
    pageSize: number = 20,
    status?: 'active' | 'expiring_soon' | 'depleted' | 'expired',
    targetInvoiceId?: string,
    spendableOnly: boolean = false,
): Promise<{
    credits: ICreditTracking[],
    total: number,
    page: number,
    pageSize: number,
    totalPages: number,
    spendableTotal?: number,
    remainingInvoiceAmount?: number
} | CreditActionError> => {
    return withCreditActionErrors(async () => {
    // Check permission for credit reading
    if (!await hasPermission(user, 'credit', 'read')) {
        throw new Error('Permission denied: Cannot read client credits');
    }

    const { knex } = await createTenantKnex();

    // Calculate offset for pagination
    const offset = (page - 1) * pageSize;

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        if (spendableOnly && targetInvoiceId && clientId) {
            // Keep metadata eligibility, totals, and page rows on one PostgreSQL snapshot.
            await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        }

        // Build base query; an absent clientId lists credits across all clients.
        let baseQuery = tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({
                'credit_tracking.tenant': tenant
            });

        if (clientId) {
            baseQuery.where('credit_tracking.client_id', clientId);
        }

        let protectedListing = false;
        let remainingInvoiceAmount: number | undefined;
        if (targetInvoiceId) {
            const invoice = await findCreditTargetInvoice(trx, tenant, clientId, targetInvoiceId);
            if (!invoice) throw new Error(`Invoice ${targetInvoiceId} not found`);
            if (spendableOnly && clientId && canApplyRefundCredit(invoice)) {
                const eligible = baseQuery.clone();
                scopeCreditsToInvoice(eligible, trx, tenant, invoice);
                const protectedCredits = eligible.clone().whereNotNull('refund_origin_leg_id');
                const refundCredit = await protectedCredits.first('credit_id');
                protectedListing = Boolean(refundCredit) ||
                    (Number(invoice.credit_applied) > 0 && await hasAppliedRefundCredit(trx, tenant, targetInvoiceId));
                if (protectedListing) {
                    if (invoice.project_id) {
                        await restrictProjectDepositEligibility(eligible, trx, tenant, invoice.project_id);
                    }
                    baseQuery = eligible;
                }
            }

            if (protectedListing && clientId) {
                const policy = await resolveCreditDrawdownPolicy(trx, tenant, clientId);
                const eligibleAmount = await computeEligibleCreditAmount(trx, tenant, targetInvoiceId, policy);
                const payments = await tenantScopedTable(trx, tenant, 'invoice_payments')
                    .where({ invoice_id: targetInvoiceId })
                    .sum('amount as total')
                    .first();
                const alreadyApplied = Number(invoice.credit_applied ?? 0);
                remainingInvoiceAmount = Math.max(0, Math.min(
                    eligibleAmount - alreadyApplied,
                    Number(invoice.total_amount) - alreadyApplied - Number(payments?.total ?? 0)
                ));
            } else {
                restrictRefundCreditEligibility(baseQuery, trx, tenant, invoice);
                if (spendableOnly && !canApplyRefundCredit(invoice)) baseQuery.whereNull('refund_origin_leg_id');
            }
        } else if (!includeExpired) {
            restrictRefundCreditEligibility(baseQuery, trx, tenant);
        }

        // Filter by expiration status if needed
        if (!includeExpired) {
            baseQuery.where('credit_tracking.is_expired', false);
        }

        // Fine-grained status filter, mirroring the row-level status badges:
        // expired > depleted (no remaining balance) > expiring soon (<= 7 days) > active.
        if (status) {
            const expiringSoonThreshold = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
            switch (status) {
                case 'expired':
                    baseQuery.where('credit_tracking.is_expired', true);
                    break;
                case 'depleted':
                    baseQuery.where('credit_tracking.is_expired', false);
                    baseQuery.where('credit_tracking.remaining_amount', '<=', 0);
                    break;
                case 'expiring_soon':
                    baseQuery.where('credit_tracking.is_expired', false);
                    baseQuery.where('credit_tracking.remaining_amount', '>', 0);
                    baseQuery.whereNotNull('credit_tracking.expiration_date');
                    baseQuery.where('credit_tracking.expiration_date', '<=', expiringSoonThreshold);
                    break;
                case 'active':
                    baseQuery.where('credit_tracking.is_expired', false);
                    baseQuery.where('credit_tracking.remaining_amount', '>', 0);
                    baseQuery.where((qb) => {
                        qb.whereNull('credit_tracking.expiration_date');
                        qb.orWhere('credit_tracking.expiration_date', '>', expiringSoonThreshold);
                    });
                    break;
            }
        }

        // Keep depleted and fractional-only rows out of application pagination.
        if (protectedListing) {
            baseQuery.where('credit_tracking.remaining_amount', '>=', 1);
        }

        // Count and sum the same eligible rows before applying pagination.
        const totalsQuery = baseQuery.clone().count('credit_id as count');
        if (protectedListing) {
            totalsQuery.select(trx.raw('COALESCE(SUM(FLOOR(??)), 0) AS ??', [
                'credit_tracking.remaining_amount', 'spendable_total',
            ]));
        }
        const [totals] = await totalsQuery;
        const total = Number(totals.count);
        const totalPages = Math.ceil(total / pageSize);

        // Get paginated credits with transaction details
        const creditsQuery = baseQuery.select('credit_tracking.*');
        tenantDb(trx, tenant).tenantJoin(
            creditsQuery,
            'transactions',
            'credit_tracking.transaction_id',
            'transactions.transaction_id',
            { type: 'left' }
        );
        tenantDb(trx, tenant).tenantJoin(
            creditsQuery,
            'clients',
            'credit_tracking.client_id',
            'clients.client_id',
            { type: 'left' }
        );
        const credits = await creditsQuery
            .select(
                'transactions.description as transaction_description',
                'transactions.type as transaction_type',
                'transactions.invoice_id',
                'transactions.created_at as transaction_date',
                'transactions.metadata as transaction_metadata',
                'clients.client_name as client_name'
            )
            .orderBy([
                { column: 'is_expired', order: 'asc' },
                { column: 'expiration_date', order: 'asc', nulls: 'last' },
                { column: 'created_at', order: 'desc' },
                ...(protectedListing ? [{ column: 'credit_tracking.credit_id', order: 'asc' as const }] : []),
            ])
            .limit(pageSize)
            .offset(offset) as unknown as CreditTrackingRow[];

        // Add direct or inherited source-invoice details if available.
        const invoiceCache = new Map<string, Promise<CreditLineageInvoiceContext>>();
        const creditsWithInvoices = await Promise.all(
            credits.map(async (credit) => {
                const lineage = await loadCreditLineageInvoice(
                    trx,
                    tenant,
                    credit.invoice_id,
                    credit.transaction_metadata ?? undefined,
                );

                return {
                    ...credit,
                    source_credit_id: lineage.sourceCreditId ?? undefined,
                    source_invoice_id: lineage.sourceInvoiceId ?? undefined,
                    lineage_origin: lineage.lineageOrigin,
                    invoice_number: lineage.invoice?.invoice_number,
                    invoice_status: lineage.invoice?.status,
                    invoice_service_period_start: lineage.summary.service_period_start,
                    invoice_service_period_end: lineage.summary.service_period_end,
                    invoice_date_basis: lineage.summary.invoice_date_basis,
                    invoice_context_status: lineage.summary.invoice_context_status,
                };
            })
        );

        return {
            credits: creditsWithInvoices as unknown as ICreditTracking[],
            total,
            page,
            pageSize,
            totalPages,
            ...(protectedListing ? { spendableTotal: Number(totals.spendable_total) } : {}),
            ...(remainingInvoiceAmount === undefined ? {} : { remainingInvoiceAmount })
        };
    });
    });
});

/**
 * Get detailed information about a specific credit
 * @param creditId The ID of the credit to retrieve
 * @returns Detailed credit information including transaction history
 */
export const getCreditDetails = withAuth(async (
    user,
    { tenant },
    creditId: string
): Promise<{
    credit: ICreditTracking,
    transactions: ITransaction[],
    invoice?: any,
    invoice_date_basis?: CreditInvoicePeriodSummary['invoice_date_basis'],
    invoice_context_status?: CreditInvoicePeriodSummary['invoice_context_status'],
    invoice_service_period_start?: string | null,
    invoice_service_period_end?: string | null,
} | CreditActionError> => {
    return withCreditActionErrors(async () => {
    // Check permission for credit reading
    if (!await hasPermission(user, 'credit', 'read')) {
        throw new Error('Permission denied: Cannot read credit details');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        // Get credit details
        const credit = await tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({
                credit_id: creditId,
                tenant
            })
            .first();

        if (!credit) {
            throw new Error(`Credit with ID ${creditId} not found`);
        }

        // Get original transaction
        const originalTransaction = await tenantScopedTable(trx, tenant, 'transactions')
            .where({
                transaction_id: credit.transaction_id,
                tenant
            })
            .first();

        // Get all related transactions (applications, adjustments, expirations)
        const relatedTransactions = await tenantScopedTable(trx, tenant, 'transactions')
            .where({
                related_transaction_id: credit.transaction_id,
                tenant
            })
            .orderBy('created_at', 'desc');

        const invoiceCache = new Map<string, Promise<CreditLineageInvoiceContext>>();

        // The credit keeps its own source-invoice timing context at the top level.
        // Related credit-application transactions separately carry the target
        // invoice's recurring period summary when that invoice is detail-backed.
        const transactions = await Promise.all(
            [originalTransaction, ...relatedTransactions]
                .filter((transaction): transaction is ITransaction => Boolean(transaction))
                .map((transaction) => attachInvoiceContextToTransaction(trx, tenant, transaction, invoiceCache))
        );

        // Get invoice details if available
        let invoice: IInvoice | null = null;
        let invoiceSummary: CreditInvoicePeriodSummary | null = null;
        let sourceCreditId: string | null = null;
        let sourceInvoiceId: string | null = null;
        let lineageOrigin: 'source_invoice' | 'transferred_credit' | null = null;
        if (originalTransaction) {
            const lineage = await loadCreditLineageInvoice(
                trx,
                tenant,
                originalTransaction.invoice_id,
                originalTransaction.metadata ?? undefined,
            );
            invoice = lineage.invoice;
            invoiceSummary = lineage.summary;
            sourceCreditId = lineage.sourceCreditId;
            sourceInvoiceId = lineage.sourceInvoiceId;
            lineageOrigin = lineage.lineageOrigin;
        }

        return {
            credit: {
                ...credit,
                invoice_date_basis: invoiceSummary?.invoice_date_basis,
                invoice_service_period_start: invoiceSummary?.service_period_start ?? null,
                invoice_service_period_end: invoiceSummary?.service_period_end ?? null,
                invoice_context_status: invoiceSummary?.invoice_context_status,
                source_credit_id: sourceCreditId ?? undefined,
                source_invoice_id: sourceInvoiceId ?? undefined,
                lineage_origin: lineageOrigin ?? undefined,
            } as unknown as ICreditTracking,
            transactions,
            invoice,
            invoice_date_basis: invoiceSummary?.invoice_date_basis,
            invoice_context_status: invoiceSummary?.invoice_context_status,
            invoice_service_period_start: invoiceSummary?.service_period_start ?? null,
            invoice_service_period_end: invoiceSummary?.service_period_end ?? null,
        };
    });
    });
});

/**
 * Update a credit's expiration date
 * @param creditId The ID of the credit to update
 * @param newExpirationDate The new expiration date (ISO8601 string)
 * @param userId The ID of the user making the change (for audit)
 * @returns The updated credit
 */
export const updateCreditExpiration = withAuth(async (
    user,
    { tenant },
    creditId: string,
    newExpirationDate: string | null,
    userId: string
): Promise<ICreditTracking | CreditActionError> => {
    return withCreditActionErrors(async () => {
    // Check permission for credit updates
    if (!await hasPermission(user, 'credit', 'update')) {
        throw new Error('Permission denied: Cannot update credit expiration dates');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        // Get credit details
        const credit = await tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({
                credit_id: creditId,
                tenant
            })
            .forUpdate()
            .first();

        if (!credit) {
            throw new Error(`Credit with ID ${creditId} not found`);
        }

        if (credit.refund_origin_leg_id) {
            throw new Error('Refund credits do not expire');
        }

        // Don't allow updating expired credits
        if (credit.is_expired) {
            throw new Error('Cannot update expiration date for an expired credit');
        }

        // Get original transaction
        const originalTransaction = await tenantScopedTable(trx, tenant, 'transactions')
            .where({
                transaction_id: credit.transaction_id,
                tenant
            })
            .first();

        if (!originalTransaction) {
            throw new Error(`Original transaction for credit ${creditId} not found`);
        }

        const now = new Date().toISOString();

        // Update the credit tracking entry
        const [updatedCredit] = await tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({
                credit_id: creditId,
                tenant
            })
            .update({
                expiration_date: newExpirationDate,
                updated_at: now
            })
            .returning('*');

        // Update the original transaction's expiration date
        await tenantScopedTable(trx, tenant, 'transactions')
            .where({
                transaction_id: credit.transaction_id,
                tenant
            })
            .update({
                expiration_date: newExpirationDate
            });

        // Create an audit log entry
        await auditLog(
            trx,
            {
                tenant: tenant,
                userId,
                operation: 'credit_expiration_update',
                tableName: 'credit_tracking',
                recordId: creditId,
                changedData: {
                    previous_expiration_date: credit.expiration_date,
                    new_expiration_date: newExpirationDate
                },
                details: {
                    action: 'Credit expiration date updated',
                    credit_id: creditId,
                    client_id: credit.client_id
                }
            }
        );

        return updatedCredit as unknown as ICreditTracking;
    });
    });
});

/**
 * Manually expire a credit
 * @param creditId The ID of the credit to expire
 * @param userId The ID of the user making the change (for audit)
 * @param reason Optional reason for manual expiration
 * @returns The expired credit
 */
export const manuallyExpireCredit = withAuth(async (
    user,
    { tenant },
    creditId: string,
    userId: string,
    reason?: string
): Promise<ICreditTracking | CreditActionError> => {
    return withCreditActionErrors(async () => {
    // Check permission for credit updates
    if (!await hasPermission(user, 'credit', 'update')) {
        throw new Error('Permission denied: Cannot manually expire credits');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        // Get credit details
        const credit = await tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({
                credit_id: creditId,
                tenant
            })
            .forUpdate()
            .first();

        if (!credit) {
            throw new Error(`Credit with ID ${creditId} not found`);
        }

        if (credit.refund_origin_leg_id) {
            throw new Error('Refund credits do not expire');
        }

        // Don't allow expiring already expired credits
        if (credit.is_expired) {
            throw new Error('Credit is already expired');
        }

        // Don't allow expiring credits with zero remaining amount
        if (Number(credit.remaining_amount) <= 0) {
            throw new Error('Cannot expire a credit with no remaining amount');
        }

        const now = new Date().toISOString();
        const expirationTxId = uuidv4();

        // Create credit_expiration transaction
        await tenantScopedTable(trx, tenant, 'transactions').insert({
            transaction_id: expirationTxId,
            client_id: credit.client_id,
            amount: -Number(credit.remaining_amount), // Negative amount to reduce the balance
            type: 'credit_expiration',
            status: 'completed',
            description: reason || `Credit manually expired by user ${userId}`,
            created_at: now,
            tenant,
            related_transaction_id: credit.transaction_id
        });

        // Update the credit tracking entry (the derived balance drops with it)
        const [updatedCredit] = await tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({
                credit_id: creditId,
                tenant
            })
            .update({
                is_expired: true,
                remaining_amount: 0,
                updated_at: now
            })
            .returning('*');

        // Create an audit log entry
        await auditLog(
            trx,
            {
                tenant: tenant,
                userId,
                operation: 'credit_manual_expiration',
                tableName: 'credit_tracking',
                recordId: creditId,
                changedData: {
                    previous_remaining_amount: credit.remaining_amount,
                    new_remaining_amount: 0,
                    is_expired: true
                },
                details: {
                    action: 'Credit manually expired',
                    credit_id: creditId,
                    client_id: credit.client_id,
                    reason: reason || 'Manual expiration by administrator'
                }
            }
        );

        return updatedCredit as unknown as ICreditTracking;
    });
    });
});

/**
 * Transfer credit from one client to another
 * @param sourceCreditId The ID of the credit to transfer from
 * @param targetClientId The ID of the client to transfer to
 * @param amount The amount to transfer (must be <= remaining amount of source credit)
 * @param userId The ID of the user making the change (for audit)
 * @param reason Optional reason for the transfer
 * @returns The new credit created for the target client
 */
export const transferCredit = withAuth(async (
    user,
    { tenant },
    sourceCreditId: string,
    targetClientId: string,
    amount: number,
    userId: string,
    reason?: string
): Promise<ICreditTracking | CreditActionError> => {
    return withCreditActionErrors(async () => {
    // Check permission for credit transfers
    if (!await hasPermission(user, 'credit', 'transfer')) {
        throw new Error('Permission denied: Cannot transfer credits between clients');
    }

    const { knex } = await createTenantKnex();

    if (amount <= 0) {
        throw new Error('Transfer amount must be greater than zero');
    }

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        // Get source credit details
        const sourceCredit = await tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({
                credit_id: sourceCreditId,
                tenant
            })
            .forUpdate()
            .first();

        if (!sourceCredit) {
            throw new Error(`Source credit with ID ${sourceCreditId} not found`);
        }

        if (sourceCredit.refund_origin_leg_id) {
            throw new Error('Refund credits cannot be transferred');
        }

        // Verify the source credit is valid for transfer
        if (sourceCredit.is_expired) {
            throw new Error('Cannot transfer from an expired credit');
        }

        if (Number(sourceCredit.remaining_amount) < amount) {
            throw new Error(`Insufficient remaining amount (${sourceCredit.remaining_amount}) for transfer of ${amount}`);
        }

        // Verify target client exists
        const targetClient = await tenantScopedTable(trx, tenant, 'clients')
            .where({
                client_id: targetClientId,
                tenant
            })
            .first();

        if (!targetClient) {
            throw new Error(`Target client with ID ${targetClientId} not found`);
        }

        // Credits never change currency: the target client must bill in the
        // same currency as the source credit.
        const transferCurrency = sourceCredit.currency_code || 'USD';
        if ((targetClient.default_currency_code || 'USD') !== transferCurrency) {
            throw new Error('Credits cannot mix currencies: the target client uses a different currency');
        }

        const now = new Date().toISOString();
        const sourceCreditTransaction = await tenantScopedTable(trx, tenant, 'transactions')
            .where({
                transaction_id: sourceCredit.transaction_id,
                tenant,
            })
            .first();
        const sourceLineage = await loadCreditLineageInvoice(
            trx,
            tenant,
            sourceCreditTransaction?.invoice_id,
            sourceCreditTransaction?.metadata ?? undefined,
        );

        // 1. Reduce source credit remaining amount
        const newSourceRemainingAmount = Number(sourceCredit.remaining_amount) - amount;
        await tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({
                credit_id: sourceCreditId,
                tenant
            })
            .update({
                remaining_amount: newSourceRemainingAmount,
                updated_at: now
            });

        // 2. Create transfer-out transaction for source client
        const sourceTransactionId = uuidv4();
        await tenantScopedTable(trx, tenant, 'transactions').insert({
            transaction_id: sourceTransactionId,
            client_id: sourceCredit.client_id,
            amount: -amount,
            type: 'credit_transfer',
            status: 'completed',
            description: reason || `Credit transferred to client ${targetClientId}`,
            created_at: now,
            tenant,
            related_transaction_id: sourceCredit.transaction_id,
            currency_code: transferCurrency,
            metadata: {
                transfer_to: targetClientId,
                transfer_reason: reason || 'Administrative transfer',
                source_credit_id: sourceCreditId,
                source_invoice_id: sourceLineage.sourceInvoiceId,
                source_invoice_date_basis: sourceLineage.summary.invoice_date_basis,
                source_invoice_service_period_start: sourceLineage.summary.service_period_start,
                source_invoice_service_period_end: sourceLineage.summary.service_period_end,
            }
        });

        // 3. Create transfer-in transaction for target client
        const targetTransactionId = uuidv4();
        await tenantScopedTable(trx, tenant, 'transactions').insert({
            transaction_id: targetTransactionId,
            client_id: targetClientId,
            amount: amount,
            type: 'credit_transfer',
            status: 'completed',
            description: reason || `Credit transferred from client ${sourceCredit.client_id}`,
            created_at: now,
            tenant,
            currency_code: transferCurrency,
            metadata: {
                transfer_from: sourceCredit.client_id,
                transfer_reason: reason || 'Administrative transfer',
                source_credit_id: sourceCreditId,
                source_invoice_id: sourceLineage.sourceInvoiceId,
                source_invoice_date_basis: sourceLineage.summary.invoice_date_basis,
                source_invoice_service_period_start: sourceLineage.summary.service_period_start,
                source_invoice_service_period_end: sourceLineage.summary.service_period_end,
            }
        });

        // 4. Create new credit tracking entry for target client
        // (both clients' derived balances move via the tracking rows)
        // Inherit expiration date from source credit if it exists
        const newCreditId = uuidv4();
        const [newCredit] = await tenantScopedTable(trx, tenant, 'credit_tracking').insert({
            credit_id: newCreditId,
            tenant,
            client_id: targetClientId,
            transaction_id: targetTransactionId,
            amount: amount,
            remaining_amount: amount,
            created_at: now,
            expiration_date: sourceCredit.expiration_date,
            is_expired: false,
            updated_at: now,
            currency_code: transferCurrency
        }).returning('*');

        // 7. Create audit logs
        await auditLog(
            trx,
            {
                tenant: tenant,
                userId,
                operation: 'credit_transfer',
                tableName: 'credit_tracking',
                recordId: sourceCreditId,
                changedData: {
                    previous_remaining_amount: sourceCredit.remaining_amount,
                    new_remaining_amount: newSourceRemainingAmount,
                    amount_transferred: amount,
                    target_client_id: targetClientId,
                    new_credit_id: newCreditId
                },
                details: {
                    action: 'Credit transferred to another client',
                    source_credit_id: sourceCreditId,
                    source_client_id: sourceCredit.client_id,
                    target_client_id: targetClientId,
                    amount: amount,
                    reason: reason || 'Administrative transfer',
                    source_invoice_id: sourceLineage.sourceInvoiceId,
                    source_invoice_date_basis: sourceLineage.summary.invoice_date_basis,
                    source_invoice_service_period_start: sourceLineage.summary.service_period_start,
                    source_invoice_service_period_end: sourceLineage.summary.service_period_end,
                }
            }
        );

        return newCredit as unknown as ICreditTracking;
    });
    });
});
