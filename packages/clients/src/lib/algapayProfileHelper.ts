import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import {
  algapayTables,
  tenantDb,
  withTransaction,
  type AlgapayBillingProfileAuthorizationRow,
  type AlgapayConnectionRow,
  type AlgapayMerchantMappingRow,
} from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import {
  ALGAPAY_DEFAULT_ADVANCE_NOTICE_DAYS,
  ALGAPAY_DEFAULT_SCHEDULE_TIMING,
  ALGAPAY_LIVE_BASE_URL,
  ALGAPAY_SANDBOX_BASE_URL,
  AlgaPayAuthError,
  AlgaPayClient,
  AlgaPayConfigurationError,
  HostedUrlSchema,
  computeAlgaPayScheduledAttemptAt,
  validateAlgaPayEnvironmentConfig,
  type AlgaPayAutopayScheduleTiming,
  type AlgaPayEnvironment,
  type PayerSessionPurpose,
  type PaymentMethodType,
  type UpdateAlgaPayAutopayPolicyInput,
} from '@alga-psa/shared/lib/algapay';

/**
 * Server-internal AlgaPay billing-profile helper for `@alga-psa/clients`
 * (plan pl-9b55ce36, slice S13, feature F009).
 *
 * `@alga-psa/clients` must not depend on `@alga-psa/billing` (cycle), so this
 * module speaks directly to `@alga-psa/db`, `@alga-psa/core/secrets`, and
 * `@alga-psa/shared/lib/algapay`. It is NOT a `'use server'` module and carries
 * ZERO `ee/` imports. Callers (withAuth-wrapped actions) enforce feature flags,
 * RBAC, and tenant/client/profile ownership first.
 */

export interface MspAlgaPayBillingProfileOverview {
  available: boolean;
  hasDirectMandate: boolean;
  billingProfileId: string;
  profileName: string;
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

export interface MspAlgaPaySessionResult {
  sessionId: string;
  hostedUrl: string;
  expiresAt: string;
  purpose: PayerSessionPurpose;
}

export class MspAlgaPayProfileError extends Error {
  constructor(
    readonly code:
      | 'not_configured'
      | 'connection_unavailable'
      | 'profile_not_found'
      | 'direct_mandate_active'
      | 'authorization_inactive'
      | 'invalid_state',
    message: string,
  ) {
    super(message);
    this.name = 'MspAlgaPayProfileError';
  }
}

const OPEN_DELEGATION_STATES = new Set(['pending', 'open', 'collection_pending', 'partially_paid']);
const INELIGIBLE_INVOICE_STATUSES = new Set(['draft', 'paid', 'cancelled', 'void']);

function loadAlgaPayEnvConfig(): {
  environment: AlgaPayEnvironment;
  baseUrl?: string;
  installationId: string;
} {
  const environment = process.env.ALGAPAY_ENVIRONMENT as AlgaPayEnvironment | undefined;
  const installationId = process.env.ALGAPAY_INSTALLATION_ID?.trim();
  if (!environment || !installationId) {
    throw new MspAlgaPayProfileError(
      'not_configured',
      'AlgaPay is not configured for this installation.',
    );
  }
  const rawBaseUrl = process.env.ALGAPAY_BASE_URL?.trim() || undefined;
  validateAlgaPayEnvironmentConfig(
    environment,
    rawBaseUrl ?? (environment === 'live' ? ALGAPAY_LIVE_BASE_URL : ALGAPAY_SANDBOX_BASE_URL),
  );
  return { environment, baseUrl: rawBaseUrl, installationId };
}

function deriveCustomerRef(
  config: { installationId: string; environment: AlgaPayEnvironment },
  tenant: string,
  billingProfileId: string,
): string {
  return `cus_${createHmac('sha256', config.installationId)
    .update(`customer:${config.environment}:${tenant}:profile:${billingProfileId}`)
    .digest('hex')
    .slice(0, 40)}`;
}

function deriveInitiatorRef(actorUserId: string): string {
  const digest = createHash('sha256')
    .update(`algapay:initiator:${actorUserId.trim()}`)
    .digest('hex')
    .slice(0, 32);
  return `usr_${digest}`;
}

function isConnectionUsable(row: AlgapayConnectionRow | null | undefined): boolean {
  if (!row) return false;
  if (row.status !== 'ready' || row.revoked_at) return false;
  if (row.capabilities?.remote_revoke_pending) return false;
  if (row.capabilities?.writer_fenced) return false;
  if (row.capabilities?.transfer) return false;
  return true;
}

function isValidHostedUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.trim() === '') return false;
  if (!HostedUrlSchema.safeParse(url).success) return false;
  try {
    const parsed = new URL(url);
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && process.env.NODE_ENV !== 'production';
  } catch {
    return false;
  }
}

async function hasDirectMandateForProfile(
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

async function findUsableConnection(
  conn: Knex | Knex.Transaction,
  tenant: string,
): Promise<{ connection: AlgapayConnectionRow; writerGeneration: number } | null> {
  const mapping = (await algapayTables(conn, tenant)
    .merchantMappings()
    .where({ is_default: true, status: 'active' })
    .first()) as AlgapayMerchantMappingRow | undefined;

  if (mapping) {
    const byMapping = (await algapayTables(conn, tenant)
      .connections()
      .where({ connection_id: mapping.connection_id })
      .first()) as AlgapayConnectionRow | undefined;
    if (byMapping && isConnectionUsable(byMapping)) {
      return { connection: byMapping, writerGeneration: mapping.writer_generation };
    }
  }

  const latest = (await algapayTables(conn, tenant)
    .connections()
    .where({ status: 'ready' })
    .whereNull('revoked_at')
    .orderBy('created_at', 'desc')
    .first()) as AlgapayConnectionRow | undefined;
  if (!latest || !isConnectionUsable(latest)) return null;
  const writerGeneration =
    typeof latest.capabilities?.writer_generation === 'number' && latest.capabilities.writer_generation > 0
      ? latest.capabilities.writer_generation
      : 1;
  return { connection: latest, writerGeneration };
}

async function computeEarliestNextAttempt(
  conn: Knex | Knex.Transaction,
  tenant: string,
  connectionId: string,
  billingProfileId: string,
  authz: Pick<AlgapayBillingProfileAuthorizationRow, 'consent_status' | 'schedule_timing' | 'advance_notice_days'>,
): Promise<Date | null> {
  if (authz.consent_status !== 'active') return null;

  const delegations = (await algapayTables(conn, tenant)
    .invoiceDelegations()
    .where({ connection_id: connectionId })
    .whereIn('state', [...OPEN_DELEGATION_STATES])
    .select('invoice_id')) as Array<{ invoice_id: string }>;
  if (delegations.length === 0) return null;

  const invoices = (await tenantDb(conn, tenant)
    .table('invoices')
    .whereIn(
      'invoice_id',
      delegations.map((d) => d.invoice_id),
    )
    .where({ billing_profile_id: billingProfileId })
    .whereNotNull('finalized_at')
    .select('status', 'invoice_type', 'finalized_at', 'due_date')) as Array<{
    status: string | null;
    invoice_type: string | null;
    finalized_at: Date | string | null;
    due_date: Date | string | null;
  }>;

  let earliest: Date | null = null;
  for (const inv of invoices) {
    const status = String(inv.status ?? '').trim().toLowerCase();
    if (!inv.finalized_at || INELIGIBLE_INVOICE_STATUSES.has(status) || inv.invoice_type === 'credit_note') {
      continue;
    }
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

function formatOverview(params: {
  billingProfileId: string;
  profileName: string;
  authz: AlgapayBillingProfileAuthorizationRow | null;
  hasDirectMandate: boolean;
  defaultCurrency: string;
  connectionUsable: boolean;
  autopayCapable: boolean;
}): MspAlgaPayBillingProfileOverview {
  const { billingProfileId, profileName, authz, hasDirectMandate, defaultCurrency, connectionUsable, autopayCapable } = params;
  const maxAmountMinor =
    authz?.max_amount_minor !== null && authz?.max_amount_minor !== undefined
      ? Number(authz.max_amount_minor)
      : null;

  return {
    available: connectionUsable,
    hasDirectMandate,
    billingProfileId,
    profileName,
    consentStatus: authz ? authz.consent_status : 'none',
    method: authz?.method ?? null,
    maskedLabel: authz?.masked_label ?? null,
    maxAmountMinor: maxAmountMinor !== null && Number.isFinite(maxAmountMinor) ? maxAmountMinor : null,
    currencyCode: authz?.currency_code?.trim().toUpperCase() || defaultCurrency,
    scheduleTiming: authz?.schedule_timing ?? ALGAPAY_DEFAULT_SCHEDULE_TIMING,
    advanceNoticeDays: authz?.advance_notice_days ?? ALGAPAY_DEFAULT_ADVANCE_NOTICE_DAYS,
    nextAttemptAt: authz?.next_attempt_at ? new Date(authz.next_attempt_at).toISOString() : null,
    authorizedAt: authz?.authorized_at ? new Date(authz.authorized_at).toISOString() : null,
    revokedAt: authz?.revoked_at ? new Date(authz.revoked_at).toISOString() : null,
    revokedReason: authz?.revoked_reason ?? null,
    canManage: connectionUsable && !hasDirectMandate,
    canAuthorizeAutopay: connectionUsable && autopayCapable && !hasDirectMandate,
  };
}

export async function getMspAlgaPayBillingProfileOverview(
  knex: Knex,
  tenant: string,
  clientId: string,
  billingProfileId: string,
): Promise<MspAlgaPayBillingProfileOverview> {
  const profile = (await tenantDb(knex, tenant)
    .table('client_billing_profiles')
    .where({ client_id: clientId, billing_profile_id: billingProfileId })
    .first('billing_profile_id', 'name')) as { billing_profile_id: string; name: string } | undefined;
  if (!profile) {
    throw new MspAlgaPayProfileError('profile_not_found', 'Billing profile not found.');
  }

  const found = await findUsableConnection(knex, tenant);
  const connection = found?.connection ?? null;
  const enabledCaps = connection?.capabilities?.enabled ?? {};
  const connectionUsable = Boolean(connection && (enabledCaps.ach_debit === true || enabledCaps.card === true));
  const [hasDirectMandate, defaultCurrency, authz] = await Promise.all([
    hasDirectMandateForProfile(knex, tenant, billingProfileId),
    resolveDefaultCurrencyCode(knex, tenant, connection),
    connection
      ? (algapayTables(knex, tenant)
          .billingProfileAuthorizations()
          .where({ connection_id: connection.connection_id, billing_profile_id: billingProfileId })
          .first() as Promise<AlgapayBillingProfileAuthorizationRow | undefined>)
      : Promise.resolve(undefined),
  ]);

  return formatOverview({
    billingProfileId: profile.billing_profile_id,
    profileName: profile.name,
    authz: authz ?? null,
    hasDirectMandate,
    defaultCurrency,
    connectionUsable,
    autopayCapable: enabledCaps.autopay === true,
  });
}

export async function startMspAlgaPayBillingProfileSession(input: {
  knex: Knex;
  tenant: string;
  clientId: string;
  billingProfileId: string;
  purpose?: PayerSessionPurpose;
  now?: Date;
}): Promise<MspAlgaPaySessionResult> {
  const { knex, tenant, clientId, billingProfileId } = input;
  const now = input.now ?? new Date();
  const purpose: PayerSessionPurpose = input.purpose ?? 'autopay_authorization';
  const config = loadAlgaPayEnvConfig();

  const profile = await tenantDb(knex, tenant)
    .table('client_billing_profiles')
    .where({ client_id: clientId, billing_profile_id: billingProfileId, is_active: true })
    .first('billing_profile_id');
  if (!profile) {
    throw new MspAlgaPayProfileError('profile_not_found', 'Billing profile not found.');
  }

  if (await hasDirectMandateForProfile(knex, tenant, billingProfileId)) {
    throw new MspAlgaPayProfileError(
      'direct_mandate_active',
      'This billing profile has an active direct auto-pay mandate.',
    );
  }

  const found = await findUsableConnection(knex, tenant);
  if (!found) {
    throw new MspAlgaPayProfileError(
      'connection_unavailable',
      'AlgaPay connection is not ready.',
    );
  }
  const { connection, writerGeneration } = found;
  const enabledCaps = connection.capabilities?.enabled ?? {};
  const allowedMethods: PaymentMethodType[] = [];
  if (enabledCaps.ach_debit === true) allowedMethods.push('ach_debit');
  if (enabledCaps.card === true) allowedMethods.push('card');
  if (allowedMethods.length === 0) {
    throw new MspAlgaPayProfileError(
      'connection_unavailable',
      'No online payment methods are enabled on this AlgaPay connection.',
    );
  }
  if (purpose === 'autopay_authorization' && enabledCaps.autopay !== true) {
    throw new MspAlgaPayProfileError(
      'connection_unavailable',
      'AlgaPay auto-pay is not enabled on this connection.',
    );
  }
  const granted = new Set(connection.grants?.granted ?? []);
  if (!granted.has('customers:write')) {
    throw new MspAlgaPayProfileError(
      'connection_unavailable',
      'AlgaPay connection lacks required customer write permission.',
    );
  }

  const secretProvider = await getSecretProviderInstance();
  const secretName = `algapay_credentials_${connection.connection_id}`;
  const rawSecret = await secretProvider.getTenantSecret(tenant, secretName);
  if (!rawSecret) {
    throw new MspAlgaPayProfileError(
      'connection_unavailable',
      'AlgaPay connection credentials are unavailable.',
    );
  }
  let creds: { access_token: string; refresh_token: string; expires_at?: string };
  try {
    creds = JSON.parse(rawSecret);
  } catch {
    throw new MspAlgaPayProfileError(
      'connection_unavailable',
      'AlgaPay connection credentials could not be read.',
    );
  }

  const customerReference = deriveCustomerRef(config, tenant, billingProfileId);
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

  const sessionKey = `payer-session:${billingProfileId}:${randomUUID()}`;
  const executeWithToken = async (accessToken: string) => {
    const client = new AlgaPayClient({
      environment: config.environment,
      baseUrl: config.baseUrl,
      accessToken,
      writerGeneration,
    });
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
  };

  let remoteSession;
  try {
    remoteSession = await executeWithToken(creds.access_token);
  } catch (error) {
    if (error instanceof AlgaPayAuthError && error.code === 'token_expired' && creds.refresh_token) {
      const refreshClient = new AlgaPayClient({
        environment: config.environment,
        baseUrl: config.baseUrl,
      });
      const refreshed = await refreshClient.refreshCredentials({ refresh_token: creds.refresh_token });
      await secretProvider.setTenantSecret(tenant, secretName, JSON.stringify(refreshed));
      remoteSession = await executeWithToken(refreshed.access_token);
    } else {
      throw error;
    }
  }

  if (!isValidHostedUrl(remoteSession.hosted_url)) {
    throw new MspAlgaPayProfileError(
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
    } else if (existing.consent_status === 'revoked') {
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

export async function updateMspAlgaPayBillingProfilePolicy(input: {
  knex: Knex;
  tenant: string;
  clientId: string;
  billingProfileId: string;
  policy: UpdateAlgaPayAutopayPolicyInput;
  now?: Date;
}): Promise<MspAlgaPayBillingProfileOverview> {
  const { knex, tenant, clientId, billingProfileId, policy } = input;
  const now = input.now ?? new Date();
  const config = loadAlgaPayEnvConfig();

  return withTransaction(knex, async (trx) => {
    const profile = (await tenantDb(trx, tenant)
      .table('client_billing_profiles')
      .where({ client_id: clientId, billing_profile_id: billingProfileId, is_active: true })
      .first('billing_profile_id', 'name')) as { billing_profile_id: string; name: string } | undefined;
    if (!profile) {
      throw new MspAlgaPayProfileError('profile_not_found', 'Billing profile not found.');
    }

    if (await hasDirectMandateForProfile(trx, tenant, billingProfileId)) {
      throw new MspAlgaPayProfileError(
        'direct_mandate_active',
        'This billing profile has an active direct auto-pay mandate.',
      );
    }

    const found = await findUsableConnection(trx, tenant);
    if (!found) {
      throw new MspAlgaPayProfileError('connection_unavailable', 'AlgaPay connection is not ready.');
    }
    const { connection } = found;
    const defaultCurrency = await resolveDefaultCurrencyCode(trx, tenant, connection);
    const customerReference = deriveCustomerRef(config, tenant, billingProfileId);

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
      const nextAttemptAt = await computeEarliestNextAttempt(
        trx,
        tenant,
        connection.connection_id,
        billingProfileId,
        {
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
    return formatOverview({
      billingProfileId: profile.billing_profile_id,
      profileName: profile.name,
      authz,
      hasDirectMandate: false,
      defaultCurrency,
      connectionUsable: Boolean(enabledCaps.ach_debit === true || enabledCaps.card === true),
      autopayCapable: enabledCaps.autopay === true,
    });
  });
}

export async function revokeMspAlgaPayBillingProfileConsent(input: {
  knex: Knex;
  tenant: string;
  clientId: string;
  billingProfileId: string;
  actorUserId: string;
  reason?: string;
  now?: Date;
}): Promise<MspAlgaPayBillingProfileOverview> {
  const { knex, tenant, clientId, billingProfileId, actorUserId } = input;
  const now = input.now ?? new Date();
  const reason = input.reason?.trim() || 'Consent revoked by MSP billing administrator';

  return withTransaction(knex, async (trx) => {
    const profile = (await tenantDb(trx, tenant)
      .table('client_billing_profiles')
      .where({ client_id: clientId, billing_profile_id: billingProfileId })
      .first('billing_profile_id', 'name')) as { billing_profile_id: string; name: string } | undefined;
    if (!profile) {
      throw new MspAlgaPayProfileError('profile_not_found', 'Billing profile not found.');
    }

    const authz = (await algapayTables(trx, tenant)
      .billingProfileAuthorizations()
      .where({ billing_profile_id: billingProfileId, client_id: clientId })
      .orderBy('updated_at', 'desc')
      .forUpdate()
      .first()) as AlgapayBillingProfileAuthorizationRow | undefined;

    if (!authz) {
      throw new MspAlgaPayProfileError(
        'authorization_inactive',
        'No AlgaPay authorization exists for this billing profile.',
      );
    }

    const [updated] = (await algapayTables(trx, tenant)
      .billingProfileAuthorizations()
      .where({ connection_id: authz.connection_id, billing_profile_id: billingProfileId })
      .update({
        consent_status: 'revoked',
        revoked_at: authz.revoked_at ?? now,
        revoked_reason: authz.revoked_reason ?? reason,
        revoked_by_user_id: authz.revoked_by_user_id ?? actorUserId,
        next_attempt_at: null,
        updated_at: now,
      } as never)
      .returning('*')) as AlgapayBillingProfileAuthorizationRow[];

    await algapayTables(trx, tenant)
      .invoiceCapApprovals()
      .where({
        connection_id: authz.connection_id,
        billing_profile_id: billingProfileId,
        status: 'active',
      })
      .update({
        status: 'revoked',
        invalidated_at: now,
        invalidation_reason: 'consent_revoked',
        updated_at: now,
      } as never);

    if (authz.authorization_reference) {
      const idempotencyKey = `authz:revoke:${billingProfileId}:${authz.authorization_reference}`;
      await algapayTables(trx, tenant)
        .commandOutbox()
        .insert({
          tenant,
          connection_id: authz.connection_id,
          delegation_id: null,
          operation: 'authorization.revoke',
          idempotency_key: idempotencyKey,
          payload: {
            version: 1,
            billing_profile_id: billingProfileId,
            authorization_reference: authz.authorization_reference,
            reason,
            initiator_reference: deriveInitiatorRef(actorUserId),
          },
          status: 'pending',
          attempt_count: 0,
          next_attempt_at: now,
          created_at: now,
          updated_at: now,
        } as never)
        .onConflict(['tenant', 'connection_id', 'idempotency_key'])
        .ignore();
    }

    const connection = (await algapayTables(trx, tenant)
      .connections()
      .where({ connection_id: authz.connection_id })
      .first()) as AlgapayConnectionRow | undefined;
    const defaultCurrency = await resolveDefaultCurrencyCode(trx, tenant, connection ?? null);
    const enabledCaps = connection?.capabilities?.enabled ?? {};
    const hasDirect = await hasDirectMandateForProfile(trx, tenant, billingProfileId);

    return formatOverview({
      billingProfileId: profile.billing_profile_id,
      profileName: profile.name,
      authz: updated,
      hasDirectMandate: hasDirect,
      defaultCurrency,
      connectionUsable: Boolean(
        connection &&
          isConnectionUsable(connection) &&
          (enabledCaps.ach_debit === true || enabledCaps.card === true),
      ),
      autopayCapable: enabledCaps.autopay === true,
    });
  });
}

export function isAlgaPayConfigError(error: unknown): boolean {
  return error instanceof AlgaPayConfigurationError;
}
