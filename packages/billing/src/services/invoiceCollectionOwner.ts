/**
 * Who collects a given invoice: exactly one of `offline`, `direct`, `algapay`, `none`.
 *
 * Shared and CE-safe. NOT a 'use server' module (every export of one would be a
 * public server action) and it never imports EE code: the direct provider is
 * probed through ./enterprisePaymentsBridge. It never throws; every lookup that
 * fails degrades to "no delegation / no provider".
 *
 * PRECEDENCE (first match wins)
 *  1. Ineligible invoice (draft, paid, cancelled, credit note, nothing due,
 *     not finalized) -> `none`. Skipped for `purpose: 'autopay'`, whose callers
 *     own that gate (EE `shouldScheduleAutopay`).
 *  2. A delegation row exists (`algapay_invoice_delegations`, unique per
 *     tenant+invoice, so the owner is pinned):
 *       a. a held initial publication keeps the invoice `algapay` until credit
 *          resolves, including if a direct mandate was enrolled after finalization;
 *       b. an outstanding direct attempt (`invoice_autopay_attempts` in
 *          `scheduled`/`processing`), an active `invoice_payment_links`
 *          session, or an existing enabled direct auto-pay mandate
 *          (`billing_profile_autopay.is_enabled` for the invoice's billing
 *          profile, else the client's default profile) keeps the invoice
 *          `direct`; a delegation never overrides it. The mandate lookup fails
 *          soft to "no mandate" (the table is EE-only);
 *       c. otherwise `algapay`.
 *  3. Check / bank-transfer snapshot -> `offline` (ignored for `purpose: 'autopay'`:
 *     today's auto-pay is driven by enrollment alone).
 *  4. EE build with an enabled, configured provider -> `direct`.
 *  5. Anything else (CE, no provider, provider unconnected) -> `none`.
 *
 * With no delegation rows this equals the logic the call sites had before.
 * Nothing in this slice creates delegation rows.
 */

import logger from '@alga-psa/core/logger';
import { isOfflinePaymentMethod } from '@alga-psa/shared/billingClients/paymentPreferences';
import { getConnection, tenantDb, algapayTables } from '@alga-psa/db';
import { isEnterpriseBuild, loadEnterprisePaymentsModule } from './enterprisePaymentsBridge';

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
    | 'offline-method'
    | 'direct-provider'
    | 'direct-assumed'
    | 'no-provider'
    | 'provider-error';
  /** The EE payment service, present only when the provider was probed and the owner is `direct`. */
  paymentService?: any;
  /** Set (owner `none`) when the EE payment service failed to initialise or probe. */
  providerError?: unknown;
}

export interface CollectionOwnerDeps {
  /** Does a delegation row exist for this invoice? */
  hasDelegation(tenantId: string, invoiceId: string, knex?: unknown): Promise<boolean>;
  /** Has the delegation accepted initial credit work that is still outstanding? */
  hasInitialCreditHold(tenantId: string, invoiceId: string, knex?: unknown): Promise<boolean>;
  /** Is a direct attempt/session already outstanding for this invoice? */
  hasOutstandingDirect(tenantId: string, invoiceId: string, knex?: unknown): Promise<boolean>;
  /** Does an enabled direct auto-pay mandate (billing_profile_autopay) exist for the invoice's profile? Fails soft. */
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
   * When true (used by S10 automatic debit confirmation gating), any unexpected DB error
   * during direct-mandate or outstanding-direct lookups fails closed (`owner: 'none'`)
   * rather than degrading to `'algapay'`. Missing EE tables on CE still resolve cleanly
   * to "no direct mandate / no outstanding direct" without aborting an active transaction.
   */
  failClosedOnDirectLookupError?: boolean;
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

function isMissingRelationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === '42P01') return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && /relation\s+"[^"]+"\s+does not exist/i.test(message);
}

/**
 * Checks whether an EE-only table exists on `conn` via `to_regclass` before querying it.
 *
 * Inside an active PostgreSQL `Knex.Transaction`, querying a missing EE table puts the
 * transaction into `25P02` (aborted) even if JS catches `42P01`. Checking `to_regclass`
 * avoids aborting CE transactions while keeping unit-test stubs without `.raw` working.
 */
async function eeTableExists(conn: any, tableName: string): Promise<boolean> {
  if (!conn || typeof conn.raw !== 'function') {
    return true;
  }
  const result = await conn.raw(
    'SELECT to_regclass(?) IS NOT NULL AS exists',
    [`public.${tableName}`],
  );
  const row = result?.rows?.[0] ?? (Array.isArray(result) ? result[0] : null);
  return Boolean(row?.exists);
}

const defaultDeps: CollectionOwnerDeps = {
  async hasDelegation(tenantId, invoiceId, knex) {
    const conn = await connectionFor(knex);
    const row = await algapayTables(conn, tenantId).invoiceDelegations().where({ invoice_id: invoiceId }).first('delegation_id');
    return !!row;
  },
  async hasInitialCreditHold(tenantId, invoiceId, knex) {
    const tables = algapayTables(await connectionFor(knex), tenantId);
    const delegation = tables.invoiceDelegations().where({ invoice_id: invoiceId }).select('delegation_id');
    const held = await tables.commandOutbox()
      .whereIn('delegation_id', delegation)
      .where({ status: 'held_for_credit' })
      .first('command_id');
    return Boolean(held);
  },
  async hasOutstandingDirect(tenantId, invoiceId, knex) {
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
        const link = await db.table('invoice_payment_links')
          .where({ invoice_id: invoiceId, status: 'active' }).first('link_id');
        if (link) return true;
      } catch (error) {
        if (!isMissingRelationError(error)) throw error;
      }
    }
    return false;
  },
  async hasDirectMandate(tenantId, invoiceId, knex) {
    // Mirrors EE AutopayService.prepareInvoiceAutopay's profile lookup. Enrollment alone
    // pins direct; chargeability is the EE scheduler's call. The table is EE-only, so a
    // missing table on CE cleanly resolves to "no mandate" without aborting a transaction.
    const conn = await connectionFor(knex);
    if (!(await eeTableExists(conn, 'billing_profile_autopay'))) {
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
      const mandate = await db.table('billing_profile_autopay')
        .where({ billing_profile_id: profileId, is_enabled: true }).first('billing_profile_id');
      return !!mandate;
    } catch (error) {
      if (isMissingRelationError(error)) {
        logger.debug('[billing/invoiceCollectionOwner] mandate table unavailable (CE); treating as none', { tenantId, invoiceId, error });
        return false;
      }
      throw error;
    }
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

export async function resolveInvoiceCollectionOwner(
  input: ResolveInvoiceCollectionOwnerInput,
): Promise<InvoiceCollectionOwnerResolution> {
  const { tenantId, invoiceId, invoice, knex } = input;
  const purpose = input.purpose ?? 'checkout';
  const deps: CollectionOwnerDeps = { ...defaultDeps, ...input.deps };
  const autopay = purpose === 'autopay';
  const failClosed = input.failClosedOnDirectLookupError === true;

  try {
    if (!autopay && invoice && !isEligible(invoice)) return { owner: 'none', reason: 'not-eligible' };

    let delegated = false;
    try {
      delegated = await deps.hasDelegation(tenantId, invoiceId, knex);
    } catch (error) {
      if (failClosed) {
        logger.warn('[billing/invoiceCollectionOwner] delegation lookup failed under fail-closed mode', { tenantId, invoiceId, error });
        return { owner: 'none', reason: 'provider-error', providerError: error };
      }
      // Unreadable delegation state must not change today's behavior.
      logger.warn('[billing/invoiceCollectionOwner] delegation lookup unavailable; treating as none', { tenantId, invoiceId, error });
    }
    if (delegated) {
      let pinnedDirect = false;
      try {
        pinnedDirect = await deps.hasOutstandingDirect(tenantId, invoiceId, knex);
      } catch (error) {
        logger.warn('[billing/invoiceCollectionOwner] direct-attempt lookup failed', { tenantId, invoiceId, error });
        if (failClosed) {
          return { owner: 'none', reason: 'provider-error', providerError: error };
        }
      }
      if (!pinnedDirect) {
        try {
          pinnedDirect = await deps.hasDirectMandate(tenantId, invoiceId, knex);
        } catch (error) {
          logger.warn('[billing/invoiceCollectionOwner] direct-mandate lookup failed', { tenantId, invoiceId, error });
          if (failClosed) {
            return { owner: 'none', reason: 'provider-error', providerError: error };
          }
        }
      }
      if (!pinnedDirect) return { owner: 'algapay', reason: 'delegated' };
      try {
        if (await deps.hasInitialCreditHold(tenantId, invoiceId, knex)) {
          return { owner: 'algapay', reason: 'delegated' };
        }
      } catch (error) {
        logger.warn('[billing/invoiceCollectionOwner] initial credit hold lookup failed', { tenantId, invoiceId, error });
        if (failClosed) return { owner: 'none', reason: 'provider-error', providerError: error };
        return { owner: 'algapay', reason: 'delegated' };
      }
      // Pinned to direct: callers that build links need the provider service,
      // so probe it exactly as an undelegated direct invoice would be.
      if (autopay || input.skipProviderProbe) return { owner: 'direct', reason: 'pinned-direct' };
      return probeDirectProvider(deps, tenantId, 'pinned-direct');
    }

    if (autopay) {
      let hasAlgaPayAuthz = false;
      if (deps.hasAlgaPayAutopayAuthorization) {
        try {
          hasAlgaPayAuthz = await deps.hasAlgaPayAutopayAuthorization(tenantId, invoiceId, knex);
        } catch (error) {
          logger.warn('[billing/invoiceCollectionOwner] algapay-authorization lookup failed', { tenantId, invoiceId, error });
        }
      }
      if (hasAlgaPayAuthz) {
        let pinnedDirect = false;
        try {
          pinnedDirect =
            (await deps.hasOutstandingDirect(tenantId, invoiceId, knex)) ||
            (await deps.hasDirectMandate(tenantId, invoiceId, knex));
        } catch (error) {
          logger.warn('[billing/invoiceCollectionOwner] direct-mandate lookup failed alongside algapay authz', { tenantId, invoiceId, error });
        }
        if (!pinnedDirect) return { owner: 'algapay', reason: 'delegated' };
        return { owner: 'direct', reason: 'pinned-direct' };
      }
      return { owner: deps.isEnterpriseBuild() ? 'direct' : 'none', reason: 'direct-assumed' };
    }

    if (isOfflinePaymentMethod(invoice?.payment_method)) return { owner: 'offline', reason: 'offline-method' };

    if (input.skipProviderProbe) return { owner: 'direct', reason: 'direct-assumed' };

    return probeDirectProvider(deps, tenantId, 'direct-provider');
  } catch (error) {
    logger.error('[billing/invoiceCollectionOwner] unexpected failure; resolving none', { tenantId, invoiceId, error });
    return { owner: 'none', reason: 'provider-error', providerError: error };
  }
}

/**
 * The direct auto-pay scheduler may run only when no other collector owns the
 * invoice. `none` is allowed: for `purpose: 'autopay'` it means "CE / no
 * delegation", and the EE service itself decides whether anything is scheduled.
 */
export function ownerPermitsDirectAutopay(owner: InvoiceCollectionOwner): boolean {
  return owner === 'direct' || owner === 'none';
}
