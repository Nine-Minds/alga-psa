import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import {
  algapayTables,
  tenantDb,
  withTransaction,
  type AlgapayBillingProfileAuthorizationRow,
  type AlgapayConnectionRow,
  type AlgapayInvoiceCapApprovalRow,
  type AlgapayInvoiceDelegationRow,
  type AlgapayMerchantMappingRow,
} from '@alga-psa/db';
import {
  ALGAPAY_DEFAULT_ADVANCE_NOTICE_DAYS,
  ALGAPAY_DEFAULT_SCHEDULE_TIMING,
  computeAlgaPayScheduledAttemptAt,
  evaluateAlgaPayApprovalCap,
  type AlgaPayAutopayScheduleTiming,
  type PayerSessionPurpose,
  type PaymentMethodType,
  type UpdateAlgaPayAutopayPolicyInput,
} from '@alga-psa/shared/lib/algapay';
import {
  ALGAPAY_OPERATION_AUTHORIZATION_REVOKE,
  buildAlgaPayAuthorizationRevokeIdempotencyKey,
} from './authorizationHandlers';
import {
  isAlgaPayConfigured,
  loadAlgaPayServerConfig,
  type AlgaPayServerConfig,
} from './connectionConfig';
import { deriveAlgaPayInitiatorRef } from './delegationMutationGuard';
import { computeVerifiedAlgaPayBalance, hasLiveAlgaPayReservation, verifyAlgaPayCollection } from './hostedLinkResolver';
import { hasAlgaPayExternalRefundHold } from './externalRefundHold';
import { hasUnresolvedDirectCollection } from '../directCollectionState';
import { AlgaPayPublishGate } from './publishGate';
import { deriveAlgaPayCustomerRef, isAlgaPayCollectibleInvoice, isValidAlgaPayHostedUrl } from './publishPolicy';
import { createServerAlgaPayPublishGate } from './serverFactory';
import { createKnexAlgaPaySyncTx } from './syncStore';
import { isAlgaPayConnectionUsable } from './types';

/**
 * Shared CE + EE domain service for AlgaPay payer saved-method, profile-scoped
 * autopay controls, and per-invoice above-cap payer approvals (plan pl-9b55ce36,
 * slice S13, feature F009).
 *
 * NOT a `'use server'` module: callers (withAuth-wrapped server actions) enforce
 * feature flags, tenant, client, billing-profile permissions, and RBAC before
 * invoking these methods. Zero `ee/` imports; EE direct-provider tables are probed
 * safely via `to_regclass`.
 */

export type AlgaPayPayerServiceErrorCode =
  | 'not_configured'
  | 'connection_unavailable'
  | 'profile_not_found'
  | 'direct_mandate_active'
  | 'invalid_state'
  | 'invoice_not_found'
  | 'invoice_not_eligible'
  | 'authorization_inactive'
  | 'cap_not_applicable';

export class AlgaPayPayerServiceError extends Error {
  constructor(
    readonly code: AlgaPayPayerServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AlgaPayPayerServiceError';
  }
}

export interface AlgaPayPayerProfileInput {
  billingProfileId: string;
  name: string;
  isDefault: boolean;
}

export interface AlgaPayPayerProfileView {
  billingProfileId: string;
  profileName: string;
  isDefault: boolean;
  hasDirectMandate: boolean;
  consentStatus: 'none' | 'pending' | 'active' | 'revoked';
  method: PaymentMethodType | null;
  maskedLabel: string | null;
  maxAmountMinor: number | null;
  currencyCode: string;
  scheduleTiming: AlgaPayAutopayScheduleTiming;
  advanceNoticeDays: number;
  nextAttemptAt: string | null;
  authorizedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  canManage: boolean;
  canAuthorizeAutopay: boolean;
}

export interface AlgaPayPayerOverviewResult {
  available: boolean;
  capabilities: {
    ach_debit: boolean;
    card: boolean;
    autopay: boolean;
  };
  defaultCurrency: string;
  profiles: AlgaPayPayerProfileView[];
}

export interface AlgaPayPayerSessionResult {
  sessionId: string;
  hostedUrl: string;
  expiresAt: string;
  purpose: PayerSessionPurpose;
}

export type AlgaPayPortalInvoiceContext =
  | { delegated: false; canPay: boolean; autopay: null }
  | AlgaPayDelegatedPortalInvoiceContext;

interface AlgaPayDelegatedPortalInvoiceContext {
  delegated: true;
  canPay: boolean;
  invoiceId: string;
  hostedUrlReady: boolean;
  hostedUrlPending: boolean;
  delegationState: string;
  revision: number;
  balanceDueMinor: number;
  currencyCode: string;
  autopay: {
    active: boolean;
    maskedLabel: string | null;
    method: PaymentMethodType | null;
    nextAttemptAt: string | null;
    exceedsCap: boolean;
    maxAmountMinor: number | null;
    capApproved: boolean;
    capApprovedAt: string | null;
  } | null;
}

const OPEN_DELEGATION_STATES = new Set(['pending', 'open', 'collection_pending', 'partially_paid']);
export async function hasDirectAutopayMandateForProfile(
  conn: Knex | Knex.Transaction,
  tenant: string,
  billingProfileId: string,
): Promise<boolean> {
  if (typeof conn.raw === 'function') {
    const reg = await conn.raw<{ rows?: Array<{ exists?: boolean }> }>(
      "SELECT to_regclass('public.billing_profile_autopay') IS NOT NULL AS exists",
    );
    if (!reg?.rows?.[0]?.exists) return false;
  }
  const row = await tenantDb(conn, tenant)
    .table('billing_profile_autopay')
    .where({ billing_profile_id: billingProfileId, is_enabled: true })
    .first('billing_profile_id');
  return Boolean(row);
}

async function listDirectMandateProfileIds(
  conn: Knex | Knex.Transaction,
  tenant: string,
  billingProfileIds: readonly string[],
): Promise<Set<string>> {
  if (billingProfileIds.length === 0) return new Set();
  if (typeof conn.raw === 'function') {
    const reg = await conn.raw<{ rows?: Array<{ exists?: boolean }> }>(
      "SELECT to_regclass('public.billing_profile_autopay') IS NOT NULL AS exists",
    );
    if (!reg?.rows?.[0]?.exists) return new Set();
  }
  const rows = (await tenantDb(conn, tenant)
    .table('billing_profile_autopay')
    .where({ is_enabled: true })
    .whereIn('billing_profile_id', [...billingProfileIds])
    .select('billing_profile_id')) as Array<{ billing_profile_id: string }>;
  return new Set(rows.map((r) => r.billing_profile_id));
}

async function resolveDefaultCurrencyCode(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connection: AlgapayConnectionRow | null,
): Promise<string> {
  const settings = (await tenantDb(conn, tenant)
    .table('default_billing_settings')
    .first('default_currency_code')) as { default_currency_code?: string | null } | undefined;
  const fromSettings = settings?.default_currency_code?.trim().toUpperCase();
  if (fromSettings && /^[A-Z]{3}$/.test(fromSettings)) return fromSettings;

  const merchantCurrencies = connection?.capabilities?.merchant?.supported_currencies;
  if (Array.isArray(merchantCurrencies) && merchantCurrencies.length > 0) {
    const first = String(merchantCurrencies[0]).trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(first)) return first;
  }
  return '';
}

export async function findActiveDefaultAlgaPayConnection(
  conn: Knex | Knex.Transaction,
  tenant: string,
): Promise<AlgapayConnectionRow | null> {
  const mapping = (await algapayTables(conn, tenant)
    .merchantMappings()
    .where({ is_default: true, status: 'active' })
    .first()) as AlgapayMerchantMappingRow | undefined;

  if (!mapping) {
    return null;
  }

  const byMapping = (await algapayTables(conn, tenant)
    .connections()
    .where({ connection_id: mapping.connection_id })
    .first()) as AlgapayConnectionRow | undefined;
  if (!byMapping || !isAlgaPayConnectionUsable(byMapping)) {
    return null;
  }
  if (
    byMapping.capabilities?.remote_revoke_pending ||
    byMapping.capabilities?.writer_fenced ||
    byMapping.capabilities?.transfer ||
    byMapping.capabilities?.sync?.repair_required === true
  ) {
    return null;
  }
  const connWriterGen = byMapping.capabilities?.writer_generation;
  if (typeof connWriterGen === 'number' && connWriterGen > mapping.writer_generation) {
    return null;
  }
  return byMapping;
}

async function computeEarliestNextAttemptForProfile(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  profile: Pick<AlgaPayPayerProfileInput, 'billingProfileId' | 'isDefault'>,
  authz: Pick<AlgapayBillingProfileAuthorizationRow, 'client_id' | 'consent_status' | 'schedule_timing' | 'advance_notice_days'>,
): Promise<Date | null> {
  if (authz.consent_status !== 'active') return null;

  const db = tenantDb(conn, tenant);
  const invoices = (await db
    .table('invoices')
    .where({ client_id: authz.client_id })
    .andWhere((query) => {
      query.where({ billing_profile_id: profile.billingProfileId });
      if (profile.isDefault) query.orWhereNull('billing_profile_id');
    })
    .whereNotNull('finalized_at')
    .select(
      'invoice_id',
      'status',
      'invoice_type',
      'payment_method',
      'finalized_at',
      'due_date',
      'total_amount',
      'credit_applied',
    )) as Array<{
    invoice_id: string;
    status: string | null;
    invoice_type: string | null;
    payment_method: string | null;
    finalized_at: Date | string | null;
    due_date: Date | string | null;
    total_amount: string | number | null;
    credit_applied: string | number | null;
  }>;
  if (invoices.length === 0) return null;

  const delegations = await algapayTables(conn, tenant)
    .invoiceDelegations()
    .where({ connection_id: connectionId })
    .whereIn('invoice_id', invoices.map((invoice) => invoice.invoice_id))
    .whereIn('state', [...OPEN_DELEGATION_STATES]);
  if (delegations.length === 0) return null;

  const delegationByInvoice = new Map(delegations.map((d) => [d.invoice_id, d]));

  let earliest: Date | null = null;
  for (const inv of invoices) {
    if (!inv.finalized_at || !isAlgaPayCollectibleInvoice(inv)) {
      continue;
    }
    const delegation = delegationByInvoice.get(inv.invoice_id);
    if (!delegation || (delegation.coordination_state?.repayment_hold_adjustment_id || delegation.coordination_state?.repayment_manual_request_revision)) continue;
    const paymentsRow = (await db
      .table('invoice_payments')
      .where({ invoice_id: inv.invoice_id })
      .sum('amount as total')
      .first()) as { total?: string | number | null } | undefined;
    const balanceDueMinor = computeVerifiedAlgaPayBalance(inv, paymentsRow?.total);
    if (balanceDueMinor === null || await verifyAlgaPayCollection(conn, tenant, delegation, balanceDueMinor)) continue;
    const scheduled = computeAlgaPayScheduledAttemptAt({
      scheduleTiming: authz.schedule_timing,
      advanceNoticeDays: authz.advance_notice_days,
      finalizedAt: inv.finalized_at,
      dueDate: inv.due_date,
    });
    if (!earliest || scheduled.getTime() < earliest.getTime()) {
      earliest = scheduled;
    }
  }
  return earliest;
}

function toProfileView(params: {
  profile: AlgaPayPayerProfileInput;
  authz: AlgapayBillingProfileAuthorizationRow | null;
  hasDirectMandate: boolean;
  defaultCurrency: string;
  connectionUsable: boolean;
  autopayCapable: boolean;
  nextAttemptAt?: Date | null;
}): AlgaPayPayerProfileView {
  const { profile, authz, hasDirectMandate, defaultCurrency, connectionUsable, autopayCapable } = params;
  const consentStatus = authz ? authz.consent_status : 'none';
  const currencyCode = authz?.currency_code?.trim().toUpperCase() || defaultCurrency;
  const maxAmountMinor =
    authz?.max_amount_minor !== null && authz?.max_amount_minor !== undefined
      ? Number(authz.max_amount_minor)
      : null;

  return {
    billingProfileId: profile.billingProfileId,
    profileName: profile.name,
    isDefault: profile.isDefault,
    hasDirectMandate,
    consentStatus,
    method: authz?.method ?? null,
    maskedLabel: authz?.masked_label ?? null,
    maxAmountMinor: maxAmountMinor !== null && Number.isFinite(maxAmountMinor) ? maxAmountMinor : null,
    currencyCode,
    scheduleTiming: authz?.schedule_timing ?? ALGAPAY_DEFAULT_SCHEDULE_TIMING,
    advanceNoticeDays: authz?.advance_notice_days ?? ALGAPAY_DEFAULT_ADVANCE_NOTICE_DAYS,
    nextAttemptAt: params.nextAttemptAt?.toISOString() ?? null,
    authorizedAt: authz?.authorized_at ? new Date(authz.authorized_at).toISOString() : null,
    revokedAt: authz?.revoked_at ? new Date(authz.revoked_at).toISOString() : null,
    revokedReason: authz?.revoked_reason ?? null,
    canManage: connectionUsable && !hasDirectMandate,
    canAuthorizeAutopay: connectionUsable && autopayCapable && !hasDirectMandate,
  };
}

export async function getAlgaPayPayerOverview(input: {
  knex: Knex | Knex.Transaction;
  tenant: string;
  profiles: readonly AlgaPayPayerProfileInput[];
}): Promise<AlgaPayPayerOverviewResult> {
  const { knex, tenant, profiles } = input;
  const connection = await findActiveDefaultAlgaPayConnection(knex, tenant);
  const enabledCaps = connection?.capabilities?.enabled ?? {};
  const capabilities = {
    ach_debit: enabledCaps.ach_debit === true,
    card: enabledCaps.card === true,
    autopay: enabledCaps.autopay === true,
  };
  const connectionUsable = Boolean(connection && (capabilities.ach_debit || capabilities.card));
  const defaultCurrency = await resolveDefaultCurrencyCode(knex, tenant, connection);

  if (profiles.length === 0) {
    return {
      available: connectionUsable,
      capabilities,
      defaultCurrency,
      profiles: [],
    };
  }

  const profileIds = profiles.map((p) => p.billingProfileId);
  const directMandates = await listDirectMandateProfileIds(knex, tenant, profileIds);

  const authzRows = connection
    ? ((await algapayTables(knex, tenant)
        .billingProfileAuthorizations()
        .where({ connection_id: connection.connection_id })
        .whereIn('billing_profile_id', profileIds)) as AlgapayBillingProfileAuthorizationRow[])
    : [];
  const authzByProfileId = new Map(authzRows.map((row) => [row.billing_profile_id, row]));

  const views = await Promise.all(profiles.map(async (profile) => {
    const authz = authzByProfileId.get(profile.billingProfileId) ?? null;
    const hasDirectMandate = directMandates.has(profile.billingProfileId);
    const nextAttemptAt = connection && connectionUsable && capabilities.autopay && authz && !hasDirectMandate
      ? await computeEarliestNextAttemptForProfile(
          knex, tenant, connection.connection_id, profile, authz,
        )
      : null;
    return toProfileView({
      profile,
      authz,
      hasDirectMandate,
      defaultCurrency,
      connectionUsable,
      autopayCapable: capabilities.autopay,
      nextAttemptAt,
    });
  }));

  return {
    available: connectionUsable,
    capabilities,
    defaultCurrency,
    profiles: views,
  };
}

export async function startAlgaPayPayerSession(input: {
  knex: Knex;
  tenant: string;
  clientId: string;
  billingProfileId: string;
  purpose?: PayerSessionPurpose;
  config?: AlgaPayServerConfig;
  publishGate?: AlgaPayPublishGate;
  now?: Date;
}): Promise<AlgaPayPayerSessionResult> {
  const { knex, tenant, clientId, billingProfileId } = input;
  const now = input.now ?? new Date();
  const purpose: PayerSessionPurpose = input.purpose ?? 'autopay_authorization';

  const config =
    input.config ??
    (isAlgaPayConfigured()
      ? loadAlgaPayServerConfig()
      : (() => {
          throw new AlgaPayPayerServiceError(
            'not_configured',
            'AlgaPay is not configured for this installation.',
          );
        })());

  const profile = await tenantDb(knex, tenant)
    .table('client_billing_profiles')
    .where({ billing_profile_id: billingProfileId, client_id: clientId, is_active: true })
    .first('billing_profile_id', 'name', 'is_default');
  if (!profile) {
    throw new AlgaPayPayerServiceError('profile_not_found', 'Billing profile not found.');
  }

  if (await hasDirectAutopayMandateForProfile(knex, tenant, billingProfileId)) {
    throw new AlgaPayPayerServiceError(
      'direct_mandate_active',
      'This billing profile uses a direct auto-pay mandate. Keep using existing direct payment controls.',
    );
  }

  const connection = await findActiveDefaultAlgaPayConnection(knex, tenant);
  if (!connection) {
    throw new AlgaPayPayerServiceError(
      'connection_unavailable',
      'AlgaPay connection is not ready for payer self-service.',
    );
  }

  const enabledCaps = connection.capabilities?.enabled ?? {};
  const allowedMethods: PaymentMethodType[] = [];
  if (enabledCaps.ach_debit === true) allowedMethods.push('ach_debit');
  if (enabledCaps.card === true) allowedMethods.push('card');
  if (allowedMethods.length === 0) {
    throw new AlgaPayPayerServiceError(
      'connection_unavailable',
      'No online payment methods are enabled on this AlgaPay connection.',
    );
  }
  if (purpose === 'autopay_authorization' && enabledCaps.autopay !== true) {
    throw new AlgaPayPayerServiceError(
      'connection_unavailable',
      'AlgaPay auto-pay is not enabled for this merchant connection.',
    );
  }

  const customerReference = deriveAlgaPayCustomerRef(config, tenant, {
    billingProfileId,
    clientId,
  });
  const defaultCurrency = await resolveDefaultCurrencyCode(knex, tenant, connection);
  const existingAuthz = (await algapayTables(knex, tenant)
    .billingProfileAuthorizations()
    .where({ connection_id: connection.connection_id, billing_profile_id: billingProfileId })
    .first()) as AlgapayBillingProfileAuthorizationRow | undefined;

  const currencyForSession =
    existingAuthz?.currency_code?.trim().toUpperCase() || defaultCurrency || undefined;
  const existingCap =
    existingAuthz?.max_amount_minor !== null && existingAuthz?.max_amount_minor !== undefined
      ? Number(existingAuthz.max_amount_minor)
      : undefined;

  const gate = input.publishGate ?? (await createServerAlgaPayPublishGate({ tenant }));
  const sessionKey = `payer-session:${billingProfileId}:${randomUUID()}`;

  const remoteSession = await gate.execute(
    {
      tenant,
      connectionId: connection.connection_id,
      requiredGrant: 'customers:write',
      ...(purpose === 'autopay_authorization' ? { requiredCapability: 'autopay' as const } : {}),
    },
    async ({ client }) => {
      await client.upsertCustomer(
        { external_reference: customerReference },
        { idempotencyKey: `${sessionKey}:customer` },
      );
      return client.createPayerSession(
        {
          customer_reference: customerReference,
          purpose,
          allowed_methods: allowedMethods,
          ...(currencyForSession ? { currency: currencyForSession } : {}),
          ...(existingCap && Number.isFinite(existingCap) && existingCap > 0
            ? { max_amount: existingCap }
            : {}),
        },
        { idempotencyKey: sessionKey },
      );
    },
  );

  if (!isValidAlgaPayHostedUrl(remoteSession.hosted_url)) {
    throw new AlgaPayPayerServiceError(
      'invalid_state',
      'AlgaPay returned an invalid hosted payer session URL.',
    );
  }

  await withTransaction(knex, async (trx) => {
    const existing = (await algapayTables(trx, tenant)
      .billingProfileAuthorizations()
      .where({ connection_id: connection.connection_id, billing_profile_id: billingProfileId })
      .forUpdate()
      .first()) as AlgapayBillingProfileAuthorizationRow | undefined;

    if (!existing) {
      await algapayTables(trx, tenant)
        .billingProfileAuthorizations()
        .insert({
          tenant,
          connection_id: connection.connection_id,
          billing_profile_id: billingProfileId,
          client_id: clientId,
          customer_reference: customerReference,
          consent_status: 'pending',
          currency_code: currencyForSession ?? null,
          schedule_timing: ALGAPAY_DEFAULT_SCHEDULE_TIMING,
          advance_notice_days: ALGAPAY_DEFAULT_ADVANCE_NOTICE_DAYS,
          created_at: now,
          updated_at: now,
        } as never);
    } else if (existing.consent_status === 'revoked' && purpose === 'autopay_authorization') {
      // Only move revoked -> pending when starting an autopay authorization (never on
      // manage_methods), and preserve revoked_at + old authorization_reference until a
      // distinct new authorization completes so delayed replays of the revoked ref are ignored.
      await algapayTables(trx, tenant)
        .billingProfileAuthorizations()
        .where({ connection_id: connection.connection_id, billing_profile_id: billingProfileId })
        .update({
          consent_status: 'pending',
          customer_reference: customerReference,
          updated_at: now,
        } as never);
    }
  });

  return {
    sessionId: remoteSession.session_id,
    hostedUrl: remoteSession.hosted_url,
    expiresAt: remoteSession.expires_at,
    purpose: remoteSession.purpose,
  };
}

export async function updateAlgaPayPayerAutopayPolicy(input: {
  knex: Knex;
  tenant: string;
  clientId: string;
  billingProfileId: string;
  policy: UpdateAlgaPayAutopayPolicyInput;
  config?: AlgaPayServerConfig;
  now?: Date;
}): Promise<AlgaPayPayerProfileView> {
  const { knex, tenant, clientId, billingProfileId, policy } = input;
  const now = input.now ?? new Date();

  const config =
    input.config ??
    (isAlgaPayConfigured()
      ? loadAlgaPayServerConfig()
      : (() => {
          throw new AlgaPayPayerServiceError(
            'not_configured',
            'AlgaPay is not configured for this installation.',
          );
        })());

  return withTransaction(knex, async (trx) => {
    const profile = (await tenantDb(trx, tenant)
      .table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId, client_id: clientId, is_active: true })
      .first('billing_profile_id', 'name', 'is_default')) as
      | { billing_profile_id: string; name: string; is_default: boolean }
      | undefined;
    if (!profile) {
      throw new AlgaPayPayerServiceError('profile_not_found', 'Billing profile not found.');
    }

    if (await hasDirectAutopayMandateForProfile(trx, tenant, billingProfileId)) {
      throw new AlgaPayPayerServiceError(
        'direct_mandate_active',
        'This billing profile uses a direct auto-pay mandate.',
      );
    }

    const connection = await findActiveDefaultAlgaPayConnection(trx, tenant);
    if (!connection) {
      throw new AlgaPayPayerServiceError(
        'connection_unavailable',
        'AlgaPay connection is not ready.',
      );
    }

    const defaultCurrency = await resolveDefaultCurrencyCode(trx, tenant, connection);
    const customerReference = deriveAlgaPayCustomerRef(config, tenant, {
      billingProfileId,
      clientId,
    });

    let authz = (await algapayTables(trx, tenant)
      .billingProfileAuthorizations()
      .where({ connection_id: connection.connection_id, billing_profile_id: billingProfileId })
      .forUpdate()
      .first()) as AlgapayBillingProfileAuthorizationRow | undefined;

    if (!authz) {
      const [inserted] = (await algapayTables(trx, tenant)
        .billingProfileAuthorizations()
        .insert({
          tenant,
          connection_id: connection.connection_id,
          billing_profile_id: billingProfileId,
          client_id: clientId,
          customer_reference: customerReference,
          consent_status: 'pending',
          max_amount_minor: policy.maxAmountMinor,
          currency_code: defaultCurrency || null,
          schedule_timing: policy.scheduleTiming,
          advance_notice_days: policy.advanceNoticeDays,
          created_at: now,
          updated_at: now,
        } as never)
        .returning('*')) as AlgapayBillingProfileAuthorizationRow[];
      authz = inserted;
    } else {
      const nextAttemptAt = await computeEarliestNextAttemptForProfile(
        trx,
        tenant,
        connection.connection_id,
        { billingProfileId, isDefault: profile.is_default },
        {
          client_id: authz.client_id,
          consent_status: authz.consent_status,
          schedule_timing: policy.scheduleTiming,
          advance_notice_days: policy.advanceNoticeDays,
        },
      );
      const [updated] = (await algapayTables(trx, tenant)
        .billingProfileAuthorizations()
        .where({ connection_id: connection.connection_id, billing_profile_id: billingProfileId })
        .update({
          max_amount_minor: policy.maxAmountMinor,
          currency_code: authz.currency_code ?? (defaultCurrency || null),
          schedule_timing: policy.scheduleTiming,
          advance_notice_days: policy.advanceNoticeDays,
          next_attempt_at: nextAttemptAt,
          updated_at: now,
        } as never)
        .returning('*')) as AlgapayBillingProfileAuthorizationRow[];
      authz = updated;
    }

    const enabledCaps = connection.capabilities?.enabled ?? {};
    return toProfileView({
      profile: {
        billingProfileId: profile.billing_profile_id,
        name: profile.name,
        isDefault: profile.is_default,
      },
      authz,
      nextAttemptAt: authz?.next_attempt_at ? new Date(authz.next_attempt_at) : null,
      hasDirectMandate: false,
      defaultCurrency,
      connectionUsable: Boolean(enabledCaps.ach_debit === true || enabledCaps.card === true),
      autopayCapable: enabledCaps.autopay === true,
    });
  });
}

export async function revokeAlgaPayPayerConsent(input: {
  knex: Knex;
  tenant: string;
  clientId: string;
  billingProfileId: string;
  actorUserId: string;
  reason?: string;
  now?: Date;
}): Promise<AlgaPayPayerProfileView> {
  const { knex, tenant, clientId, billingProfileId, actorUserId } = input;
  const now = input.now ?? new Date();
  const reason = input.reason?.trim() || 'Consent revoked by payer';

  return withTransaction(knex, async (trx) => {
    const profile = (await tenantDb(trx, tenant)
      .table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId, client_id: clientId })
      .first('billing_profile_id', 'name', 'is_default')) as
      | { billing_profile_id: string; name: string; is_default: boolean }
      | undefined;
    if (!profile) {
      throw new AlgaPayPayerServiceError('profile_not_found', 'Billing profile not found.');
    }

    const authzRows = (await algapayTables(trx, tenant)
      .billingProfileAuthorizations()
      .where({ billing_profile_id: billingProfileId, client_id: clientId })
      .orderBy('connection_id', 'asc')
      .forUpdate()) as AlgapayBillingProfileAuthorizationRow[];

    if (authzRows.length === 0) {
      throw new AlgaPayPayerServiceError(
        'authorization_inactive',
        'No AlgaPay authorization exists for this billing profile.',
      );
    }

    const nonRevokedRows = authzRows.filter((row) => row.consent_status !== 'revoked');
    const rowsToRevoke = nonRevokedRows.length > 0 ? nonRevokedRows : authzRows;
    const syncTx = createKnexAlgaPaySyncTx(trx, () => now);
    const initiatorRef = deriveAlgaPayInitiatorRef(actorUserId);

    const updatedByConnection = new Map<string, AlgapayBillingProfileAuthorizationRow>();
    const previouslyActiveConnectionIds = new Set<string>();

    for (const row of rowsToRevoke) {
      if (row.consent_status === 'active') {
        previouslyActiveConnectionIds.add(row.connection_id);
      }

      const [updatedRow] = (await algapayTables(trx, tenant)
        .billingProfileAuthorizations()
        .where({ connection_id: row.connection_id, billing_profile_id: billingProfileId })
        .update({
          consent_status: 'revoked',
          revoked_at: row.revoked_at ?? now,
          revoked_reason: row.revoked_reason ?? reason,
          revoked_by_user_id: row.revoked_by_user_id ?? actorUserId,
          next_attempt_at: null,
          updated_at: now,
        } as never)
        .returning('*')) as AlgapayBillingProfileAuthorizationRow[];

      updatedByConnection.set(row.connection_id, updatedRow ?? {
        ...row,
        consent_status: 'revoked',
        revoked_at: row.revoked_at ?? now,
        revoked_reason: row.revoked_reason ?? reason,
        revoked_by_user_id: row.revoked_by_user_id ?? actorUserId,
        next_attempt_at: null,
        updated_at: now,
      });

      // Invalidate any active above-cap approvals for every affected connection + billing profile.
      await algapayTables(trx, tenant)
        .invoiceCapApprovals()
        .where({
          connection_id: row.connection_id,
          billing_profile_id: billingProfileId,
          status: 'active',
        })
        .update({
          status: 'revoked',
          invalidated_at: now,
          invalidation_reason: 'consent_revoked',
          updated_at: now,
        } as never);

      // Enqueue outbound remote revocation for every affected row that has an authorization reference.
      if (row.authorization_reference) {
        await syncTx.insertCommand(tenant, {
          connectionId: row.connection_id,
          delegationId: null,
          operation: ALGAPAY_OPERATION_AUTHORIZATION_REVOKE,
          idempotencyKey: buildAlgaPayAuthorizationRevokeIdempotencyKey(
            billingProfileId,
            row.authorization_reference,
          ),
          payload: {
            version: 1,
            billing_profile_id: billingProfileId,
            authorization_reference: row.authorization_reference,
            reason,
            ...(initiatorRef ? { initiator_reference: initiatorRef } : {}),
          },
          nextAttemptAt: now,
        });
      }
    }

    const defaultConnection = await findActiveDefaultAlgaPayConnection(trx, tenant);
    const allPostRevokeRows = authzRows.map(
      (row) => updatedByConnection.get(row.connection_id) ?? row,
    );
    const sortByRecencyDesc = (rows: AlgapayBillingProfileAuthorizationRow[]) =>
      [...rows].sort((a, b) => {
        const aMs = new Date(a.updated_at).getTime();
        const bMs = new Date(b.updated_at).getTime();
        return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0);
      });

    const primaryUpdated =
      (defaultConnection ? updatedByConnection.get(defaultConnection.connection_id) : undefined) ??
      sortByRecencyDesc(
        [...updatedByConnection.values()].filter((row) =>
          previouslyActiveConnectionIds.has(row.connection_id),
        ),
      )[0] ??
      sortByRecencyDesc([...updatedByConnection.values()])[0] ??
      sortByRecencyDesc(allPostRevokeRows)[0];

    const connection =
      defaultConnection ??
      ((await algapayTables(trx, tenant)
        .connections()
        .where({ connection_id: primaryUpdated.connection_id })
        .first()) as AlgapayConnectionRow | undefined);
    const defaultCurrency = await resolveDefaultCurrencyCode(trx, tenant, connection ?? null);
    const enabledCaps = connection?.capabilities?.enabled ?? {};
    const hasDirect = await hasDirectAutopayMandateForProfile(trx, tenant, billingProfileId);

    return toProfileView({
      profile: {
        billingProfileId: profile.billing_profile_id,
        name: profile.name,
        isDefault: profile.is_default,
      },
      authz: primaryUpdated,
      hasDirectMandate: hasDirect,
      defaultCurrency,
      connectionUsable: Boolean(
        connection &&
          isAlgaPayConnectionUsable(connection) &&
          (enabledCaps.ach_debit === true || enabledCaps.card === true),
      ),
      autopayCapable: enabledCaps.autopay === true,
    });
  });
}

export async function getAlgaPayPortalInvoiceContexts(input: {
  knex: Knex | Knex.Transaction;
  tenant: string;
  clientId: string;
  invoiceIds: readonly string[];
  permittedProfileIds: Set<string> | null;
}): Promise<Record<string, AlgaPayPortalInvoiceContext>> {
  const { knex, tenant, clientId, invoiceIds, permittedProfileIds } = input;
  if (invoiceIds.length === 0) return {};

  const db = tenantDb(knex, tenant);
  const invoices = (await db
    .table('invoices')
    .where({ client_id: clientId })
    .whereIn('invoice_id', [...invoiceIds])
    .select(
      'invoice_id',
      'billing_profile_id',
      'status',
      'finalized_at',
      'due_date',
      'invoice_type',
      'payment_method',
      'total_amount',
      'credit_applied',
      'currency_code',
    )) as Array<{
    invoice_id: string;
    billing_profile_id: string | null;
    status: string | null;
    finalized_at: Date | string | null;
    due_date: Date | string | null;
    invoice_type: string | null;
    payment_method: string | null;
    total_amount: string | number | null;
    credit_applied: string | number | null;
    currency_code: string | null;
  }>;

  if (invoices.length === 0) return {};

  const defaultProfile = (await db
    .table('client_billing_profiles')
    .where({ client_id: clientId, is_default: true })
    .first('billing_profile_id')) as { billing_profile_id?: string | null } | undefined;
  const defaultProfileId = defaultProfile?.billing_profile_id ?? null;

  const allowedInvoices = invoices.filter((inv) => {
    if (!permittedProfileIds) return true;
    const effectiveProfileId = inv.billing_profile_id ?? defaultProfileId;
    return Boolean(effectiveProfileId && permittedProfileIds.has(effectiveProfileId));
  });
  if (allowedInvoices.length === 0) return {};

  const allowedInvoiceIds = allowedInvoices.map((i) => i.invoice_id);

  const [delegations, paymentSums, approvals] = await Promise.all([
    algapayTables(knex, tenant)
      .invoiceDelegations()
      .whereIn('invoice_id', allowedInvoiceIds) as Promise<AlgapayInvoiceDelegationRow[]>,
    db
      .table('invoice_payments')
      .whereIn('invoice_id', allowedInvoiceIds)
      .groupBy('invoice_id')
      .select('invoice_id', knex.raw('COALESCE(SUM(amount), 0) as total_paid')) as Promise<
      Array<{ invoice_id: string; total_paid: string | number }>
    >,
    algapayTables(knex, tenant)
      .invoiceCapApprovals()
      .whereIn('invoice_id', allowedInvoiceIds)
      .where({ status: 'active' }) as Promise<AlgapayInvoiceCapApprovalRow[]>,
  ]);

  const connectionIds = [...new Set(delegations.map((d) => d.connection_id))];
  const profileIds = [
    ...new Set(
      allowedInvoices
        .map((i) => i.billing_profile_id ?? defaultProfileId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const authzRows =
    connectionIds.length > 0 && profileIds.length > 0
      ? ((await algapayTables(knex, tenant)
          .billingProfileAuthorizations()
          .whereIn('connection_id', connectionIds)
          .whereIn('billing_profile_id', profileIds)) as AlgapayBillingProfileAuthorizationRow[])
      : [];

  const delegationByInvoice = new Map(delegations.map((d) => [d.invoice_id, d]));
  const paidByInvoice = new Map(paymentSums.map((p) => [p.invoice_id, p.total_paid]));
  const authzByConnProfile = new Map(
    authzRows.map((a) => [`${a.connection_id}:${a.billing_profile_id}`, a]),
  );
  const approvalByDelegationRev = new Map(
    approvals.map((a) => [`${a.delegation_id}:${a.approved_revision}`, a]),
  );

  const result: Record<string, AlgaPayPortalInvoiceContext> = {};

  for (const inv of allowedInvoices) {
    const delegation = delegationByInvoice.get(inv.invoice_id);
    const balanceDueMinor = computeVerifiedAlgaPayBalance(inv, paidByInvoice.get(inv.invoice_id) ?? 0);
    if (balanceDueMinor === null) continue;
    const eligibleInvoice = isAlgaPayCollectibleInvoice(inv) && balanceDueMinor > 0;
    if (!delegation) {
      result[inv.invoice_id] = {
        delegated: false,
        canPay: eligibleInvoice && !(await hasUnresolvedDirectCollection(knex, tenant, inv.invoice_id)),
        autopay: null,
      };
      continue;
    }

    const currencyCode = inv.currency_code?.trim().toUpperCase() || '';
    const effectiveProfileId = inv.billing_profile_id ?? defaultProfileId;
    const authz = effectiveProfileId
      ? authzByConnProfile.get(`${delegation.connection_id}:${effectiveProfileId}`) ?? null
      : null;

    let autopay: AlgaPayPortalInvoiceContext['autopay'] = null;
    const delegationState = String(delegation.state ?? '').trim().toLowerCase();
    const isCollectible = eligibleInvoice &&
      !(await verifyAlgaPayCollection(knex, tenant, delegation, balanceDueMinor));

    if (authz && authz.consent_status === 'active' && isCollectible && inv.finalized_at &&
        !delegation.coordination_state?.repayment_manual_request_revision) {
      const approval =
        approvalByDelegationRev.get(`${delegation.delegation_id}:${delegation.revision}`) ?? null;
      const capEval = currencyCode
        ? evaluateAlgaPayApprovalCap({
            amountMinor: balanceDueMinor,
            currency: currencyCode,
            revision: delegation.revision,
            maxAmountMinor: authz.max_amount_minor,
            authorizationCurrency: authz.currency_code,
            activeApproval: approval,
          })
        : { exceedsCap: false, approved: true, reason: null };

      const scheduledAt = computeAlgaPayScheduledAttemptAt({
        scheduleTiming: authz.schedule_timing,
        advanceNoticeDays: authz.advance_notice_days,
        finalizedAt: inv.finalized_at,
        dueDate: inv.due_date,
      });

      const maxAmount =
        authz.max_amount_minor !== null && authz.max_amount_minor !== undefined
          ? Number(authz.max_amount_minor)
          : null;

      autopay = {
        active: true,
        maskedLabel: authz.masked_label,
        method: authz.method,
        nextAttemptAt: scheduledAt.toISOString(),
        exceedsCap: capEval.exceedsCap,
        maxAmountMinor: maxAmount !== null && Number.isFinite(maxAmount) ? maxAmount : null,
        capApproved: capEval.exceedsCap && capEval.approved,
        capApprovedAt:
          capEval.exceedsCap && capEval.approved && approval?.approved_at
            ? new Date(approval.approved_at).toISOString()
            : null,
      };
    }

    const hostedUrlReady = isCollectible && isValidAlgaPayHostedUrl(delegation.hosted_url);
    const hostedUrlPending = eligibleInvoice && delegationState === 'pending' &&
      !delegation.coordination_state?.pending_action &&
      !delegation.coordination_state?.pending_payment &&
      !delegation.coordination_state?.reconciliation_required &&
      !(await hasUnresolvedDirectCollection(knex, tenant, inv.invoice_id)) &&
      !(await hasLiveAlgaPayReservation(knex, tenant, delegation)) &&
      !(await hasAlgaPayExternalRefundHold(knex, tenant, inv.invoice_id));

    result[inv.invoice_id] = {
      delegated: true,
      canPay: hostedUrlReady,
      invoiceId: inv.invoice_id,
      hostedUrlReady,
      hostedUrlPending,
      delegationState: delegation.state,
      revision: delegation.revision,
      balanceDueMinor,
      currencyCode,
      autopay,
    };
  }

  return result;
}

export async function approveAlgaPayAboveCapInvoice(input: {
  knex: Knex;
  tenant: string;
  clientId: string;
  invoiceId: string;
  expectedAmountMinor: number;
  expectedRevision: number;
  expectedCurrencyCode: string;
  actorUserId: string;
  permittedProfileIds: Set<string> | null;
  now?: Date;
}): Promise<{
  approvalId: string;
  invoiceId: string;
  delegationId: string;
  approvedRevision: number;
  approvedAmountMinor: number;
  currencyCode: string;
  approvedAt: string;
}> {
  const { knex, tenant, clientId, invoiceId, actorUserId, permittedProfileIds } = input;
  const now = input.now ?? new Date();

  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    const invoice = (await db
      .table('invoices')
      .where({ invoice_id: invoiceId, client_id: clientId })
      .forUpdate()
      .first(
        'invoice_id',
        'client_id',
        'billing_profile_id',
        'status',
        'finalized_at',
        'invoice_type',
        'payment_method',
        'total_amount',
        'credit_applied',
        'currency_code',
      )) as
      | {
          invoice_id: string;
          client_id: string;
          billing_profile_id: string | null;
          status: string | null;
          finalized_at: Date | string | null;
          invoice_type: string | null;
          payment_method: string | null;
          total_amount: string | number | null;
          credit_applied: string | number | null;
          currency_code: string | null;
        }
      | undefined;

    if (!invoice) {
      throw new AlgaPayPayerServiceError('invoice_not_found', 'Invoice not found.');
    }

    let effectiveProfileId = invoice.billing_profile_id ?? null;
    if (!effectiveProfileId) {
      const def = (await db
        .table('client_billing_profiles')
        .where({ client_id: clientId, is_default: true })
        .first('billing_profile_id')) as { billing_profile_id?: string | null } | undefined;
      effectiveProfileId = def?.billing_profile_id ?? null;
    }

    if (!effectiveProfileId) {
      throw new AlgaPayPayerServiceError('profile_not_found', 'Billing profile not found for invoice.');
    }
    if (permittedProfileIds && !permittedProfileIds.has(effectiveProfileId)) {
      throw new AlgaPayPayerServiceError(
        'profile_not_found',
        'You do not have access to the billing profile for this invoice.',
      );
    }

    if (!isAlgaPayCollectibleInvoice(invoice)) {
      throw new AlgaPayPayerServiceError(
        'invoice_not_eligible',
        'Invoice is not eligible for automatic payment approval.',
      );
    }

    const paymentsRow = (await db
      .table('invoice_payments')
      .where({ invoice_id: invoiceId })
      .sum('amount as total')
      .first()) as { total?: string | number | null } | undefined;

    const balanceDueMinor = computeVerifiedAlgaPayBalance(invoice, paymentsRow?.total);
    const currencyCode = invoice.currency_code?.trim().toUpperCase() ?? '';
    if (balanceDueMinor === null || balanceDueMinor <= 0 || !/^[A-Z]{3}$/.test(currencyCode)) {
      throw new AlgaPayPayerServiceError(
        'invoice_not_eligible',
        'Invoice has no positive collectible balance.',
      );
    }

    const delegation = (await algapayTables(trx, tenant)
      .invoiceDelegations()
      .where({ invoice_id: invoiceId })
      .forUpdate()
      .first()) as AlgapayInvoiceDelegationRow | undefined;

    if (
      !delegation ||
      (delegation.coordination_state?.repayment_hold_adjustment_id || delegation.coordination_state?.repayment_manual_request_revision) ||
      !OPEN_DELEGATION_STATES.has(String(delegation.state ?? '').trim().toLowerCase())
    ) {
      throw new AlgaPayPayerServiceError(
        'invoice_not_eligible',
        'Invoice is not actively delegated to AlgaPay.',
      );
    }

    const authz = (await algapayTables(trx, tenant)
      .billingProfileAuthorizations()
      .where({
        connection_id: delegation.connection_id,
        billing_profile_id: effectiveProfileId,
      })
      .forUpdate()
      .first()) as AlgapayBillingProfileAuthorizationRow | undefined;

    if (!authz || authz.consent_status !== 'active') {
      throw new AlgaPayPayerServiceError(
        'authorization_inactive',
        'An active AlgaPay auto-pay authorization is required to approve this invoice.',
      );
    }

    const authzCurrency = authz.currency_code?.trim().toUpperCase() || null;
    if (authzCurrency && authzCurrency !== currencyCode) {
      throw new AlgaPayPayerServiceError(
        'invoice_not_eligible',
        'Invoice currency does not match the auto-pay authorization currency.',
      );
    }

    if (
      input.expectedAmountMinor !== balanceDueMinor ||
      input.expectedRevision !== delegation.revision ||
      input.expectedCurrencyCode !== currencyCode ||
      await verifyAlgaPayCollection(trx, tenant, delegation, balanceDueMinor, now)
    ) {
      throw new AlgaPayPayerServiceError(
        'invoice_not_eligible',
        'Invoice amount or collection state changed. Refresh the invoice before approving automatic payment.',
      );
    }

    const capEval = evaluateAlgaPayApprovalCap({
      amountMinor: balanceDueMinor,
      currency: currencyCode,
      revision: delegation.revision,
      maxAmountMinor: authz.max_amount_minor,
      authorizationCurrency: authz.currency_code,
      activeApproval: null,
    });
    if (!capEval.exceedsCap) {
      throw new AlgaPayPayerServiceError(
        'cap_not_applicable',
        'This invoice does not exceed the billing profile auto-pay approval cap.',
      );
    }

    // Invalidate any stale approvals on older revisions or different amounts for this delegation.
    await algapayTables(trx, tenant)
      .invoiceCapApprovals()
      .where({
        connection_id: delegation.connection_id,
        delegation_id: delegation.delegation_id,
        status: 'active',
      })
      .update({
        status: 'invalidated',
        invalidated_at: now,
        invalidation_reason: 'superseded_by_new_approval',
        updated_at: now,
      } as never);

    const [created] = (await algapayTables(trx, tenant)
      .invoiceCapApprovals()
      .insert({
        tenant,
        connection_id: delegation.connection_id,
        delegation_id: delegation.delegation_id,
        invoice_id: invoiceId,
        billing_profile_id: effectiveProfileId,
        approved_revision: delegation.revision,
        approved_amount_minor: balanceDueMinor,
        currency_code: currencyCode,
        approved_by_user_id: actorUserId,
        approved_at: now,
        status: 'active',
        created_at: now,
        updated_at: now,
      } as never)
      .returning('*')) as AlgapayInvoiceCapApprovalRow[];

    return {
      approvalId: created.approval_id,
      invoiceId: created.invoice_id,
      delegationId: created.delegation_id,
      approvedRevision: created.approved_revision,
      approvedAmountMinor: Number(created.approved_amount_minor),
      currencyCode: created.currency_code,
      approvedAt: new Date(created.approved_at).toISOString(),
    };
  });
}
