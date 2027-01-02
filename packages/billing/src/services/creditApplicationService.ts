import 'server-only';

import { algapayAdjustmentTables, createTenantKnex, registerAfterCommit, tenantDb, withTransaction, type AlgapayAdjustmentEffectRow } from '@alga-psa/db';
import type { ICreditTracking, IInvoice, IInvoiceCharge, InvoiceStatus, ITransaction, IUser } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { resolveCreditDrawdownPolicy, type CreditDrawdownPolicy } from '@shared/billingClients/billingSettings';
import { buildCreditNoteAppliedPayload } from '@alga-psa/workflow-streams';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { restrictRefundCreditEligibility, scopeCreditsToInvoice } from '../lib/creditBalance';
import { deriveInvoiceStatus } from '../lib/balanceDue';
import { assertNotLinkedRefundNote } from '../lib/algapayLinkedRecords';
import { lockCreditRowsInCanonicalOrder } from '../lib/creditRowLock';
import Invoice from '../models/invoice';
import { enqueueCreditApplication } from './accountingSync/syncProducers';
import { getAccountingSyncSettings } from './accountingSync/accountingSyncSettings';
import { resolveConnectedAccountingIntegration } from './accountingSync/connectedAccountingIntegration';
import { notifyInvoiceTerminalStatus } from './accountingSync/invoiceTerminalStatusHandlers';
import { assertAlgaPayDelegatedInvoiceMutationAllowedInTx } from './algapay/delegationMutationGuard';

import { isAlgaPayFlagEnabled } from './algapay/hostedLinkResolver';
import { creditNoticesByAdjustment, recordAdjustmentNotices } from './algapay/adjustmentNoticeIntents';
import { isAlgaPaySettlementEligibleInvoice } from './algapay/publishPolicy';
import { readOutstandingRepaymentAmount } from './algapay/adjustmentQuoteLedger';
import { hasDirectCheckoutExposure, hasGuardedActiveDirectCheckout, hasPendingDirectCheckout, hasProcessingDirectDebit, hasUnresolvedDirectCollection } from './directCollectionState';
import { canApplyRefundCredit, hasAppliedRefundCredit, requireRefundCreditIssuance } from '../lib/refundCreditApplication';

export const positiveCreditRequestError = 'Credit application amount must be positive.';
export const refundCreditPrecisionError = 'Refund credit applications require whole minor units.';

export const DIRECT_COLLECTION_IN_PROGRESS = 'Wait for the direct payment or Checkout session to finish before applying credit.';

export type DbRow = Record<string, any>;

type ClientCreditRow = DbRow & {
    client_id: string;
    credit_balance: number;
    default_currency_code?: string | null;
};

type CreditBillingSettingsRow = DbRow & {
    enable_credit_expiration?: boolean | null;
    credit_expiration_days?: number | null;
};

type CreditInvoiceRow = IInvoice & DbRow;
type CreditTransactionRow = Omit<ITransaction, 'expiration_date' | 'invoice_id' | 'metadata'> & DbRow & {
    expiration_date?: string | null;
    invoice_id?: string | null;
    metadata?: Record<string, any> | null;
};
export type CreditTrackingRow = Omit<ICreditTracking, 'expiration_date'> & DbRow & {
    refund_origin_leg_id?: string | null;
    expiration_date?: string | null;
    transaction_metadata?: Record<string, any> | null;
};
type CreditAllocationRow = DbRow & {
    amount: number;
};

type CreditActionTableRows = {
    clients: ClientCreditRow;
    client_billing_settings: CreditBillingSettingsRow;
    default_billing_settings: CreditBillingSettingsRow;
    invoices: CreditInvoiceRow;
    transactions: CreditTransactionRow;
    credit_tracking: CreditTrackingRow;
    credit_allocations: CreditAllocationRow;
};

export function tenantScopedTable<TableName extends keyof CreditActionTableRows>(
    conn: Knex | Knex.Transaction,
    tenant: string,
    tableExpression: TableName
): Knex.QueryBuilder<CreditActionTableRows[TableName], CreditActionTableRows[TableName][]>;
export function tenantScopedTable<Row extends object = Record<string, unknown>>(
    conn: Knex | Knex.Transaction,
    tenant: string,
    tableExpression: string
): Knex.QueryBuilder<Row, Row[]>;
export function tenantScopedTable(
    conn: Knex | Knex.Transaction,
    tenant: string,
    tableExpression: string
) {
    return tenantDb(conn, tenant).table(tableExpression);
}

const projectDepositKind = 'project_deposit';

function getDepositProjectId(metadata: CreditTransactionRow['metadata'] | string): unknown {
    const parsed = typeof metadata === 'string'
        ? (() => {
            try { return JSON.parse(metadata); } catch { return {}; }
        })()
        : metadata;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed.project_billing_credit_kind === projectDepositKind ? parsed.project_id ?? null : null;
}

export async function restrictProjectDepositEligibility(
    query: Knex.QueryBuilder,
    trx: Knex.Transaction,
    tenant: string,
    invoiceProjectId: string,
): Promise<void> {
    const candidates = query.clone();
    tenantDb(trx, tenant).tenantJoin(
        candidates, 'transactions', 'credit_tracking.transaction_id', 'transactions.transaction_id',
    );
    // Use the engine's parser for legacy string metadata as well as JSON objects.
    const transactions = await candidates
        .whereRaw("(transactions.metadata->>'project_billing_credit_kind' = ? OR jsonb_typeof(transactions.metadata) = 'string')", [projectDepositKind])
        .distinct<Pick<CreditTransactionRow, 'transaction_id' | 'metadata'>[]>('transactions.transaction_id', 'transactions.metadata');
    const excludedTransactionIds = transactions.filter(({ metadata }) => {
        const projectId = getDepositProjectId(metadata);
        return projectId && projectId !== invoiceProjectId;
    }).map(({ transaction_id }) => transaction_id);
    if (excludedTransactionIds.length > 0) {
        query.whereRaw('?? <> ALL(?::uuid[])', ['credit_tracking.transaction_id', excludedTransactionIds]);
    }
}

export type CreditInvoicePeriodSummary = {
    service_period_start: string | null;
    service_period_end: string | null;
    invoice_date_basis: 'financial_document_date' | 'canonical_recurring_service_period';
    invoice_context_status: 'canonical_recurring' | 'financial_document_fallback' | 'missing_source_context';
};

export type CreditLineageInvoiceContext = {
    invoice: IInvoice | null;
    summary: CreditInvoicePeriodSummary;
    sourceCreditId: string | null;
    sourceInvoiceId: string | null;
    lineageOrigin: 'source_invoice' | 'transferred_credit';
};

function summarizeCanonicalInvoiceServicePeriods(
    invoiceCharges: IInvoiceCharge[] | undefined
): CreditInvoicePeriodSummary {
    const starts = (invoiceCharges ?? [])
        .map((charge) => charge.service_period_start)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .sort();
    const ends = (invoiceCharges ?? [])
        .map((charge) => charge.service_period_end)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .sort();

    return {
        service_period_start: starts[0] ?? null,
        service_period_end: ends[ends.length - 1] ?? null,
        invoice_date_basis:
            starts.length > 0 || ends.length > 0
                ? 'canonical_recurring_service_period'
                : 'financial_document_date',
        invoice_context_status:
            starts.length > 0 || ends.length > 0
                ? 'canonical_recurring'
                : 'financial_document_fallback',
    };
}

async function loadCreditSourceInvoice(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    invoiceId: string
): Promise<{ invoice: IInvoice | null; summary: CreditInvoicePeriodSummary }> {
    // Negative-invoice and prepayment credits keep their recurring timing
    // context on the source invoice. Later credit-application transactions are
    // financial offsets only; they do not redefine the source recurring period.
    const invoice = await Invoice.getById(knexOrTrx, tenant, invoiceId);

    if (!invoice) {
        return {
            invoice: null,
            summary: {
                service_period_start: null,
                service_period_end: null,
                invoice_date_basis: 'financial_document_date',
                invoice_context_status: 'missing_source_context',
            },
        };
    }

    return {
        invoice,
        summary: summarizeCanonicalInvoiceServicePeriods(invoice.invoice_charges),
    };
}

function emptyCreditLineageInvoiceContext(
    invoiceContextStatus: CreditInvoicePeriodSummary['invoice_context_status'] = 'financial_document_fallback'
): CreditLineageInvoiceContext {
    return {
        invoice: null,
        summary: {
            service_period_start: null,
            service_period_end: null,
            invoice_date_basis: 'financial_document_date',
            invoice_context_status: invoiceContextStatus,
        },
        sourceCreditId: null,
        sourceInvoiceId: null,
        lineageOrigin: 'source_invoice',
    };
}

export async function loadCreditLineageInvoice(
    trx: Knex | Knex.Transaction,
    tenant: string,
    invoiceId?: string | null,
    transactionMetadata?: Record<string, any>,
    visitedCreditIds: Set<string> = new Set()
): Promise<CreditLineageInvoiceContext> {
    if (invoiceId) {
        const sourceInvoice = await loadCreditSourceInvoice(trx, tenant, invoiceId);
        return {
            ...sourceInvoice,
            sourceCreditId: null,
            sourceInvoiceId: invoiceId,
            lineageOrigin: 'source_invoice',
        };
    }

    const metadataSourceInvoiceId =
        typeof transactionMetadata?.source_invoice_id === 'string' && transactionMetadata.source_invoice_id.length > 0
            ? transactionMetadata.source_invoice_id
            : null;
    const metadataSourceCreditId =
        typeof transactionMetadata?.source_credit_id === 'string' && transactionMetadata.source_credit_id.length > 0
            ? transactionMetadata.source_credit_id
            : null;

    if (metadataSourceInvoiceId) {
        const sourceInvoice = await loadCreditSourceInvoice(trx, tenant, metadataSourceInvoiceId);
        return {
            ...sourceInvoice,
            sourceCreditId: metadataSourceCreditId,
            sourceInvoiceId: metadataSourceInvoiceId,
            lineageOrigin: 'transferred_credit',
        };
    }

    if (metadataSourceCreditId && !visitedCreditIds.has(metadataSourceCreditId)) {
        visitedCreditIds.add(metadataSourceCreditId);

        const sourceCredit = await tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({
                credit_id: metadataSourceCreditId,
                tenant,
            })
            .first();

        if (sourceCredit) {
            const sourceTransaction = await tenantScopedTable(trx, tenant, 'transactions')
                .where({
                    transaction_id: sourceCredit.transaction_id,
                    tenant,
                })
                .first();

            if (sourceTransaction) {
                const lineage = await loadCreditLineageInvoice(
                    trx,
                    tenant,
                    sourceTransaction.invoice_id,
                    sourceTransaction.metadata ?? undefined,
                    visitedCreditIds
                );

                return {
                    ...lineage,
                    sourceCreditId: metadataSourceCreditId,
                    lineageOrigin: 'transferred_credit',
                };
            }
        }

        return {
            ...emptyCreditLineageInvoiceContext('missing_source_context'),
            sourceCreditId: metadataSourceCreditId,
            lineageOrigin: 'transferred_credit',
        };
    }

    return emptyCreditLineageInvoiceContext();
}

// LEVERAGE: pattern edition-gate — same local isEnterpriseEdition as syncProducers.ts
function isEnterpriseEdition(): boolean {
  return (
    (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
    (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise'
  );
}

/**
 * Authoritative, in-transaction decision about whether a credit application
 * that collected apply_credit ops may enqueue them for the remote provider.
 * Evaluates the full gate — Enterprise Edition, auto-sync enabled, a default
 * realm to target, and the actor's accounting_integrations:remote_mutate
 * capability — against the SAME transaction that records the credit
 * application, and returns the realm that decision is pinned to.
 *
 * The enqueue that fires after the transaction commits is derived strictly
 * from this decision (creditActions.ts passes it through to
 * enqueueCreditApplication). Nothing is re-evaluated at enqueue time, so a
 * permission revocation, auto-sync disable, or connection change between the
 * in-transaction decision and the enqueue cannot turn a decided "yes" into a
 * skipped remote mutation or a decided "no" into a fired one.
 *
 * Mirrors the voidInvoiceActions.ts idiom: fast-fail checks may run on a
 * snapshot, but the authoritative re-check runs under the transaction.
 */
async function resolveCreditSyncEnqueueDecision(
    trx: Knex.Transaction,
    tenant: string,
    authorizeRemoteMutate: (trx: Knex.Transaction) => Promise<boolean>,
    collectedOps: boolean,
    systemPolicy: boolean = false
): Promise<{ shouldEnqueue: boolean; realm: string | null; adapterType: string | null }> {
    if (!collectedOps) {
        return { shouldEnqueue: false, realm: null, adapterType: null };
    }
    if (!isEnterpriseEdition()) {
        return { shouldEnqueue: false, realm: null, adapterType: null };
    }
    const settings = await getAccountingSyncSettings(trx, tenant);
    if (!settings.autoSyncEnabled) {
        return { shouldEnqueue: false, realm: null, adapterType: null };
    }
    // Resolve the connected provider + organisation rather than assuming QBO,
    // so a Xero tenant's credit applications reach the same capability gate as
    // any other outbound operation.
    const integration = await resolveConnectedAccountingIntegration(trx, tenant);
    if (!integration) {
        return { shouldEnqueue: false, realm: null, adapterType: null };
    }
    // System-policy applications (finalize auto-apply) are driven by the tenant's
    // own auto-sync configuration, not by the finalizing user's permissions.
    if (!systemPolicy && !(await authorizeRemoteMutate(trx))) {
        // Generic denial: never hint whether the integration exists.
        throw new Error('Permission denied: applying credits that sync to the accounting integration requires the accounting remote-mutate permission.');
    }
    return { shouldEnqueue: true, realm: integration.targetRealm, adapterType: integration.adapterType };
}

/**
 * Sum the invoice charges eligible for credit application under the resolved
 * policy: charges on contracts opted out of credit draw-down are excluded, and
 * when a service-type restriction is set, only charges whose resolved service
 * type is in the list count (charges with no `service_id` are conservatively
 * ineligible). Eligibility is computed from stored charge totals (tax included,
 * per charge) — no proportional tax attribution is attempted.
 */
export async function computeEligibleCreditAmount(
    trx: Knex.Transaction,
    tenant: string,
    invoiceId: string,
    policy: CreditDrawdownPolicy
): Promise<number> {
    const charges = (await tenantScopedTable(trx, tenant, 'invoice_charges')
        .where({ invoice_id: invoiceId })
        .select('total_price', 'net_amount', 'service_id', 'client_contract_id')) as Array<{
        total_price: number | string | null;
        net_amount: number | string | null;
        service_id: string | null;
        client_contract_id: string | null;
    }>;

    const contractIds = Array.from(new Set(
        charges
            .map((charge) => charge.client_contract_id)
            .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ));

    let optedOutContractIds = new Set<string>();
    if (contractIds.length > 0) {
        const optedOutRows = (await tenantScopedTable(trx, tenant, 'client_contracts')
            .whereIn('client_contract_id', contractIds)
            .where('credit_drawdown_opt_out', true)
            .select('client_contract_id')) as Array<{ client_contract_id: string }>;
        optedOutContractIds = new Set(optedOutRows.map((row) => row.client_contract_id));
    }

    const serviceRestriction = policy.eligibleServiceTypeIds;
    let serviceTypeByServiceId = new Map<string, string>();
    if (serviceRestriction !== null) {
        const serviceIds = Array.from(new Set(
            charges
                .map((charge) => charge.service_id)
                .filter((id): id is string => typeof id === 'string' && id.length > 0)
        ));
        if (serviceIds.length > 0) {
            const catalogRows = (await tenantScopedTable(trx, tenant, 'service_catalog')
                .whereIn('service_id', serviceIds)
                .select('service_id', 'custom_service_type_id')) as Array<{ service_id: string; custom_service_type_id: string }>;
            for (const row of catalogRows) {
                serviceTypeByServiceId.set(row.service_id, row.custom_service_type_id);
            }
        }
    }

    const eligibleSet = serviceRestriction !== null ? new Set(serviceRestriction) : null;

    let eligibleAmount = 0;
    for (const charge of charges) {
        if (charge.client_contract_id && optedOutContractIds.has(charge.client_contract_id)) {
            continue;
        }
        if (eligibleSet !== null) {
            if (!charge.service_id) {
                continue;
            }
            const serviceTypeId = serviceTypeByServiceId.get(charge.service_id);
            if (!serviceTypeId || !eligibleSet.has(serviceTypeId)) {
                continue;
            }
        }
        eligibleAmount += Number(charge.total_price ?? charge.net_amount ?? 0);
    }

    return eligibleAmount;
}

/**
 * Canonical apply-credit engine. Writes the full ledger for a credit
 * application: credit_tracking draw-down (FIFO by expiration), the
 * credit_application transaction, the credit_allocations row, invoice
 * credit_applied, workflow events, and the QBO apply_credit enqueue. Available
 * client credit is derived from the tracking rows this function draws down.
 *
 * Callers own permission checks and tenant context (must run inside
 * runWithTenant / an authenticated server action). Both the
 * applyCreditToInvoice server action and the REST services
 * (FinancialService, InvoiceService) delegate here — there is exactly one
 * implementation of credit application.
 */
export async function applyCreditToInvoiceInternal(
    tenant: string,
    user: IUser,
    clientId: string,
    invoiceId: string,
    requestedAmount: number,
    options: {
        /**
         * Automatic (system) policy path, e.g. finalize auto-apply. Skips the
         * actor-specific accounting remote_mutate gate; `user` then only supplies
         * the attribution id (may be null for system callers). The caller is
         * responsible for any credit:update check on the user-driven path.
         */
        systemPolicy?: boolean;
        automaticResolution?: { trx: Knex.Transaction; policy: CreditDrawdownPolicy };
        /** Cutoff for refund credit eligible at the consuming invoice's finalization. */
        refundCreditFinalizedAt?: string;
        authorizeRemoteMutate?: (trx: Knex.Transaction) => Promise<boolean>;
    } = {}
): Promise<{ appliedAmount: number }> {
    const resolution = options.automaticResolution;
    const knex = resolution?.trx ?? (await createTenantKnex()).knex;
    const algaPayEnabled = await isAlgaPayFlagEnabled({ tenantId: tenant }).catch(() => false);
    if (!resolution && requestedAmount > 0 &&
        (algaPayEnabled
            ? await hasDirectCheckoutExposure(knex, tenant, invoiceId)
            : await hasGuardedActiveDirectCheckout(knex, tenant, invoiceId, true) ||
              await hasPendingDirectCheckout(knex, tenant, invoiceId, false)) &&
        !await hasProcessingDirectDebit(knex, tenant, invoiceId)) {
        const invoice = await tenantDb(knex, tenant).table('invoices')
            .where({ invoice_id: invoiceId, client_id: clientId }).first('status');
        if (invoice) {
            // Provider closure must happen outside the invoice lock. Recheck
            // under the lock before changing the balance, including new sessions.
            await notifyInvoiceTerminalStatus({
                knex, tenantId: tenant, invoiceId, newStatus: String(invoice.status), balanceDue: 0,
                verifyLegacyCheckoutBeforeCredit: !algaPayEnabled,
            });
        }
    }
    let appliedAmountResult = 0;

    let creditNoteAppliedEvents: Array<{
        creditNoteId: string;
        invoiceId: string;
        amountApplied: number;
        currency: string;
        appliedAt: string;
        appliedByUserId: string | null;
        idempotencyKey: string;
        appliedInvoiceNumber: string | null;
        appliedInvoiceStatus: string | null;
        appliedInvoiceDateBasis: CreditInvoicePeriodSummary['invoice_date_basis'];
        appliedServicePeriodStart: string | null;
        appliedServicePeriodEnd: string | null;
    }> = [];

    // Ops to fire-and-forget after the transaction commits for QBO credit-application sync.
    const creditSyncOps: Array<{
        allocationId: string;
        creditNoteInvoiceId: string;
        targetInvoiceId: string;
        amountCents: number;
    }> = [];

    // Authoritative decision, computed inside the transaction below, that the
    // post-commit enqueue derives from strictly. Unset until the transaction
    // body runs; reading it outside the transaction is the creditSyncOps guard.
    let creditSyncDecision: { shouldEnqueue: boolean; realm: string | null; adapterType: string | null } = {
        shouldEnqueue: false,
        realm: null,
        adapterType: null,
    };

    await withTransaction(knex, async (trx: Knex.Transaction) => {
        // Check if the invoice already has credit applied and get its currency.
        //
        // FOR UPDATE serializes concurrent applications to the same invoice:
        // the remaining eligible headroom is derived from `credit_applied`
        // read here, so this row lock must be taken BEFORE that read and held
        // until every write this application performs (credit_tracking
        // draw-down, transactions, credit_allocations, the credit_applied
        // increment) commits with this transaction. An overlapping call blocks
        // on this SELECT and, once the winner commits, re-reads the committed
        // credit_applied — without the lock both callers observe the same
        // headroom and can jointly exceed the eligible cap. Every entry path
        // (finalize auto-apply, the manual applyCreditToInvoice action, and
        // the REST services) funnels through this function. For initial
        // AlgaPay publication, the caller owns the transaction.
        //
        // It also honours the shared lock order every credit writer follows —
        // invoice row first, then credit rows in stable credit_id order — so
        // application serializes against a concurrent void/unfinalize/
        // hard-delete reversal instead of interleaving with it.
        const invoice = await tenantScopedTable(trx, tenant, 'invoices')
            .where({
                invoice_id: invoiceId,
                tenant
            })
            .select('client_id', 'status', 'credit_applied', 'total_amount', 'currency_code', 'project_id', 'billing_profile_id',
                'invoice_type', 'is_prepayment', 'finalized_at', 'payment_method')
            .forUpdate()
            .first();

        if (!invoice) {
            throw new Error(`Invoice ${invoiceId} not found`);
        }
        await assertNotLinkedRefundNote(trx, tenant, invoiceId);

        // The locked invoice row is authoritative for credit ownership. Reject
        // mismatches before writes, including pre-profile and legacy credits.
        if (String(invoice.client_id).toLowerCase() !== String(clientId).toLowerCase()) {
            throw new Error('Credit client does not own the invoice');
        }
        const invoiceClientId = String(invoice.client_id);

        const invoiceCurrency = invoice.currency_code || 'USD';
        // Credit application is constrained to the invoice's own billing
        // profile (F111, decision D7). Sibling profiles are separately billed
        // entities with different owners and different cards — a credit issued
        // to one silently paying another's invoice is a real AR defect, not a
        // convenience. Pre-profile invoices carry no profile and fall back to
        // the client-wide pool, which is what they have always drawn on.
        const invoiceBillingProfileId = (invoice.billing_profile_id as string | null) ?? null;

        // Credit already applied to this invoice. Read the canonical
        // `credit_applied` column rather than summing `credit_allocations`:
        // allocation rows are append-only and survive a reversal/void, so a
        // gross sum would permanently consume eligible headroom after a
        // reversal. The reversal path removes spendable applications from
        // this column, freeing their headroom.
        const alreadyAppliedCredit = Number(invoice.credit_applied || 0);

        // Resolve eligibility and ordering, and recheck the automatic policy
        // for protected credits under the invoice lock. The eligible-amount
        // clamp itself is deferred until after the cross-currency validation
        // below, so an invoice with no eligible charges cannot silently swallow
        // the explicit currency-mismatch error.
        const policy = resolution?.policy ?? await resolveCreditDrawdownPolicy(trx, tenant, invoiceClientId);

        const creditOrderBy: Array<{ column: string; order: 'asc' | 'desc'; nulls?: 'last' }> =
            policy.applicationOrder === 'oldest_first'
                ? [
                    { column: 'created_at', order: 'asc' },
                    { column: 'expiration_date', order: 'asc', nulls: 'last' },
                ]
                : policy.applicationOrder === 'newest_first'
                    ? [
                        { column: 'created_at', order: 'desc' },
                        { column: 'expiration_date', order: 'asc', nulls: 'last' },
                    ]
                    : [
                        { column: 'expiration_date', order: 'asc', nulls: 'last' },
                        { column: 'created_at', order: 'asc' },
                    ];

        // Get all active credit tracking entries for this client in the same currency as the invoice.
        //
        // FOR UPDATE: `remaining_amount` is decremented below from the value
        // read here, so concurrent applications for the same client (to a
        // *different* invoice — same-invoice calls are already serialized by
        // the invoice row lock above) must not interleave between this read
        // and that write, or one decrement silently overwrites the other and
        // the same credit is spent twice. Lock order is deadlock-safe: every
        // application locks its invoice row first, then the client's credit
        // rows in the canonical credit_id order shared with credit reversal
        // and voiding (lockCreditRowsInCanonicalOrder). Locking in draw-down
        // order instead deadlocks against a reversal that holds the same rows
        // in credit_id order. The draw-down order is applied by a re-read once
        // the locks are held. The client-currency balance
        // that feeds the transaction's `balance_after` is also read only
        // after this lock is held (see below).
        const now = new Date().toISOString();
        const eligibleCreditEntries = tenantScopedTable(trx, tenant, 'credit_tracking')
            .where({ 'credit_tracking.client_id': invoiceClientId, 'credit_tracking.tenant': tenant });
        scopeCreditsToInvoice(eligibleCreditEntries, trx, tenant, invoice, now);

        // Ordinary credits retain their existing eligibility. Refund credit may
        // only pay a finalized standard invoice, and automatic use may only
        // draw credit issued before this finalization.
        const finalizationCutoff = options.refundCreditFinalizedAt;
        const refundEligible = canApplyRefundCredit(invoice) &&
            (!options.systemPolicy || (Boolean(finalizationCutoff) && policy.autoApplyEnabled));
        if (!refundEligible) {
            eligibleCreditEntries.whereNull('credit_tracking.refund_origin_leg_id');
        } else if (finalizationCutoff) {
            eligibleCreditEntries.where((credits) => {
                credits.whereNull('credit_tracking.refund_origin_leg_id')
                    .orWhere('credit_tracking.created_at', '<=', finalizationCutoff);
            });
        }

        // A manual zero can skip credit locks when no eligible or previously
        // applied refund credit makes it subject to protected validation.
        if (!options.systemPolicy && requestedAmount === 0) {
            if (!refundEligible) return;

            const protectedCredits = eligibleCreditEntries.clone().whereNotNull('credit_tracking.refund_origin_leg_id');
            if (invoice.project_id) {
                await restrictProjectDepositEligibility(protectedCredits, trx, tenant, invoice.project_id);
            }
            if (!(await protectedCredits.first('credit_id')) &&
                !(alreadyAppliedCredit > 0 && await hasAppliedRefundCredit(trx, tenant, invoiceId))) {
                return;
            }
        }

        const lockedCredits = await lockCreditRowsInCanonicalOrder(eligibleCreditEntries.clone()).select('credit_id');
        // A row can become eligible while we wait for another transaction.
        // Use only rows acquired in the canonical lock pass above.
        const lockedPool = eligibleCreditEntries.clone()
            .whereIn('credit_id', lockedCredits.map(({ credit_id }) => credit_id));
        let creditEntries = await lockedPool.clone().orderBy(creditOrderBy);
        const hadInvoiceCurrencyCredits = creditEntries.length > 0;

        const invoiceProjectId = invoice.project_id ?? null;
        if (invoiceProjectId) {
            const transactionIds = creditEntries.map((credit) => credit.transaction_id);
            const creditTransactions = transactionIds.length > 0
                ? await tenantScopedTable(trx, tenant, 'transactions')
                    .whereIn('transaction_id', transactionIds)
                    .select('transaction_id', 'metadata')
                : [];
            const projectIdByTransaction = new Map(
                creditTransactions.map(transaction => [
                    transaction.transaction_id,
                    getDepositProjectId(transaction.metadata),
                ]),
            );
            creditEntries = creditEntries
                .map((credit, index) => ({
                    credit,
                    index,
                    projectId: projectIdByTransaction.get(credit.transaction_id) ?? null,
                }))
                .filter(({ projectId }) => !projectId || projectId === invoiceProjectId)
                .sort((left, right) => {
                    const leftPreferred = left.projectId === invoiceProjectId ? 0 : 1;
                    const rightPreferred = right.projectId === invoiceProjectId ? 0 : 1;
                    return leftPreferred - rightPreferred || left.index - right.index;
                })
                .map(({ credit }) => credit);
        }

        const protectedApplication = refundEligible && (
            creditEntries.some(credit => Boolean(credit.refund_origin_leg_id)) ||
            (alreadyAppliedCredit > 0 && await hasAppliedRefundCredit(trx, tenant, invoiceId))
        );
        // Check the original staff request before any cap or no-headroom exit.
        // Finalization supplies a derived amount that may include ordinary fractions.
        if (protectedApplication && !options.systemPolicy) {
            const error = requestedAmount <= 0 ? positiveCreditRequestError
                : !Number.isSafeInteger(requestedAmount) ? refundCreditPrecisionError
                : null;
            if (error) throw Object.assign(new Error(error), { statusCode: 400, code: 'BAD_REQUEST' });
        }

        // If credit has already been applied, check if we're trying to apply more
        if (alreadyAppliedCredit > 0) {
            console.log(`Invoice ${invoiceId} already has ${alreadyAppliedCredit} credit applied. Checking if additional credit can be applied.`);

            // Get the invoice total to ensure we don't apply more credit than the invoice amount
            const invoiceTotal = await tenantScopedTable(trx, tenant, 'invoices')
                .where({
                    invoice_id: invoiceId,
                    tenant
                })
                .select('total_amount', 'subtotal', 'tax')
                .first();
            if (!invoiceTotal) {
                throw new Error(`Invoice ${invoiceId} not found`);
            }

            // Calculate the maximum additional credit that can be applied
            const invoiceFullAmount = Number(invoiceTotal.subtotal) + Number(invoiceTotal.tax);
            const maxAdditionalCredit = Math.max(0, invoiceFullAmount - alreadyAppliedCredit);

            if (maxAdditionalCredit <= 0) {
                console.log(`Invoice ${invoiceId} already has maximum credit applied. No additional credit can be applied.`);
                return;
            }

            // Adjust requested amount to not exceed the maximum additional credit
            const adjustedRequestedAmount = Math.min(requestedAmount, maxAdditionalCredit);
            console.log(`Adjusting requested credit amount from ${requestedAmount} to ${adjustedRequestedAmount} based on invoice limits`);
            requestedAmount = adjustedRequestedAmount;
        }

        if (requestedAmount <= 0) return;

        if (!hadInvoiceCurrencyCredits) {
            // Held-credit recovery publishes the gross balance when nothing applies.
            if (resolution) return;

            // Check if there are credits in other currencies
            const otherCurrencyPool = tenantScopedTable(trx, tenant, 'credit_tracking')
                .where({ client_id: invoiceClientId, is_expired: false })
                .whereNot('currency_code', invoiceCurrency)
                .where('remaining_amount', '>', 0);
            if (refundEligible && invoiceBillingProfileId && invoice.currency_code) {
                otherCurrencyPool.where(credits => {
                    credits.whereNull('refund_origin_leg_id').orWhere('billing_profile_id', invoiceBillingProfileId);
                });
                restrictRefundCreditEligibility(otherCurrencyPool, trx, tenant, 'profile-currency-groups');
            } else {
                otherCurrencyPool.whereNull('refund_origin_leg_id');
            }
            const otherCurrencyCredits = await otherCurrencyPool.first();

            if (otherCurrencyCredits) {
                throw new Error(`No ${invoiceCurrency} credits available. Credits exist in other currencies but cannot be applied to ${invoiceCurrency} invoices.`);
            }

            console.log(`No valid credit entries found for client ${invoiceClientId}`);
            return;
        }
        if (creditEntries.length === 0) {
            console.log(`No credits eligible for invoice ${invoiceId}`);
            return;
        }

        // Read the balance under the same credit locks. Mixed applications
        // count whole units per eligible row, leaving ordinary fractions in place.
        const availableCredit = protectedApplication
            ? creditEntries.reduce((balance, credit) => balance + Math.floor(Number(credit.remaining_amount)), 0)
            : Number((await lockedPool.clone().sum({ total: 'credit_tracking.remaining_amount' }).first())?.total ?? 0);

        // Cap the request at the eligible amount now that same-currency credits
        // are confirmed to exist. Over-cap requests clamp (mirroring the existing
        // clamp-to-remaining-invoice behavior above), not error. The cap is the
        // *remaining* eligible headroom so repeated applications cannot
        // cumulatively exceed the eligible subtotal (each prior allocation
        // already consumes part of it).
        const eligibleAmount = await computeEligibleCreditAmount(trx, tenant, invoiceId, policy);
        const remainingEligible = Math.max(0, eligibleAmount - alreadyAppliedCredit);
        // Payment writers acquire the same invoice lock. Read their net ledger
        // amount while holding it so credits cannot consume money already paid,
        // including when a payment was partially or fully reversed.
        const paymentTotal = await tenantScopedTable(trx, tenant, 'invoice_payments')
            .where({ invoice_id: invoiceId })
            .sum('amount as total')
            .first();
        const remainingDue = Math.max(0,
            Number(invoice.total_amount) - alreadyAppliedCredit - Number(paymentTotal?.total ?? 0));
        // Automatic draws can use the ordinary unpaid portion. The outstanding
        // repayment principal survives release and declines with settlement.
        const repaymentPrincipal = options.systemPolicy
            ? await readOutstandingRepaymentAmount(trx, tenant, invoiceId) : 0;
        const creditableDue = Math.max(0, remainingDue - repaymentPrincipal);
        requestedAmount = Math.min(requestedAmount, remainingEligible, creditableDue);
        if (requestedAmount <= 0) {
            console.log(`No eligible credit amount for invoice ${invoiceId}; skipping application.`);
            return;
        }

        let plannedRemaining = protectedApplication ? Math.floor(requestedAmount) : requestedAmount;
        const draws: Array<{ credit: CreditTrackingRow; amount: number }> = [];
        for (const credit of creditEntries) {
            if (plannedRemaining <= 0) break;
            const available = Number(credit.remaining_amount);
            const spendable = protectedApplication && !credit.refund_origin_leg_id ? Math.floor(available) : available;
            const amount = Math.min(plannedRemaining, spendable);
            if (amount <= 0) continue;
            draws.push({ credit, amount });
            plannedRemaining -= amount;
        }
        const plannedAppliedAmount = draws.reduce((total, draw) => total + draw.amount, 0);
        if (protectedApplication &&
            (!Number.isSafeInteger(availableCredit) || !Number.isSafeInteger(plannedAppliedAmount) ||
                draws.some(({ amount }) => !Number.isSafeInteger(amount)))) {
            throw Object.assign(new Error(refundCreditPrecisionError), {
                statusCode: 400,
                code: 'BAD_REQUEST',
            });
        }
        if (plannedAppliedAmount <= 0) {
            appliedAmountResult = 0;
            console.log(`No credits were applied for client ${invoiceClientId}`);
            return;
        }

        // Held-credit recovery settles credit around a debit admitted before the
        // hold: it releases the invoice to that collector in this transaction.
        // Checkout claims and unreconciled refunds still block it.
        if (await hasUnresolvedDirectCollection(trx, tenant, invoiceId, {
                includeReplaced: algaPayEnabled,
                allowProcessingDebit: Boolean(resolution),
            }) ||
            (algaPayEnabled
                ? await hasDirectCheckoutExposure(trx, tenant, invoiceId)
                : await hasGuardedActiveDirectCheckout(trx, tenant, invoiceId, true))) {
            throw new Error(DIRECT_COLLECTION_IN_PROGRESS);
        }

        // Single canonical AlgaPay delegation guard (runs under the already-held
        // invoices FOR UPDATE lock before mutating credit_tracking or invoices).
        const algapayGuard = await assertAlgaPayDelegatedInvoiceMutationAllowedInTx({
            trx,
            tenant,
            invoiceId,
            mutationKind: 'credit_apply',
            initialCreditResolution: Boolean(resolution),
            currentBalanceDue: remainingDue,
            totalAmount: Number(invoice.total_amount),
            creditApplied: alreadyAppliedCredit + plannedAppliedAmount,
            totalPaid: Number(paymentTotal?.total ?? 0),
            actorUserId: user?.user_id ?? null,
        });

        const refundEffects: Array<Pick<
            AlgapayAdjustmentEffectRow, 'adjustment_id' | 'leg_id' | 'attempt_id' | 'amount_minor'
        >> = [];
        for (const { credit, amount } of draws) {
            if (credit.refund_origin_leg_id) {
                const issuance = await requireRefundCreditIssuance(trx, tenant, credit);
                refundEffects.push({
                    adjustment_id: issuance.adjustment_id,
                    leg_id: issuance.leg_id,
                    attempt_id: issuance.attempt_id,
                    amount_minor: amount,
                });
            }
            await tenantScopedTable(trx, tenant, 'credit_tracking')
                .where({ credit_id: credit.credit_id })
                .update({
                    remaining_amount: protectedApplication ? trx.raw('remaining_amount - ?', [amount])
                        : Number(credit.remaining_amount) - amount,
                    updated_at: now,
                });
        }
        const appliedCredits = draws.map(({ credit, amount }) => ({
            creditId: credit.credit_id,
            amount,
            transactionId: credit.transaction_id,
        }));
        const totalAppliedAmount = plannedAppliedAmount;
        appliedAmountResult = totalAppliedAmount;

        // Calculate new balance
        const newBalance = availableCredit - totalAppliedAmount;

        // Create the main credit application transaction
        const [creditTransaction] = await tenantScopedTable(trx, tenant, 'transactions').insert({
            transaction_id: uuidv4(),
            client_id: invoiceClientId,
            billing_profile_id: invoiceBillingProfileId,
            invoice_id: invoiceId,
            amount: -totalAppliedAmount,
            type: 'credit_application',
            status: 'completed',
            description: `Applied credit to invoice ${invoiceId}`,
            created_at: now,
            balance_after: newBalance,
            tenant,
            metadata: { applied_credits: appliedCredits },
            currency_code: invoiceCurrency
        }).returning('*');

        // Create credit allocation record
        const allocationId = uuidv4();
        await tenantScopedTable(trx, tenant, 'credit_allocations').insert({
            allocation_id: allocationId,
            transaction_id: creditTransaction.transaction_id,
            invoice_id: invoiceId,
            // The profile whose credit paid, which by the constraint above is
            // also the profile the invoice belongs to (F109).
            billing_profile_id: invoiceBillingProfileId,
            amount: totalAppliedAmount,
            created_at: now,
            tenant
        });

        if (refundEffects.length > 0) {
            await algapayAdjustmentTables(trx, tenant).effects().insert(refundEffects.map((effect) => ({
                ...effect,
                effect_kind: 'credit_application',
                // A leg can contribute at most once to this immutable allocation.
                source_effect_key: allocationId,
                credit_allocation_id: allocationId,
                transaction_id: creditTransaction.transaction_id,
            })));
            await recordAdjustmentNotices(trx, tenant, creditNoticesByAdjustment(
                'credit_used', creditTransaction.transaction_id, invoiceId, refundEffects));
        }

        // Update the invoice. Invoice totals are immutable after finalization —
        // credit application only moves credit_applied; balance due is derived
        // (total − credit − payments). The client's credit balance is derived
        // from the tracking rows drawn down above, so nothing else to write.
        await tenantScopedTable(trx, tenant, 'invoices')
            .where({
                invoice_id: invoiceId,
                tenant
            })
            .update({
                credit_applied: trx.raw('COALESCE(credit_applied, 0) + ?', [totalAppliedAmount])
            });

        // Credit applied is a status input: an invoice whose recorded payments
        // plus this credit now cover it is paid. Same derivation as finalize and
        // payment record/reverse; draft, cancelled and void are left unchanged.
        const derivedStatus = deriveInvoiceStatus({
            totalAmount: Number(invoice.total_amount),
            creditApplied: alreadyAppliedCredit + totalAppliedAmount,
            totalPaid: Number(paymentTotal?.total ?? 0),
            currentStatus: invoice.status,
            settleFullyCredited: algaPayEnabled && algapayGuard.delegated === true &&
                isAlgaPaySettlementEligibleInvoice(invoice),
        });
        if (derivedStatus !== invoice.status) {
            await tenantScopedTable(trx, tenant, 'invoices')
                .where({ invoice_id: invoiceId, tenant })
                .update({ status: derivedStatus as InvoiceStatus });
        }

        // For each applied credit, create a related_transaction_id reference
        for (const appliedCredit of appliedCredits) {
            await tenantScopedTable(trx, tenant, 'transactions')
                .where({ transaction_id: creditTransaction.transaction_id })
                .update({
                    related_transaction_id: appliedCredit.transactionId
                });
        }

        // Log the credit application
        console.log(`Applied ${totalAppliedAmount} credit to invoice ${invoiceId} for client ${invoiceClientId}. Remaining credit: ${newBalance}`);
        console.log(`Applied from ${appliedCredits.length} different credit sources, prioritized by expiration date.`);

        const appliedInvoice = await loadCreditSourceInvoice(trx, tenant, invoiceId);

        creditNoteAppliedEvents = appliedCredits.map((appliedCredit) => ({
            creditNoteId: appliedCredit.creditId,
            invoiceId,
            amountApplied: appliedCredit.amount,
            currency: invoiceCurrency,
            appliedAt: now,
            appliedByUserId: user?.user_id ?? null,
            idempotencyKey: `credit_note_applied:${creditTransaction.transaction_id}:${appliedCredit.creditId}`,
            appliedInvoiceNumber: appliedInvoice.invoice?.invoice_number ?? null,
            appliedInvoiceStatus: appliedInvoice.invoice?.status ?? null,
            appliedInvoiceDateBasis: appliedInvoice.summary.invoice_date_basis,
            appliedServicePeriodStart: appliedInvoice.summary.service_period_start,
            appliedServicePeriodEnd: appliedInvoice.summary.service_period_end,
        }));

        // Collect QBO credit-application ops. For each credit pool consumed from a
        // credit-note invoice, emit one apply_credit op. Each op has a separate allocationId
        // (simplification: one allocation row per apply_credit call; multi-source draws
        // map one credit note per op so QBO knows which CreditMemo to link).
        // Lookups happen inside the transaction so we see committed data.
        for (const { credit, amount } of draws) {
            // AlgaPay refund effects have their own accounting lifecycle.
            if (credit.refund_origin_leg_id) continue;
            const creditTx = await tenantScopedTable(trx, tenant, 'transactions')
                .where({ transaction_id: credit.transaction_id })
                .select('invoice_id')
                .first();
            const creditNoteInvoiceId: string | undefined = creditTx?.invoice_id ?? undefined;
            if (creditNoteInvoiceId) {
                creditSyncOps.push({
                    // Key by the per-credit transaction id: one allocation row can
                    // draw from several credit notes, and each draw must sync as
                    // its own QBO application (op dedupe/idempotency is per key).
                    allocationId: credit.transaction_id,
                    creditNoteInvoiceId,
                    targetInvoiceId: invoiceId,
                    amountCents: amount
                });
            }
        }

        // The apply_credit ops are a remote money-moving operation: pushing a
        // credit application into the connected accounting ledger. That branch
        // is gated by accounting_integrations:remote_mutate (Admin-only), so a
        // user without it is refused up front rather than silently applying
        // locally and desynchronizing the books. The check runs inside this
        // transaction so the refusal rolls back every write above — a purely
        // local application (no ops, no auto-sync, no realm) is untouched.
        //
        // The decision captured here is the single source of truth for the
        // post-commit enqueue: permission and connection configuration are
        // evaluated atomically with the write that commits the credit
        // application, and the enqueue derives strictly from this decision.
        creditSyncDecision = await resolveCreditSyncEnqueueDecision(
            trx,
            tenant,
            options.authorizeRemoteMutate ??
                ((trx) => hasPermission(user, 'accounting_integrations', 'remote_mutate', trx)),
            creditSyncOps.length > 0,
            options.systemPolicy === true
        );
    });

    async function afterCommit() {
        for (const event of creditNoteAppliedEvents) {
            await publishWorkflowEvent({
                eventType: 'CREDIT_NOTE_APPLIED',
                payload: buildCreditNoteAppliedPayload({
                    creditNoteId: event.creditNoteId,
                    invoiceId: event.invoiceId,
                    appliedByUserId: event.appliedByUserId ?? undefined,
                    appliedAt: event.appliedAt,
                    amountApplied: event.amountApplied,
                    currency: event.currency,
                    appliedInvoiceNumber: event.appliedInvoiceNumber,
                    appliedInvoiceStatus: event.appliedInvoiceStatus,
                    appliedInvoiceDateBasis: event.appliedInvoiceDateBasis,
                    appliedServicePeriodStart: event.appliedServicePeriodStart,
                    appliedServicePeriodEnd: event.appliedServicePeriodEnd,
                }),
                ctx: {
                    tenantId: tenant,
                    occurredAt: event.appliedAt,
                    actor: event.appliedByUserId
                        ? { actorType: 'USER', actorUserId: event.appliedByUserId }
                        : { actorType: 'SYSTEM' },
                },
                idempotencyKey: event.idempotencyKey,
            });
        }

        // Fire-and-forget: enqueue apply_credit ops for QBO. Never throw — applyCreditToInvoice
        // must succeed even if the accounting sync enqueue fails.
        //
        // The enqueue derives strictly from the in-transaction decision: it fires
        // exactly when that decision said yes (and uses the realm it pinned), and
        // never when it said no — a config or permission change after the credit
        // transaction commits cannot resurrect or cancel the enqueue.
        if (creditSyncDecision.shouldEnqueue) {
            for (const op of creditSyncOps) {
                const { knex: syncKnex } = await createTenantKnex();
                void enqueueCreditApplication(syncKnex, tenant, op, creditSyncDecision);
            }
        }

        // System-policy callers (finalize auto-apply) have no UI wrapper to do this:
        // retire active Checkout links so a customer cannot pay the pre-credit
        // amount through an old link. Best-effort; the helper never throws.
        if (options.systemPolicy && appliedAmountResult > 0) {
            await reconcileInvoicePaymentLinksAfterCredit(tenant, invoiceId);
        }
    }

    if (resolution) {
        if (appliedAmountResult > 0) {
            registerAfterCommit(resolution.trx, afterCommit, 'AlgaPay automatic credit application');
        }
    } else {
        await afterCommit();
    }

    return { appliedAmount: appliedAmountResult };
}

/**
 * Retires provider-active Checkout links for an invoice after a UI credit
 * application. The UI action path never derives/writes invoice status (that is
 * the REST endpoint's contract — see InvoiceService.applyCredit), so the
 * invoice still carries its pre-credit status; passing that truthful status
 * together with the reduced balance makes the terminal-status registry retire
 * only the active links whose stored amount no longer matches the remaining
 * balance. A full credit application leaves balanceDue 0 and retires every
 * link. Mirrors the REST path's post-commit placement: runs after the credit
 * transaction commits, and failures are logged — a reconciliation problem
 * must never roll back or mask a successfully applied credit.
 */
export async function reconcileInvoicePaymentLinksAfterCredit(
    tenant: string,
    invoiceId: string
): Promise<void> {
    try {
        const { knex } = await createTenantKnex();
        const invoice = await tenantScopedTable(knex, tenant, 'invoices')
            .where({ invoice_id: invoiceId, tenant })
            .select('status', 'total_amount', 'credit_applied')
            .first();

        if (!invoice) return;

        const payments = await tenantScopedTable(knex, tenant, 'invoice_payments')
            .where({ invoice_id: invoiceId, tenant })
            .sum('amount as total_paid');
        const totalPayments = Number(payments?.[0]?.total_paid || 0);

        const balanceDue = Number(invoice.total_amount || 0)
            - Number(invoice.credit_applied || 0)
            - totalPayments;

        await notifyInvoiceTerminalStatus({
            knex,
            tenantId: tenant,
            invoiceId,
            newStatus: String(invoice.status),
            balanceDue,
        });
    } catch (error) {
        console.error(
            `Failed to reconcile payment links after credit application for invoice ${invoiceId}`,
            error
        );
    }
}
