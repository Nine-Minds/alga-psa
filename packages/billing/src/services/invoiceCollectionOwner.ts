/**
 * Who collects a given invoice: exactly one of `offline`, `direct`, `algapay`, `none`.
 *
 * Shared and CE-safe. NOT a 'use server' module (every export of one would be a
 * public server action) and it never imports EE code: the direct provider is
 * probed through ./enterprisePaymentsBridge. It never throws; every lookup that
 * fails leaves collection unassigned, and conflicting collection state refuses a
 * verified direct charge.
 *
 * PRECEDENCE (first match wins)
 *  1. Ineligible invoice (draft, paid, cancelled, credit note, nothing due,
 *     not finalized) -> `none`. Skipped for `purpose: 'autopay'`, whose callers
 *     own that gate (EE `shouldScheduleAutopay`).
 *  2. A delegation row exists (`algapay_invoice_delegations`, unique per
 *     tenant+invoice, so the owner is pinned):
 *       a. an initial credit hold blocks direct collection. Recovery records
 *          the winning provider before making any amount collectible;
 *       b. a repayment hold, or the manual request that released it, is
 *          manual-only: `autopay` gets `none` (conflict) and every other purpose
 *          `algapay`. It outranks a mandate, outstanding direct activity, a
 *          pending collection and an earlier credit release to direct;
 *       c. a release to direct or an outstanding direct attempt/session
 *          pins direct. An enabled mandate alone pins only legacy delegations;
 *       d. otherwise `algapay`.
 *  3. Check / bank-transfer snapshot -> `offline` (ignored for `purpose: 'autopay'`:
 *     today's auto-pay is driven by enrollment alone).
 *  4. EE build with an enabled, configured provider -> `direct`.
 *  5. Anything else (CE, no provider, provider unconnected) -> `none`.
 *
 * With no delegation rows this equals the logic the call sites had before.
 */

import logger from '@alga-psa/core/logger';
import { isOfflinePaymentMethod } from '@alga-psa/shared/billingClients/paymentPreferences';
import { getConnection, tenantDb, algapayTables, type AlgapayDelegationCoordinationStateJson, type DirectAutopayEnrollmentBinding } from '@alga-psa/db';
import { isEnterpriseBuild, loadEnterprisePaymentsModule } from './enterprisePaymentsBridge';
import { computeVerifiedAlgaPayBalance, isAlgaPayPaymentPending, verifyDirectDelegatedCollection } from './algapay/hostedLinkResolver';
import { hasAlgaPayExternalRefundHold } from './algapay/externalRefundHold';
import { eeTableExists, hasUnreconciledStripeRefund, hasUnresolvedDirectCollection } from './directCollectionState';
import { listOutstandingInvoicePaymentLinks } from './accountingSync/invoiceTerminalStatusHandlers';

export type InvoiceCollectionOwner = 'offline' | 'direct' | 'algapay' | 'none';

export interface CollectionOwnerInvoiceFields {
  invoice_id: string;
  status?: string | null;
  finalized_at?: unknown | null;
  invoice_type?: string | null;
  total_amount?: number | null;
  credit_applied?: number | null;
  payment_method?: string | null;
}

export interface InvoiceCollectionOwnerResolution {
  owner: InvoiceCollectionOwner;
  reason:
    | 'not-eligible'
    | 'pinned-direct'
    | 'delegated'
    | 'credit-held'
    | 'collection-pending'
    | 'offline-method'
    | 'direct-provider'
    | 'direct-assumed'
    | 'no-provider'
    | 'provider-error'
    | 'algapay-collection-conflict';
  /** Present when direct collection was verified against a delegation. */
  verifiedBalanceDue?: number;
  /** The EE payment service, present only when the provider was probed and the owner is `direct`. */
  paymentService?: any;
  /** Set (owner `none`) when a lookup or provider probe fails. */
  providerError?: unknown;
  creditRelease?: DirectCreditRelease;
  /** Durable history used by Stripe recovery regardless of current flag state. */
  initialCreditResolved?: true;
}

interface DirectCreditRelease {
  owner: 'direct';
  enrollment?: DirectAutopayEnrollmentBinding;
  legacyMandate?: true;
}

/** A repayment hold, or its released manual request: nothing may be charged automatically. */
interface ManualOnlyCollection {
  manualOnly: true;
  initialCreditResolved?: true;
}

export interface CollectionOwnerDeps {
  /** Distinguishes unresolved credit, committed release, and legacy precedence. */
  getDelegationCollectionState(
    tenantId: string, invoiceId: string, knex?: unknown,
  ): Promise<'held' | 'algapay' | 'legacy' | 'resolved-withdrawn' | 'collection-pending-after-credit'
    | DirectCreditRelease | ManualOnlyCollection | undefined>;
  /** Is a direct attempt/session already outstanding for this invoice? */
  /** `activeLinksOnly` ignores unfinished Checkout claims, counting only reusable links. */
  hasOutstandingDirect(tenantId: string, invoiceId: string, knex?: unknown, activeLinksOnly?: boolean): Promise<boolean>;
  /** Does an enabled direct auto-pay mandate (billing_profile_autopay) exist for the invoice's profile? */
  hasDirectMandate(tenantId: string, invoiceId: string, knex?: unknown): Promise<boolean>;
  /** Does an active AlgaPay profile autopay authorization exist for the invoice's profile? */
  hasAlgaPayAutopayAuthorization?(tenantId: string, invoiceId: string, knex?: unknown): Promise<boolean>;
  /** The EE payment service for the tenant, or null (CE / unavailable). May throw. */
  getPaymentService(tenantId: string): Promise<any | null>;
  isEnterpriseBuild(): boolean;
}

export interface ResolveInvoiceCollectionOwnerInput {
  tenantId: string;
  invoiceId: string;
  /** Fields for the eligibility / offline decision. Omit when only the delegation guard matters. */
  invoice?: CollectionOwnerInvoiceFields | null;
  /**
   * `checkout` (default): links and Checkout sessions.
   * `autopay`: the saved-card scheduler; no eligibility, offline or provider probe.
   */
  purpose?: 'checkout' | 'autopay';
  /**
   * The caller will probe/create through the provider itself (e.g. the `/pay`
   * route), so do not probe it here; resolves `direct` when nothing else claims
   * the invoice.
   */
  skipProviderProbe?: boolean;
  /** Optional connection (e.g. the finalize knex). Falls back to the shared connection. */
  knex?: unknown;
  /**
   * The AlgaPay-flag verification: verify collectible state before a direct
   * charge, hold replaced Checkout links and check the current ledger balance.
   * Ownership read errors refuse collection whether or not this is set.
   */
  failClosedOnDirectLookupError?: boolean;
  /** Verify a direct Checkout against delegated and outstanding state, including during rollback. */
  verifyDelegatedCheckout?: boolean;
  /** Allow the payment entry point to reconcile a direct Checkout before creating another one. */
  allowDirectCheckoutRecovery?: boolean;
  /** Verify a direct saved-card charge. An executing attempt may exclude itself. */
  directAutopay?: { attemptId?: string };
  deps?: Partial<CollectionOwnerDeps>;
}

function isEligible(invoice: CollectionOwnerInvoiceFields): boolean {
  if (!invoice.finalized_at) return false;
  const status = (invoice.status ?? '').toLowerCase();
  if (status === 'draft' || status === 'paid' || status === 'cancelled') return false;
  if (invoice.invoice_type === 'credit_note') return false;
  const amountDue = Number(invoice.total_amount ?? 0) - Number(invoice.credit_applied ?? 0);
  return Number.isFinite(amountDue) && amountDue > 0;
}

async function connectionFor(knex?: unknown): Promise<any> {
  return typeof knex === 'function' ? knex : getConnection();
}

function isMissingRelationError(error: unknown, expectedTable?: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  const message = (error as { message?: unknown }).message;
  const relation = typeof message === 'string'
    ? /relation\s+"([^"]+)"\s+does not exist/i.exec(message)?.[1]
    : undefined;
  if (expectedTable) return relation === expectedTable || relation === `public.${expectedTable}`;
  return code === '42P01' || Boolean(relation);
}

async function findDirectMandate(
  tenantId: string, invoiceId: string, knex?: unknown, captureEnrollment = false,
): Promise<{
  billing_profile_id: string;
  payment_method_id?: string | null;
  authorized_at_epoch?: string | null;
} | undefined> {
  const conn = await connectionFor(knex);
  if (!(await eeTableExists(conn, 'billing_profile_autopay'))) return undefined;
  try {
    const db = tenantDb(conn, tenantId);
    const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).first('billing_profile_id', 'client_id');
    let profileId = invoice?.billing_profile_id ?? null;
    if (!profileId && invoice?.client_id) {
      const profile = await db.table('client_billing_profiles')
        .where({ client_id: invoice.client_id, is_default: true }).first('billing_profile_id');
      profileId = profile?.billing_profile_id ?? null;
    }
    if (!profileId) return undefined;

    const mandate = db.table('billing_profile_autopay')
      .where({ billing_profile_id: profileId, is_enabled: true });
    if (captureEnrollment) {
      return await mandate.forUpdate().first(
        'billing_profile_id', 'payment_method_id',
        conn.raw('extract(epoch from authorized_at)::text as authorized_at_epoch'),
      );
    }
    return await mandate.first('billing_profile_id');
  } catch (error) {
    if (isMissingRelationError(error)) return undefined;
    throw error;
  }
}

const defaultDeps: CollectionOwnerDeps = {
  async getDelegationCollectionState(tenantId, invoiceId, knex) {
    const db = tenantDb(await connectionFor(knex), tenantId);
    const held = db.table('algapay_command_outbox as c')
      .whereRaw('?? = ??', ['c.tenant', 'd.tenant'])
      .whereRaw('?? = ??', ['c.delegation_id', 'd.delegation_id'])
      .whereRaw('?? = ??', ['c.connection_id', 'd.connection_id'])
      .where({ 'c.status': 'held_for_credit' })
      .select('c.command_id')
      .limit(1);
    // The hold and the committed ownership decision must come from the same
    // snapshot. A concurrent reader can see either side of recovery safely.
    const row = await db.table('algapay_invoice_delegations as d')
      .where({ 'd.invoice_id': invoiceId })
      .first<{
        state: string;
        coordination_state: AlgapayDelegationCoordinationStateJson | null;
        initial_credit_hold: string | null;
        connection_id: string;
        delegation_id: string;
      }>('d.state', 'd.coordination_state', 'd.connection_id', 'd.delegation_id', held.as('initial_credit_hold'));

    if (!row) return undefined;
    if (row.initial_credit_hold) return 'held';
    const creditHistory = Boolean(row.coordination_state?.initial_credit_resolved
      || row.coordination_state?.initial_credit_released_to_direct);
    // Before any pending or released-to-direct state: a reopened repayment must not be debited again.
    if (row.coordination_state?.repayment_hold_adjustment_id || row.coordination_state?.repayment_manual_request_revision) {
      return { manualOnly: true, ...(creditHistory && { initialCreditResolved: true as const }) };
    }
    if (creditHistory) {
      if (isAlgaPayPaymentPending(row)) return 'collection-pending-after-credit';
      const reservation = await db.table('algapay_attempt_reservations')
        .where({ connection_id: row.connection_id, delegation_id: row.delegation_id })
        .whereIn('status', ['reserved', 'confirmed'])
        .first('reservation_id');
      if (reservation) return 'collection-pending-after-credit';
    }
    if (row.coordination_state?.initial_credit_released_to_direct) {
      return {
        owner: 'direct',
        enrollment: row.coordination_state.initial_credit_direct_enrollment,
        legacyMandate: row.coordination_state.initial_credit_released_to_direct_autopay,
      };
    }
    if (row.coordination_state?.initial_credit_resolved) {
      return row.state === 'withdrawn' ? 'resolved-withdrawn' : 'algapay';
    }
    return 'legacy';
  },
  async hasOutstandingDirect(tenantId, invoiceId, knex, activeLinksOnly) {
    const conn = await connectionFor(knex);
    const db = tenantDb(conn, tenantId);
    if (await eeTableExists(conn, 'invoice_autopay_attempts')) {
      try {
        const attempt = await db.table('invoice_autopay_attempts')
          .where({ invoice_id: invoiceId }).whereIn('status', ['scheduled', 'processing']).first('attempt_id');
        if (attempt) return true;
      } catch (error) {
        if (!isMissingRelationError(error)) throw error;
      }
    }
    if (await eeTableExists(conn, 'invoice_payment_links')) {
      try {
        const link = activeLinksOnly
          ? await db.table('invoice_payment_links').where({ invoice_id: invoiceId, status: 'active' }).first('link_id')
          : await listOutstandingInvoicePaymentLinks(conn, tenantId, invoiceId).first('link.link_id');
        if (link) return true;
      } catch (error) {
        if (!isMissingRelationError(error, 'invoice_payment_links')) throw error;
      }
    }
    return false;
  },
  async hasDirectMandate(tenantId, invoiceId, knex) {
    return !!(await findDirectMandate(tenantId, invoiceId, knex));
  },
  async hasAlgaPayAutopayAuthorization(tenantId, invoiceId, knex) {
    const conn = await connectionFor(knex);
    if (!(await eeTableExists(conn, 'algapay_billing_profile_authorizations'))) {
      return false;
    }
    try {
      const db = tenantDb(conn, tenantId);
      const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).first('billing_profile_id', 'client_id');
      let profileId = invoice?.billing_profile_id ?? null;
      if (!profileId && invoice?.client_id) {
        const def = await db.table('client_billing_profiles')
          .where({ client_id: invoice.client_id, is_default: true }).first('billing_profile_id');
        profileId = def?.billing_profile_id ?? null;
      }
      if (!profileId) return false;
      const authz = await algapayTables(conn, tenantId)
        .billingProfileAuthorizations()
        .where({ billing_profile_id: profileId, consent_status: 'active' })
        .first('billing_profile_id');
      return !!authz;
    } catch (error) {
      if (isMissingRelationError(error)) return false;
      throw error;
    }
  },
  async getPaymentService(tenantId) {
    // Same service the call sites used before: PaymentService.create via the EE bridge.
    const mod = await loadEnterprisePaymentsModule();
    if (!mod?.PaymentService) return null;
    return mod.PaymentService.create(tenantId);
  },
  isEnterpriseBuild,
};

/** Capture the winning mandate under lock while preserving outstanding direct precedence. */
export async function getDirectCollectionPin(
  tenantId: string,
  invoiceId: string,
  knex: unknown,
): Promise<{ enrollment?: DirectAutopayEnrollmentBinding } | undefined> {
  const outstanding = await defaultDeps.hasOutstandingDirect(tenantId, invoiceId, knex);
  const mandate = await findDirectMandate(tenantId, invoiceId, knex, true);
  if (!mandate) return outstanding ? {} : undefined;
  if (!mandate.authorized_at_epoch || !mandate.payment_method_id) return {};
  return {
    enrollment: {
      billing_profile_id: mandate.billing_profile_id,
      payment_method_id: mandate.payment_method_id,
      authorized_at_epoch: mandate.authorized_at_epoch,
    },
  };
}

async function probeDirectProvider(
  deps: CollectionOwnerDeps,
  tenantId: string,
  reason: 'direct-provider' | 'pinned-direct',
): Promise<InvoiceCollectionOwnerResolution> {
  try {
    const paymentService = await deps.getPaymentService(tenantId);
    if (paymentService && (await paymentService.hasEnabledProvider())) {
      return { owner: 'direct', reason, paymentService };
    }
    return { owner: 'none', reason: 'no-provider' };
  } catch (error) {
    return { owner: 'none', reason: 'provider-error', providerError: error };
  }
}

/** Under verification, a stale invoice row must not admit a settled or void invoice. */
async function currentBalanceRefusal(
  tenantId: string, invoice?: CollectionOwnerInvoiceFields | null, knex?: unknown,
): Promise<InvoiceCollectionOwnerResolution | undefined> {
  if (!invoice) return undefined;
  const conn = await connectionFor(knex);
  const payments = await tenantDb(conn, tenantId).table('invoice_payments')
    .where({ invoice_id: invoice.invoice_id }).sum('amount as total').first();
  const balance = computeVerifiedAlgaPayBalance({
    total_amount: invoice.total_amount,
    credit_applied: invoice.credit_applied,
  }, payments?.total);
  if (balance === null || invoice.status?.toLowerCase() === 'void') {
    return { owner: 'none', reason: 'algapay-collection-conflict' };
  }
  return balance <= 0 ? { owner: 'none', reason: 'not-eligible' } : undefined;
}

export async function resolveInvoiceCollectionOwner(
  input: ResolveInvoiceCollectionOwnerInput,
): Promise<InvoiceCollectionOwnerResolution> {
  const { tenantId, invoiceId, invoice, knex } = input;
  const purpose = input.purpose ?? 'checkout';
  const deps: CollectionOwnerDeps = { ...defaultDeps, ...input.deps };
  const autopay = purpose === 'autopay';

  try {
    if (!autopay && invoice && !isEligible(invoice)) return { owner: 'none', reason: 'not-eligible' };

    // Even after flag rollback, a committed hold can exist. Only a successful
    // lookup can establish that the invoice has no delegation.
    const delegation = await deps.getDelegationCollectionState(tenantId, invoiceId, knex);
    if (delegation === 'held') return { owner: 'algapay', reason: 'credit-held' };
    if (typeof delegation === 'object' && 'manualOnly' in delegation) {
      const history = delegation.initialCreditResolved ? { initialCreditResolved: true as const } : {};
      return autopay
        ? { owner: 'none', reason: 'algapay-collection-conflict', ...history }
        : { owner: 'algapay', reason: 'delegated', ...history };
    }
    // A held external refund leaves AlgaPay as owner, even over a direct pin:
    // no direct path may take the restored amount, and the hosted path refuses it.
    if (delegation && await hasAlgaPayExternalRefundHold(await connectionFor(knex), tenantId, invoiceId)) {
      return {
        owner: 'algapay', reason: 'delegated',
        ...(delegation !== 'legacy' && { initialCreditResolved: true as const }),
      };
    }
    if (delegation === 'collection-pending-after-credit') {
      // Confirmation dispatch rechecks ownership of its own reservation.
      // Leave it with AlgaPay unless there is outstanding direct activity.
      if (await deps.hasOutstandingDirect(tenantId, invoiceId, knex)) {
        return { owner: 'none', reason: 'collection-pending', initialCreditResolved: true };
      }
      return { owner: 'algapay', reason: 'delegated', initialCreditResolved: true };
    }
    const failClosed = input.failClosedOnDirectLookupError === true;
    const guardDirect = (failClosed || input.verifyDelegatedCheckout === true) && (!autopay || !!input.directAutopay);
    const unresolvedDirect = async (options: Parameters<typeof hasUnresolvedDirectCollection>[3]) =>
      hasUnresolvedDirectCollection(await connectionFor(knex), tenantId, invoiceId, {
        ownAttemptId: input.directAutopay?.attemptId, ...options,
      });
    if (delegation) {
      const history = delegation === 'legacy' ? {} : { initialCreditResolved: true as const };
      const conflict = { owner: 'none' as const, reason: 'algapay-collection-conflict' as const, ...history };
      if (failClosed && autopay && !input.directAutopay &&
          await hasUnreconciledStripeRefund(await connectionFor(knex), tenantId, invoiceId)) {
        return conflict;
      }
      const delegatedRecovery = input.allowDirectCheckoutRecovery;
      if (typeof delegation === 'object') {
        // Recovery withdrew the delegation, so verify it as a direct invoice.
        if (guardDirect && await unresolvedDirect({ allowDirectCheckoutRecovery: delegatedRecovery })) return conflict;
        const settled = failClosed && !autopay && await currentBalanceRefusal(tenantId, invoice, knex);
        if (settled) return { ...settled, ...history };
        const result = autopay || input.skipProviderProbe
          ? { owner: 'direct' as const, reason: 'pinned-direct' as const }
          : await probeDirectProvider(deps, tenantId, 'pinned-direct');
        return { ...result, creditRelease: delegation, ...history };
      }
      const legacy = delegation === 'legacy' || delegation === 'resolved-withdrawn';
      // Without credit-recovery history an unfinished claim moves a delegated
      // invoice to direct collection only for callers that verify it strictly.
      let outstanding = await deps.hasOutstandingDirect(tenantId, invoiceId, knex);
      if (outstanding && delegation === 'legacy' && !failClosed) {
        outstanding = await deps.hasOutstandingDirect(tenantId, invoiceId, knex, true);
      }
      const pinnedDirect = outstanding
        || (legacy && await deps.hasDirectMandate(tenantId, invoiceId, knex));
      if (!pinnedDirect) return { owner: 'algapay', reason: 'delegated', ...history };
      let verified: { verifiedBalanceDue?: number } = {};
      if (guardDirect) {
        if (delegation === 'resolved-withdrawn') {
          if (await unresolvedDirect({ allowDirectCheckoutRecovery: delegatedRecovery })) return conflict;
          const settled = failClosed && !autopay && await currentBalanceRefusal(tenantId, invoice, knex);
          if (settled) return { ...settled, ...history };
        } else {
          const balance = await verifyDirectDelegatedCollection(await connectionFor(knex), tenantId, invoiceId, {
            ownAttemptId: input.directAutopay?.attemptId,
            allowDirectCheckoutRecovery: delegatedRecovery,
          });
          if (balance === null) return conflict;
          verified = { verifiedBalanceDue: balance };
        }
      }
      const result = autopay || input.skipProviderProbe
        ? { owner: 'direct' as const, reason: 'pinned-direct' as const }
        : await probeDirectProvider(deps, tenantId, 'pinned-direct');
      return { ...result, ...(result.owner === 'direct' ? verified : {}), ...history };
    }

    if (guardDirect && await unresolvedDirect({
      allowDirectCheckoutRecovery: input.allowDirectCheckoutRecovery, includeReplaced: failClosed,
    })) {
      return { owner: 'none', reason: 'algapay-collection-conflict' };
    }

    if (autopay) {
      if (await deps.hasAlgaPayAutopayAuthorization?.(tenantId, invoiceId, knex)) {
        const pinnedDirect = (await deps.hasOutstandingDirect(tenantId, invoiceId, knex))
          || (await deps.hasDirectMandate(tenantId, invoiceId, knex));
        if (!pinnedDirect) return { owner: 'algapay', reason: 'delegated' };
        return { owner: 'direct', reason: 'pinned-direct' };
      }
      return { owner: deps.isEnterpriseBuild() ? 'direct' : 'none', reason: 'direct-assumed' };
    }

    if (isOfflinePaymentMethod(invoice?.payment_method)) return { owner: 'offline', reason: 'offline-method' };

    if (failClosed) {
      const settled = await currentBalanceRefusal(tenantId, invoice, knex);
      if (settled) return settled;
    }

    if (input.skipProviderProbe) return { owner: 'direct', reason: 'direct-assumed' };

    return await probeDirectProvider(deps, tenantId, 'direct-provider');
  } catch (error) {
    logger.error('[billing/invoiceCollectionOwner] Unable to establish invoice collection ownership', { tenantId, invoiceId, error });
    return { owner: 'none', reason: 'provider-error', providerError: error };
  }
}

export function ownerPermitsDirectAutopay(
  { owner, reason }: Pick<InvoiceCollectionOwnerResolution, 'owner' | 'reason'>,
): boolean {
  // `none` also reports failed lookups, holds and conflicts. Only an ordinary
  // invoice on a process without an edition (`direct-assumed`) stays direct.
  return owner === 'direct' || reason === 'direct-assumed';
}
