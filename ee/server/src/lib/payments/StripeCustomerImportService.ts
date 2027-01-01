import { stripeAchFields, supportsStripeAchCurrency } from './stripeAchEligibility';
import { createHash } from 'node:crypto';
import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { getConnection, tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { resolveInvoiceBillingRecipient } from '@alga-psa/billing/services/invoiceBillingRecipientService';
import { createClientBillingProfileRecord } from '@alga-psa/shared/billingClients/billingProfiles';
import { createClientWithDefaults } from '@alga-psa/shared/models/clientCreation';
import { createStripePaymentProvider } from './StripePaymentProvider';
import { isPaymentCustomerLinkViolation } from './paymentCustomerLink';
import {
  classifyImport,
  importMetadata,
  ownershipOf,
  matchCustomers,
  rowFingerprint,
  type AlgaState,
  type ImportInputRow,
  type MatchCandidate,
  type MatchOutcome,
  type RowPlan,
  type RowTarget,
  type StripeCustomerSnapshot,
} from './stripeImportClassifier';
import { redactAlgaState, redactCustomer } from './stripeImportRedaction';

/** The slice of the Stripe provider the import needs; injectable for tests. */
export interface StripeImportGateway {
  getVerifiedAccountId?(): Promise<string>;
  getCustomerImportSnapshot(customerId: string): Promise<StripeCustomerSnapshot | null>;
  listCustomersForImport(): Promise<{ customers: StripeCustomerSnapshot[]; truncated: boolean }>;
  updateCustomerMetadata(customerId: string, metadata: Record<string, string>, idempotencyKey: string): Promise<Record<string, string>>;
  updateSavedPaymentMethodMetadata(externalId: string, metadata: Record<string, string>): Promise<Record<string, string>>;
  capabilities(): { supportedCurrencies: string[] };
}

/** Stripe's default limit is ~100 req/s live; each snapshot is 4 calls, so keep the fan-out small. */
export const SNAPSHOT_CONCURRENCY = 5;

/** Runs `fn` over `items` with at most `limit` in flight, preserving order. First rejection rejects. */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export type ImportRowStatus = 'imported' | 'unchanged' | 'changed' | 'skipped' | 'failed';
export type ImportEnrollmentStatus = 'enrolled' | 'not-requested' | 'not-eligible' | 'already-enrolled' | 'failed';

/** One row as the reviewer saw it. `digest` is `rowFingerprint` of the plan on their screen. */
export interface ReviewedImportRow {
  rowId: string;
  customerId: string;
  target: RowTarget;
  digest: string;
  /** The reviewer confirmed the client authorized recurring payments. */
  attested?: boolean;
}

export interface ImportRowResult {
  rowId: string;
  customerId: string;
  status: ImportRowStatus;
  reason?: string;
  methodsImported: number;
  enrollment: ImportEnrollmentStatus;
  customerName: string | null;
  clientName: string | null;
  profileName: string | null;
  /** Where the row points now, including records created for it, even if it then failed. */
  clientId?: string;
  billingProfileId?: string;
  createdClient?: { clientId: string; name: string };
  createdProfile?: { billingProfileId: string; name: string };
  bankMethodsRequireUsd?: boolean;
  error?: string;
}

export interface StripeCustomerRead {
  customerId: string;
  /** Null when Stripe has no such customer, or the read failed (see `error`). */
  snapshot: StripeCustomerSnapshot | null;
  error?: string;
}

/**
 * Where an invoice has no billing email, so its payment link would fail. Ids only: no addresses.
 * Kept out of `AlgaState` and `RowPlan` so that editing an email never marks a reviewed row as changed.
 */
export interface BillingEmailGaps {
  /** Active billing profiles that resolve to no recipient. */
  billingProfileIds: string[];
  /** Clients whose own sources give no recipient, which is what a new billing profile inherits. */
  clientIds: string[];
}

/** An active profile, or a client that has no profile at all (`billingProfileId` is then empty). */
interface RecipientTarget {
  clientId: string;
  billingProfileId: string;
  clientName: string;
  profileName: string;
}

export interface StripeImportReview {
  /** Listed customers, without payment methods. */
  customers: StripeCustomerSnapshot[];
  matches: Record<string, MatchOutcome>;
  truncated: boolean;
  alga: AlgaState;
  billingEmailGaps: BillingEmailGaps;
}

/** Enrolls via the existing setClientAutopay path; supplied by the (authenticated) server action. */
export type EnrollCallback = (row: RowPlan, paymentMethodId: string) => Promise<void>;

export interface ImportExecuteOptions {
  permissions: AlgaState['permissions'];
  actorUserId?: string;
  enroll?: EnrollCallback;
  /** Called after the client is committed, as `createClientWithDefaults` leaves events to its caller. */
  onClientCreated?: (client: { clientId: string; clientName: string; createdAt: string }) => Promise<void>;
}

const CUSTOMER_ID = /^cus_[A-Za-z0-9]+$/;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Client property holding `{ [customerId]: billingProfileId }` for records an import made and has not yet linked. */
const PENDING_IMPORT_KEY = 'stripe_import';

function parseProperties(value: unknown): Record<string, any> {
  if (typeof value === 'string') {
    try { return parseProperties(JSON.parse(value)); } catch { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, any>) } : {};
}

class ImportAbort extends Error {
  constructor(readonly reason: string) { super(reason); }
}

/** Ownership moved after the row was judged; reported like any other change since the review. */
class ImportStale extends ImportAbort {}

/** Throws unless every expected key/value is present in what Stripe says it stored. */
function assertStamped(what: string, id: string, expected: Record<string, string>, returned: Record<string, string> | null | undefined): void {
  const missing = Object.entries(expected).filter(([key, value]) => returned?.[key] !== value).map(([key]) => key);
  if (missing.length > 0) {
    throw new Error(`Stripe did not persist the import metadata on ${what} ${id} (missing or mismatched: ${missing.join(', ')}); nothing was imported for this row`);
  }
}

/**
 * Idempotency key for the customer stamp. Stripe replays the cached response for a reused key for ~24h, so the key must
 * differ per import attempt (attemptId) yet stay stable for retries inside one attempt. Always well under Stripe's 255 chars.
 */
export function customerStampIdempotencyKey(tenantId: string, row: Pick<RowPlan, 'customerId' | 'clientId' | 'billingProfileId'>, attemptId: string, stamp: Record<string, string>): string {
  const stampHash = createHash('sha256').update(JSON.stringify(Object.entries(stamp).sort())).digest('hex').slice(0, 16);
  return `alga_import:${tenantId}:${row.customerId}:${row.clientId}:${row.billingProfileId}:${attemptId}:${stampHash}`;
}

export class StripeCustomerImportService {
  readonly accountId: string;
  constructor(
    private readonly tenantId: string,
    private readonly knex: Knex,
    private readonly gateway: StripeImportGateway,
    accountId: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!accountId) throw new Error('stripe-import/account-unbound');
    this.accountId = accountId;
  }

  static async create(tenantId: string): Promise<StripeCustomerImportService> {
    const gateway = createStripePaymentProvider(tenantId) as unknown as StripeImportGateway;
    const accountId = await gateway.getVerifiedAccountId?.();
    if (!accountId) throw new Error('stripe-import/no-tenant-stripe-account');
    return new StripeCustomerImportService(tenantId, await getConnection(), gateway, accountId);
  }

  private table(name: string, knex: Knex | Knex.Transaction = this.knex) {
    return tenantDb(knex, this.tenantId).table(name);
  }

  async loadAlgaState(permissions: AlgaState['permissions'] = { createClient: false, createProfile: false }): Promise<AlgaState> {
    const [clients, profiles, mappings, methods, enrollments, billingSettings] = await Promise.all([
      this.table('clients').select('client_id', 'client_name', 'is_inactive', 'default_currency_code', 'properties'),
      this.table('client_billing_profiles').select('client_id', 'billing_profile_id', 'name', 'is_active', 'is_default'),
      this.table('client_payment_customers').where({ provider_type: 'stripe' }).select('client_id', 'billing_profile_id', 'external_customer_id'),
      this.table('payment_methods').where({ provider_type: 'stripe' })
        .select('payment_method_id', 'external_payment_method_id', 'client_id', 'billing_profile_id', 'is_default', 'is_deleted', 'status', 'type', 'stripe_mandate_id'),
      this.table('billing_profile_autopay').where({ is_enabled: true }).select('billing_profile_id'),
      this.table('default_billing_settings').select('default_currency_code').first(),
    ]);
    // Same currency chain as SavedPaymentMethodService.startSetup, minus columns billing profiles do not have.
    const clientStates = clients.map((c: any) => ({
      clientId: c.client_id, clientName: c.client_name, isInactive: !!c.is_inactive,
      currency: String(c.default_currency_code ?? process.env.DEFAULT_CURRENCY ?? '').toLowerCase() || null,
    }));
    const byId = new Map(clientStates.map((c) => [c.clientId, c]));
    return {
      tenantId: this.tenantId,
      accountId: this.accountId,
      clients: clientStates,
      profiles: profiles.flatMap((p: any) => {
        const client = byId.get(p.client_id);
        return client ? [{
          clientId: p.client_id, billingProfileId: p.billing_profile_id, clientName: client.clientName, profileName: p.name,
          isActive: p.is_active !== false, isDefault: !!p.is_default, currency: client.currency,
        }] : [];
      }),
      mappings: mappings.map((m: any) => ({ clientId: m.client_id, billingProfileId: m.billing_profile_id, customerId: m.external_customer_id })),
      paymentMethods: methods.filter((m: any) => m.external_payment_method_id).map((m: any) => ({
        paymentMethodId: m.payment_method_id, externalPaymentMethodId: m.external_payment_method_id, clientId: m.client_id,
        billingProfileId: m.billing_profile_id, isDefault: !!m.is_default, isDeleted: !!m.is_deleted, status: m.status, type: m.type, mandateId: m.stripe_mandate_id,
      })),
      enrolledProfileIds: enrollments.map((e: any) => e.billing_profile_id),
      supportedCurrencies: this.gateway.capabilities().supportedCurrencies.map((code) => code.toUpperCase()),
      now: this.now(),
      // The currency `createClientWithDefaults` assigns.
      newClientCurrency: String((billingSettings as any)?.default_currency_code || 'USD').toLowerCase(),
      pendingImports: clients.flatMap((c: any) => Object.entries(parseProperties(c.properties)[PENDING_IMPORT_KEY] ?? {})
        .map(([customerId, billingProfileId]) => ({ customerId, clientId: c.client_id, billingProfileId: String(billingProfileId) }))),
      permissions,
    };
  }

  /** Lists and matches every customer. Writes nothing and reads no payment methods. */
  async review(permissions: AlgaState['permissions']): Promise<StripeImportReview> {
    const [alga, listing] = await Promise.all([this.loadAlgaState(permissions), this.gateway.listCustomersForImport()]);
    const activeCounts = new Map<string, number>();
    for (const p of alga.profiles) if (p.isActive) activeCounts.set(p.clientId, (activeCounts.get(p.clientId) ?? 0) + 1);
    const inactive = new Set(alga.clients.filter((c) => c.isInactive).map((c) => c.clientId));
    const mapped = new Set(alga.mappings.map((m) => m.billingProfileId));
    const resolved = await this.resolveRecipients(this.recipientTargets(alga));
    const candidates = resolved.map(({ target, recipient }): MatchCandidate => ({
      clientId: target.clientId, billingProfileId: target.billingProfileId, clientName: target.clientName, profileName: target.profileName,
      email: recipient.recipientEmail || null, mapped: mapped.has(target.billingProfileId), clientInactive: inactive.has(target.clientId),
      clientActiveProfileCount: activeCounts.get(target.clientId) ?? 1,
    }));
    const matches = matchCustomers({ tenantId: this.tenantId, accountId: this.accountId, customers: listing.customers, candidates, mappings: alga.mappings, pendingImports: alga.pendingImports });
    return { customers: listing.customers, matches, truncated: listing.truncated, alga, billingEmailGaps: await this.gapsFrom(alga, resolved) };
  }

  /** The gaps as they stand now; an import can create clients and billing profiles. */
  async billingEmailGaps(alga: AlgaState): Promise<BillingEmailGaps> {
    return this.gapsFrom(alga, await this.resolveRecipients(this.recipientTargets(alga)));
  }

  private recipientTargets(alga: AlgaState): RecipientTarget[] {
    const withProfiles = new Set(alga.profiles.map((p) => p.clientId));
    return [
      ...alga.profiles.filter((p) => p.isActive),
      ...alga.clients.filter((c) => !withProfiles.has(c.clientId))
        .map((c) => ({ clientId: c.clientId, billingProfileId: '', clientName: c.clientName, profileName: c.clientName })),
    ];
  }

  private resolveRecipients(targets: RecipientTarget[]) {
    return mapWithConcurrency(targets, SNAPSHOT_CONCURRENCY, async (target) => ({
      target,
      recipient: await resolveInvoiceBillingRecipient({ knexOrTrx: this.knex, tenantId: this.tenantId, clientId: target.clientId, billingProfileId: target.billingProfileId || null }),
    }));
  }

  private async gapsFrom(alga: AlgaState, resolved: Awaited<ReturnType<StripeCustomerImportService['resolveRecipients']>>): Promise<BillingEmailGaps> {
    const billingProfileIds: string[] = [];
    /** Client id to whether its own sources give no email, where the resolutions so far settle it. */
    const clientGap = new Map<string, boolean>();
    for (const { target, recipient } of resolved) {
      const source = recipient.recipientSource;
      if (source === 'none' && target.billingProfileId) billingProfileIds.push(target.billingProfileId);
      // 'none' means the profile and then the client had nothing. A `profile_*` source never reached the client.
      if (!source.startsWith('profile_')) clientGap.set(target.clientId, source === 'none');
    }
    // Left over: every active profile has its own email, or the client has only inactive profiles.
    const unsettled = alga.clients.filter((c) => !clientGap.has(c.clientId))
      .map((c) => ({ clientId: c.clientId, billingProfileId: '', clientName: c.clientName, profileName: c.clientName }));
    for (const { target, recipient } of await this.resolveRecipients(unsettled)) {
      clientGap.set(target.clientId, recipient.recipientSource === 'none');
    }
    return { billingProfileIds, clientIds: [...clientGap].filter(([, gap]) => gap).map(([clientId]) => clientId) };
  }

  /** Full reads of the given customers. One failure never fails the others. */
  async readCustomers(customerIds: string[]): Promise<StripeCustomerRead[]> {
    const ids = [...new Set(customerIds)];
    return mapWithConcurrency(ids, SNAPSHOT_CONCURRENCY, async (customerId): Promise<StripeCustomerRead> => {
      if (!CUSTOMER_ID.test(customerId)) return { customerId, snapshot: null };
      try {
        return { customerId, snapshot: await this.gateway.getCustomerImportSnapshot(customerId) };
      } catch (error) {
        logger.warn('[StripeCustomerImport] Customer read failed', { tenantId: this.tenantId, customerId, error });
        return { customerId, snapshot: null, error: errorText(error) };
      }
    });
  }

  /**
   * Rechecks each reviewed row against current AlgaPSA and Stripe state and applies the
   * ones that are still what the reviewer saw. Rows are independent; one failure never
   * aborts the rest. Enrollment happens only for attested rows that are `enrollable`.
   */
  async execute(rows: ReviewedImportRow[], options: ImportExecuteOptions): Promise<ImportRowResult[]> {
    const alga = await this.loadAlgaState(options.permissions);
    const reads = new Map((await this.readCustomers(rows.map((row) => row.customerId))).map((read) => [read.customerId, read]));
    const inputs: ImportInputRow[] = rows.map((row) => ({
      rowId: row.rowId, customerId: row.customerId, target: row.target, pending: !!reads.get(row.customerId)?.error,
    }));
    const customers = [...reads.values()].flatMap((read) => (read.snapshot ? [read.snapshot] : []));
    const plan = classifyImport({ rows: inputs, customers, alga }).rows;
    // The same rules over the same redacted inputs the browser had.
    const seen = classifyImport({ rows: inputs, customers: customers.map(redactCustomer), alga: redactAlgaState(alga) }).rows;

    const results: ImportRowResult[] = [];
    const attemptId = uuidv4();
    /** New clients made in this run, by the placeholder id their rows share. */
    const createdClients = new Map<string, { clientId: string; name: string }>();
    for (const [index, reviewed] of rows.entries()) {
      let row = plan[index];
      const result: ImportRowResult = {
        rowId: reviewed.rowId, customerId: reviewed.customerId, status: 'unchanged', methodsImported: 0, enrollment: 'not-requested',
        customerName: row.customerName ?? row.customerEmail, clientName: row.clientName, profileName: row.profileName,
      };
      results.push(result);
      try {
        const read = reads.get(reviewed.customerId);
        if (read?.error) throw new Error(read.error);
        const refused = seen[index].reason?.startsWith('permission-');
        const stale = !refused && rowFingerprint(seen[index]) !== reviewed.digest;
        if (stale || row.action === 'blocked' || row.action === 'needs-choice' || row.action === 'not-importing') {
          result.status = stale ? 'changed' : 'skipped';
          result.reason = seen[index].reason;
          if (reviewed.attested) result.enrollment = 'not-eligible';
          continue;
        }
        const bankMethods = row.methods.filter((method) => method.bank && (method.action === 'import' || method.action === 'already-imported'));
        if (bankMethods.length) {
          // A mandate can be revoked while earlier rows are being applied: read this customer once more.
          const fresh = await this.gateway.getCustomerImportSnapshot(row.customerId);
          const again = classifyImport({ rows: inputs, customers: [...customers.filter((c) => c.id !== row.customerId), ...(fresh ? [fresh] : [])], alga }).rows[index];
          if (rowFingerprint(again) !== rowFingerprint(row)) {
            result.status = 'changed';
            continue;
          }
          if (bankMethods.some((method) => method.usdRequiredForAutopay)) result.bankMethodsRequireUsd = true;
        }
        const makesRecords = !!row.newClient || row.newProfileName !== undefined;
        const link = async () => {
          let created = false;
          if (makesRecords) {
            // Committed before the Stripe stamp, which needs the ids; a later failure leaves them for the retry.
            const made = await this.createRecords(row, alga, createdClients, options, result);
            row = { ...row, clientId: made.clientId, billingProfileId: made.billingProfileId, clientName: made.clientName, profileName: made.profileName };
            result.clientName = row.clientName;
            result.profileName = row.profileName;
            created = true;
          }
          result.clientId = row.clientId;
          result.billingProfileId = row.billingProfileId;
          if (row.action === 'adopt') {
            await this.assertCurrentOwnership(row);
            const marked = created || alga.pendingImports.some((item) => item.customerId === row.customerId);
            result.methodsImported = await this.applyRow(row, attemptId, marked);
            result.status = 'imported';
          }
        };
        if (makesRecords || row.action === 'adopt') await this.withCustomerLock(row.customerId, link);
        else await link();
        if (reviewed.attested) {
          // An enrollment failure must not mask a successful import.
          try {
            result.enrollment = await this.enrollRow(row, options.enroll);
          } catch (error) {
            logger.error('[StripeCustomerImport] Enrollment failed', { tenantId: this.tenantId, rowId: row.rowId, error });
            result.enrollment = 'failed';
            result.error = errorText(error);
          }
        }
      } catch (error) {
        logger.error('[StripeCustomerImport] Row failed', { tenantId: this.tenantId, rowId: reviewed.rowId, error });
        result.status = error instanceof ImportStale ? 'changed' : 'failed';
        if (error instanceof ImportStale && reviewed.attested) result.enrollment = 'not-eligible';
        if (error instanceof ImportAbort) result.reason = error.reason;
        else result.error = errorText(error);
      }
    }
    return results;
  }

  /**
   * Reads the customer again and refuses when it, or a payment method this row is about to
   * adopt or enrol, is no longer attached to it or now carries another owner's stamp.
   */
  private async assertCurrentOwnership(row: RowPlan, enrollmentMethodId?: string): Promise<void> {
    const customer = await this.gateway.getCustomerImportSnapshot(row.customerId);
    const belongsElsewhere = (metadata: Record<string, string>) =>
      ownershipOf(metadata, this.tenantId, this.accountId, row.clientId, row.billingProfileId) === 'claimed-by-other';
    if (!customer || customer.deleted || belongsElsewhere(customer.metadata)) {
      throw new ImportStale('customer-metadata-owned-by-other');
    }
    const selected = enrollmentMethodId ? [enrollmentMethodId] : row.methods
      .filter((method) => method.action === 'import' || (method.action === 'already-imported' && (method.needsMetadataStamp || method.setAsDefault)))
      .map((method) => method.externalPaymentMethodId);
    for (const methodId of selected) {
      const method = customer.paymentMethods.find((candidate) => candidate.id === methodId);
      const attached = method?.type === 'card' ? !!method.card
        : method?.type === 'us_bank_account' && method.bank?.customerId === customer.id;
      if (!method || !attached || belongsElsewhere(method.metadata)) {
        throw new ImportStale('customer-metadata-owned-by-other');
      }
    }
  }

  /**
   * Lets one import at a time create records for, stamp and link a Stripe customer. The unique index alone
   * would refuse a loser only after it had already written to Stripe and committed its new records.
   */
  private async withCustomerLock(customerId: string, work: () => Promise<void>): Promise<void> {
    // Transaction-level because PgBouncer pools per transaction; `try` so a loser holds no connection while it waits.
    const claim = async (conn: Knex) => {
      const { rows } = await conn.raw('SELECT pg_try_advisory_xact_lock(hashtextextended(?, 0)) AS locked',
        [`stripe-customer-link:${this.tenantId}:${customerId}`]);
      if (!rows[0]?.locked) throw new ImportStale('customer-import-in-progress');
    };
    // A caller's transaction already owns the lock until it ends; a second one would be nested under it.
    if (this.knex.isTransaction) {
      await claim(this.knex);
      return work();
    }
    // Writes nothing, so rolling it back is always safe.
    const lock = await this.knex.transaction();
    try {
      await claim(lock);
      await work();
    } finally {
      await lock.rollback().catch((error) => logger.warn('[StripeCustomerImport] Customer lock release failed', { tenantId: this.tenantId, customerId, error }));
    }
  }

  /** Creates what the row asks for, in one transaction, and records which customer it was for. */
  private async createRecords(
    row: RowPlan,
    alga: AlgaState,
    createdClients: Map<string, { clientId: string; name: string }>,
    options: ImportExecuteOptions,
    result: ImportRowResult,
  ) {
    const shared = row.newClient ? createdClients.get(row.clientId) : undefined;
    const needsClient = !!row.newClient && !shared;
    const needsProfile = row.newProfileName !== undefined;
    if ((needsClient && !options.permissions.createClient) || (needsProfile && !options.permissions.createProfile)) {
      throw new ImportAbort(needsClient && !options.permissions.createClient ? 'permission-create-client' : 'permission-create-profile');
    }

    const made = await this.knex.transaction(async (trx) => {
      let clientId = shared?.clientId ?? row.clientId;
      let clientName = shared?.name ?? row.clientName ?? '';
      let createdAt: string | undefined;
      // Nothing is made for a customer that has been linked since the rows were judged.
      const linked = await this.table('client_payment_customers', trx)
        .where({ external_customer_id: row.customerId, provider_type: 'stripe' }).first('billing_profile_id');
      if (linked) throw new ImportStale('customer-claimed-by-other');
      if (needsClient) {
        const { name, billingEmail } = row.newClient!;
        const taken = await this.table('clients', trx).whereRaw('lower(client_name) = ?', [name.toLowerCase()]).first('client_id');
        if (taken) throw new ImportAbort('client-name-taken');
        const client = await createClientWithDefaults(trx, this.tenantId, {
          client_name: name, client_type: 'company', billing_email: billingEmail || null, is_inactive: false,
        } as any, { defaultCurrencyCode: alga.newClientCurrency.toUpperCase() });
        clientId = client.client_id;
        clientName = client.client_name;
        createdAt = client.created_at ? new Date(client.created_at).toISOString() : new Date().toISOString();
      }
      // Serializes profile creation for this client, so the name check below holds.
      const client = await this.table('clients', trx).where({ client_id: clientId }).forUpdate().first('client_id', 'properties');
      if (!client) throw new ImportAbort('client-not-found');

      let billingProfileId: string;
      let profileName: string;
      if (needsProfile) {
        const taken = await this.table('client_billing_profiles', trx).where({ client_id: clientId })
          .whereRaw('lower(name) = ?', [row.newProfileName!.toLowerCase()]).first('billing_profile_id');
        if (taken) throw new ImportAbort('profile-name-taken');
        const profile = await createClientBillingProfileRecord(trx, this.tenantId, { clientId, name: row.newProfileName!, userId: options.actorUserId });
        billingProfileId = profile.billing_profile_id;
        profileName = profile.name;
      } else {
        const profile = await this.table('client_billing_profiles', trx).where({ client_id: clientId, is_default: true }).first('billing_profile_id', 'name');
        billingProfileId = profile.billing_profile_id;
        profileName = profile.name;
      }

      // Neither name nor email has to survive an edit for the next review to find this again.
      const properties = parseProperties(client.properties);
      properties[PENDING_IMPORT_KEY] = { ...properties[PENDING_IMPORT_KEY], [row.customerId]: billingProfileId };
      await this.table('clients', trx).where({ client_id: clientId }).update({ properties: JSON.stringify(properties) });
      return { clientId, clientName, billingProfileId, profileName, createdAt };
    });

    if (needsClient) {
      result.createdClient = { clientId: made.clientId, name: made.clientName };
      createdClients.set(row.clientId, { clientId: made.clientId, name: made.clientName });
      await options.onClientCreated?.({ clientId: made.clientId, clientName: made.clientName, createdAt: made.createdAt! })
        .catch((error) => logger.warn('[StripeCustomerImport] CLIENT_CREATED publish failed', { tenantId: this.tenantId, clientId: made.clientId, error }));
    }
    if (needsProfile) result.createdProfile = { billingProfileId: made.billingProfileId, name: made.profileName };
    return made;
  }

  /**
   * Throws unless the row's profile is still there to take this customer. Rows are applied one at a
   * time after state was loaded, so an invoice payment link can claim either side in between.
   * Inside a transaction the profile row is locked.
   */
  private async assertStillOwned(row: RowPlan, trx?: Knex.Transaction) {
    const profiles = this.table('client_billing_profiles', trx).where({ client_id: row.clientId, billing_profile_id: row.billingProfileId });
    const profile = await (trx ? profiles.forUpdate() : profiles).first();
    if (!profile) throw new ImportStale('profile-not-found');
    if (!profile.is_active) throw new ImportStale('profile-inactive');
    const mapping = await this.table('client_payment_customers', trx)
      .where({ billing_profile_id: row.billingProfileId, provider_type: 'stripe' }).first('external_customer_id');
    if (mapping && mapping.external_customer_id !== row.customerId) throw new ImportStale('profile-mapped-to-other-customer');
    const elsewhere = await this.table('client_payment_customers', trx).where({ external_customer_id: row.customerId, provider_type: 'stripe' })
      .whereNot('billing_profile_id', row.billingProfileId).first('billing_profile_id');
    if (elsewhere) throw new ImportStale('customer-claimed-by-other');
    return profile;
  }

  private async applyRow(row: RowPlan, attemptId: string, clearPending = false): Promise<number> {
    const stamp = importMetadata(this.tenantId, row.clientId, row.billingProfileId, this.accountId);

    // Adoption order is mandatory (1): stamp the Stripe customer BEFORE any local mapping exists.
    // getOrCreateCustomer only reuses a cus_ whose metadata matches exactly; otherwise it overwrites
    // the mapping and orphans the customer.
    await this.assertStillOwned(row);
    if (row.needsCustomerStamp) {
      const stored = await this.gateway.updateCustomerMetadata(row.customerId, stamp, customerStampIdempotencyKey(this.tenantId, row, attemptId, stamp));
      // A replayed or no-op update must never be reported as imported: verify the stamp really landed.
      assertStamped('customer', row.customerId, stamp, stored);
    }
    const methods = row.methods.filter((method) => method.action === 'import' || (method.action === 'already-imported' && method.needsMetadataStamp));
    for (const method of methods) {
      const storedMethod = await this.gateway.updateSavedPaymentMethodMetadata(method.externalPaymentMethodId, stamp);
      assertStamped('payment method', method.externalPaymentMethodId, stamp, storedMethod);
    }

    // Adoption order (2): local writes, one transaction per row.
    let imported = 0;
    const ts = new Date().toISOString();
    await this.knex.transaction(async (trx) => {
      const profile = await this.assertStillOwned(row, trx);
      if (methods.some(method => method.bank) || row.methods.some(method => method.bank && method.setAsDefault)) {
        const client = await this.table('clients', trx).where({ client_id: row.clientId }).first('default_currency_code');
        const actualCurrency = profile.currency_code ?? client?.default_currency_code ?? process.env.DEFAULT_CURRENCY;
        if (String(actualCurrency ?? '').toLowerCase() !== row.currency?.toLowerCase()) {
          throw new Error('The billing profile changed. Review the import again.');
        }
      }
      if (row.needsMapping) {
        await this.table('client_payment_customers', trx).insert({
          tenant: this.tenantId, client_id: row.clientId, billing_profile_id: row.billingProfileId, provider_type: 'stripe',
          external_customer_id: row.customerId, email: row.customerEmail, metadata: { name: row.customerName, source: 'alga_import', stripe_account_id: this.accountId },
          updated_at: trx.fn.now(),
        } as any).onConflict(['tenant', 'client_id', 'billing_profile_id', 'provider_type'])
          .merge(['external_customer_id', 'email', 'metadata', 'updated_at']);
      }
      for (const card of row.methods.filter((method) => method.action === 'import')) {
        if (card.bank) {
          const bank = card.bank;
          const fields = stripeAchFields(bank.evidence);
          const inserted = await trx.raw(
            `INSERT INTO payment_methods (tenant, payment_method_id, client_id, billing_profile_id, type, last4, fingerprint,
               is_default, is_deleted, provider_type, external_payment_method_id, external_customer_id, status,
               bank_name, bank_account_type, bank_verification_status, stripe_setup_intent_id, stripe_mandate_id,
               mandate_accepted_at, mandate_acceptance_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'bank_account', ?, ?, false, false, 'stripe', ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (tenant, provider_type, external_payment_method_id) WHERE external_payment_method_id IS NOT NULL
             DO NOTHING`,
            [this.tenantId, uuidv4(), row.clientId, row.billingProfileId, bank.last4, bank.fingerprint,
              card.externalPaymentMethodId, row.customerId, bank.name, bank.accountType, fields.bank_verification_status,
              fields.stripe_setup_intent_id, fields.stripe_mandate_id, fields.mandate_accepted_at, fields.mandate_acceptance_type, ts, ts],
          );
          if (inserted.rowCount !== 1) {
            const existing = await this.table('payment_methods', trx).where({ provider_type: 'stripe', external_payment_method_id: card.externalPaymentMethodId }).first();
            if (!existing || existing.client_id !== row.clientId || existing.billing_profile_id !== row.billingProfileId
              || existing.external_customer_id !== row.customerId || existing.is_deleted || existing.status !== 'active'
              || existing.stripe_mandate_id !== fields.stripe_mandate_id) throw new Error('The bank method changed. Review the import again.');
          }
          imported += inserted.rowCount;
          continue;
        }
        // Row shape mirrors SavedPaymentMethodService.completeSetup exactly (exp_* as strings, status 'active').
        // The conflict target is a PARTIAL unique index, so the predicate must be repeated for Postgres to infer it.
        // New rows are never default here: the unique default-per-profile index forces a second pass below.
        await trx.raw(
          `INSERT INTO payment_methods (tenant, payment_method_id, client_id, billing_profile_id, type, last4, exp_month, exp_year,
             is_default, is_deleted, provider_type, external_payment_method_id, external_customer_id, brand, fingerprint, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'credit_card', ?, ?, ?, false, false, 'stripe', ?, ?, ?, ?, 'active', ?, ?)
           ON CONFLICT (tenant, provider_type, external_payment_method_id) WHERE external_payment_method_id IS NOT NULL
           DO UPDATE SET client_id = EXCLUDED.client_id, billing_profile_id = EXCLUDED.billing_profile_id, type = EXCLUDED.type,
             last4 = EXCLUDED.last4, exp_month = EXCLUDED.exp_month, exp_year = EXCLUDED.exp_year, brand = EXCLUDED.brand,
             fingerprint = EXCLUDED.fingerprint, external_customer_id = EXCLUDED.external_customer_id,
             is_deleted = false, is_default = false, status = 'active', updated_at = EXCLUDED.updated_at`,
          [this.tenantId, uuidv4(), row.clientId, row.billingProfileId, card.last4, card.expMonth, card.expYear,
            card.externalPaymentMethodId, row.customerId, card.brand, card.fingerprint, ts, ts],
        );
        imported += 1;
      }
      if (clearPending) {
        // The mapping is now the record of where this customer belongs.
        const client = await this.table('clients', trx).where({ client_id: row.clientId }).forUpdate().first('properties');
        const properties = parseProperties(client?.properties);
        const pending = { ...properties[PENDING_IMPORT_KEY] };
        delete pending[row.customerId];
        if (Object.keys(pending).length) properties[PENDING_IMPORT_KEY] = pending;
        else delete properties[PENDING_IMPORT_KEY];
        await this.table('clients', trx).where({ client_id: row.clientId }).update({ properties: JSON.stringify(properties) });
      }
      // Second pass: exactly one default per profile. Only set when the profile still has none.
      const defaultMethod = row.methods.find((method) => method.setAsDefault);
      if (defaultMethod) {
        const hasDefault = await this.table('payment_methods', trx)
          .where({ client_id: row.clientId, billing_profile_id: row.billingProfileId, is_default: true, is_deleted: false }).first();
        if (!hasDefault) {
          await this.table('payment_methods', trx)
            .where({ provider_type: 'stripe', external_payment_method_id: defaultMethod.externalPaymentMethodId, is_deleted: false,
              client_id: row.clientId, billing_profile_id: row.billingProfileId })
            .modify((query) => { if (defaultMethod.bank) query.where({ status: 'active', stripe_mandate_id: defaultMethod.bank.evidence.authorization?.mandateId }); })
            .update({ is_default: true, updated_at: trx.fn.now() });
        }
      }
    }).catch((error) => {
      // A payment link, which takes no lock, can link the customer first. Everything above has rolled back.
      if (isPaymentCustomerLinkViolation(error)) throw new ImportStale('customer-claimed-by-other');
      throw error;
    });
    return imported;
  }

  private async enrollRow(row: RowPlan, enroll?: EnrollCallback): Promise<ImportEnrollmentStatus> {
    if (row.alreadyEnrolled) return 'already-enrolled';
    if (!row.enrollable || !row.enrollmentExternalPaymentMethodId || (row.action !== 'adopt' && row.action !== 'already-imported')) return 'not-eligible';
    if (!enroll) throw new Error('Enrollment requested but no enrollment handler was provided');
    await this.assertCurrentOwnership(row, row.enrollmentExternalPaymentMethodId);
    const method = await this.table('payment_methods').where({
      provider_type: 'stripe', external_payment_method_id: row.enrollmentExternalPaymentMethodId,
      external_customer_id: row.customerId, client_id: row.clientId, billing_profile_id: row.billingProfileId, is_deleted: false,
    }).first();
    if (!method || method.status !== 'active') return 'not-eligible';
    if (method.type === 'bank_account') {
      const approved = row.methods.find(candidate => candidate.externalPaymentMethodId === method.external_payment_method_id)?.bank;
      const client = await this.table('clients').where({ client_id: row.clientId }).first('default_currency_code');
      if (!approved?.evidence.authorization || method.stripe_mandate_id !== approved.evidence.authorization.mandateId
        || !supportsStripeAchCurrency(client?.default_currency_code ?? process.env.DEFAULT_CURRENCY)) return 'not-eligible';
    }
    await enroll(row, String(method.payment_method_id));
    return 'enrolled';
  }
}
