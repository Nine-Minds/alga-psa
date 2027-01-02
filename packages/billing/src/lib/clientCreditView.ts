/**
 * Read model of one client's refunds and credit, narrowed to a set of billing
 * profiles in SQL. The caller resolves who is asking; nothing here reads a
 * session. Rows leave through `clientCreditProjection`.
 *
 * An ordinary record with no billing profile belongs to the default profile.
 * Refund records always carry a profile and must match it exactly.
 */
import { tenantDb } from '@alga-psa/db';
import { restrictToInvoiceScope } from '@alga-psa/shared/billingClients/portalInvoiceScope';
import { resolveCreditDrawdownPolicy } from '@shared/billingClients/billingSettings';
import type { Knex } from 'knex';
import { computeBalanceDue } from './balanceDue';
import { restrictRefundCreditEligibility } from './creditBalance';
import {
  CLIENT_CREDIT_ISSUANCE_TYPES,
  clientCreditEventKind,
  isClientCreditIssuanceType,
  projectClientCreditEvent,
  projectCreditDescription,
  projectInvoiceRef,
  projectPaymentMethod,
  type ClientCreditBalance,
  type ClientCreditEvent,
  type ClientCreditEventPage,
  type ClientCreditLine,
  type ClientCreditOverview,
  type ClientInvoiceRef,
  type ClientRepaymentDue,
} from '@alga-psa/shared/billingClients/clientCreditProjection';

type Conn = Knex | Knex.Transaction;
type Row = Record<string, any>;

const LEDGER_TYPES = [
  ...CLIENT_CREDIT_ISSUANCE_TYPES,
  'credit_application',
  'credit_adjustment',
  'credit_expiration',
  'credit_transfer',
];

export interface ClientCreditScope {
  clientId: string;
  profiles: Array<{ billingProfileId: string; name: string; isDefault: boolean }>;
  profileIds: string[];
  includesDefault: boolean;
}

/** `permitted` is null for an unrestricted viewer. */
export async function loadClientCreditScope(
  conn: Conn,
  tenant: string,
  clientId: string,
  permitted: ReadonlySet<string> | null,
): Promise<ClientCreditScope> {
  const rows: Row[] = await tenantDb(conn, tenant).table('client_billing_profiles')
    .where({ client_id: clientId })
    .orderBy([{ column: 'is_default', order: 'desc' }, { column: 'name' }, { column: 'billing_profile_id' }])
    .select('billing_profile_id', 'name', 'is_default');
  const profiles = rows
    .filter((row) => !permitted || permitted.has(row.billing_profile_id))
    .map((row) => ({ billingProfileId: row.billing_profile_id, name: row.name, isDefault: Boolean(row.is_default) }));
  return {
    clientId,
    profiles,
    profileIds: profiles.map((profile) => profile.billingProfileId),
    includesDefault: !permitted || profiles.some((profile) => profile.isDefault),
  };
}

function profileOf(scope: ClientCreditScope, billingProfileId: string | null | undefined) {
  const profile = billingProfileId
    ? scope.profiles.find((candidate) => candidate.billingProfileId === billingProfileId)
    : scope.profiles.find((candidate) => candidate.isDefault);
  return {
    billingProfileId: profile?.billingProfileId ?? null,
    billingProfileName: profile?.name ?? null,
  };
}

const iso = (value: unknown): string => new Date(value as string).toISOString();
const isoOrNull = (value: unknown): string | null => (value ? iso(value) : null);
const unique = (values: Array<string | null | undefined>): string[] =>
  [...new Set(values.filter((value): value is string => Boolean(value)))];

/** Refs for the invoices this viewer may open. Anything else is left out. */
export async function openableInvoices(conn: Conn, tenant: string, scope: ClientCreditScope, invoiceIds: string[]) {
  const refs = new Map<string, ClientInvoiceRef>();
  if (!invoiceIds.length) return refs;
  const query = tenantDb(conn, tenant).table('invoices')
    .whereIn('invoice_id', invoiceIds)
    .where({ client_id: scope.clientId })
    .whereNotNull('finalized_at')
    .whereNot('status', 'draft')
    // Waiting for its accounting-system number: not client-facing yet.
    .whereNot('invoice_number_source', 'pending_external');
  restrictToInvoiceScope(query, scope, 'billing_profile_id');
  for (const row of await query.select('invoice_id', 'invoice_number') as Row[]) {
    refs.set(row.invoice_id, projectInvoiceRef(row.invoice_id, row.invoice_number));
  }
  return refs;
}

/**
 * Invoices whose number did not start out as Alga's own. Some credit
 * descriptions quote the number they were written with, which for these is a
 * provisional one, so such a description is withheld.
 */
async function externallyNumbered(conn: Conn, tenant: string, invoiceIds: Array<string | null | undefined>) {
  const ids = unique(invoiceIds);
  if (!ids.length) return new Set<string>();
  return new Set(await tenantDb(conn, tenant).table('invoices')
    .whereIn('invoice_id', ids)
    .whereNot('invoice_number_source', 'alga')
    .pluck('invoice_id') as string[]);
}

const refsFor = (refs: Map<string, ClientInvoiceRef>, ids: Array<string | null | undefined>): ClientInvoiceRef[] =>
  unique(ids).flatMap((id) => refs.get(id) ?? []);

/** Where each credit came from. Refund credit points at its adjustment's source invoice. */
async function creditOrigins(conn: Conn, tenant: string, creditIds: string[]) {
  const origins = new Map<string, {
    refund: boolean;
    sourceInvoiceId: string | null;
    creditNoteId: string | null;
    type: string | null;
    description: string | null;
  }>();
  if (!creditIds.length) return origins;
  const db = tenantDb(conn, tenant);

  const credits = db.table('credit_tracking as ct').whereIn('ct.credit_id', creditIds);
  db.tenantJoin(credits, 'transactions as issue', 'ct.transaction_id', 'issue.transaction_id', { type: 'left' });
  const rows: Row[] = await credits.select(
    'ct.credit_id', 'ct.refund_origin_leg_id', 'issue.invoice_id', 'issue.type', 'issue.description');

  const effects = db.table('algapay_adjustment_effects as e')
    .where('e.effect_kind', 'credit_issuance')
    .whereIn('e.credit_tracking_id', creditIds);
  db.tenantJoin(effects, 'algapay_adjustments as a', 'e.adjustment_id', 'a.adjustment_id');
  const issued = new Map<string, Row>((await effects.select(
    'e.credit_tracking_id', 'e.credit_note_invoice_id', 'a.source_invoice_id') as Row[])
    .map((row) => [row.credit_tracking_id, row]));

  const withheld = await externallyNumbered(conn, tenant, rows.map((row) => row.invoice_id));

  for (const row of rows) {
    const effect = issued.get(row.credit_id);
    const fromNote = row.type === 'credit_issuance_from_negative_invoice';
    origins.set(row.credit_id, {
      refund: Boolean(row.refund_origin_leg_id),
      sourceInvoiceId: effect ? effect.source_invoice_id : fromNote ? null : row.invoice_id ?? null,
      creditNoteId: effect ? effect.credit_note_invoice_id : fromNote ? row.invoice_id ?? null : null,
      type: row.type ?? null,
      description: withheld.has(row.invoice_id) ? null : row.description ?? null,
    });
  }
  return origins;
}

/** A row's profile: its own, else that of the credit row it came from. */
const LEDGER_PROFILE = 'coalesce(t.billing_profile_id, original.billing_profile_id)';

/**
 * Expiries and reversals can be stored with the column's default currency, so
 * they take the original row's where there is one.
 */
const LEDGER_CURRENCY = `case when t.type = 'credit_expiration' or t.metadata->>'reversal_of' is not null
  then coalesce(original.currency_code, t.currency_code) else t.currency_code end`;

/**
 * Posted credit ledger rows in scope. `original` is the one row of the same
 * client that a reversal, or else a related row, points back to.
 */
function ledgerQuery(conn: Conn, tenant: string, scope: ClientCreditScope): Knex.QueryBuilder {
  const db = tenantDb(conn, tenant);
  const query = db.table('transactions as t');
  db.tenantJoin(query, 'transactions as original', 't.client_id', 'original.client_id', {
    type: 'left',
    rootTenantColumn: 't.tenant',
    on(join) {
      join.andOn(conn.raw(
        "original.transaction_id::text = coalesce(t.metadata->>'reversal_of', t.related_transaction_id::text)"));
    },
  });
  const issuance = db.table('algapay_adjustment_effects as posted')
    .select('posted.effect_id')
    .where('posted.effect_kind', 'credit_issuance')
    .whereRaw('?? = ??', ['posted.transaction_id', 't.transaction_id']);
  db.tenantWhereColumn(issuance, 'posted.tenant', 't.tenant');

  return query
    .where('t.client_id', scope.clientId)
    .whereIn('t.type', LEDGER_TYPES)
    // Refund credit counts as issued only once its effect has posted.
    .where((posted) => {
      posted.whereNull('t.refund_origin_leg_id')
        .orWhereNotIn('t.type', [...CLIENT_CREDIT_ISSUANCE_TYPES])
        .orWhereExists(issuance);
    })
    .where((profiles) => {
      profiles.whereRaw(`${LEDGER_PROFILE} = any(?::uuid[])`, [scope.profileIds]);
      if (scope.includesDefault) {
        profiles.orWhereRaw(`${LEDGER_PROFILE} is null`);
      }
    });
}

/** Cash legs of the client's adjustments, on their own profile only. */
function scopedAdjustments(query: Knex.QueryBuilder, scope: ClientCreditScope, invoiceId?: string): Knex.QueryBuilder {
  query.where('a.client_id', scope.clientId).whereIn('a.billing_profile_id', scope.profileIds);
  if (invoiceId) query.where('a.source_invoice_id', invoiceId);
  return query;
}

/**
 * Whether any refund record exists on a permitted profile. Refund sections are
 * shown only then, so a sibling profile's refunds never reveal themselves.
 */
export async function hasScopedRefundRecords(conn: Conn, tenant: string, scope: ClientCreditScope): Promise<boolean> {
  const query = tenantDb(conn, tenant).table('algapay_adjustments as a');
  return Boolean(await scopedAdjustments(query, scope).first('a.adjustment_id'));
}

async function creditsSourcedFrom(conn: Conn, tenant: string, scope: ClientCreditScope, invoiceId: string) {
  const db = tenantDb(conn, tenant);
  const ordinary = db.table('credit_tracking as ct')
    .where('ct.client_id', scope.clientId)
    .where('issue.invoice_id', invoiceId);
  db.tenantJoin(ordinary, 'transactions as issue', 'ct.transaction_id', 'issue.transaction_id');
  const refund = db.table('algapay_adjustment_effects as e').where('e.effect_kind', 'credit_issuance');
  db.tenantJoin(refund, 'algapay_adjustments as a', 'e.adjustment_id', 'a.adjustment_id');
  scopedAdjustments(refund, scope, invoiceId);
  const refundRows: Row[] = await refund.select('e.credit_tracking_id', 'e.transaction_id');
  return {
    creditIds: unique([
      ...(await ordinary.pluck('ct.credit_id') as string[]),
      ...refundRows.map((row) => row.credit_tracking_id),
    ]),
    issuanceTransactionIds: unique(refundRows.map((row) => row.transaction_id)),
  };
}

function metadataCredits(metadata: unknown): Array<{ creditId: string; amount: number }> {
  const record = (metadata ?? {}) as Row;
  const list = record.applied_credits ?? record.restored_credits;
  if (!Array.isArray(list)) return [];
  return list
    .filter((entry) => typeof entry?.creditId === 'string')
    .map((entry) => ({ creditId: entry.creditId, amount: Number(entry.amount) || 0 }));
}

/**
 * One page of history, newest first with the event id as tie-break. `total`
 * counts the same scoped union the page is cut from. With `invoiceId` the
 * history covers that invoice both as source of a record and as its consumer;
 * the caller must have authorised the invoice.
 */
export async function getClientCreditEventPage(
  conn: Conn,
  tenant: string,
  scope: ClientCreditScope,
  options: { page: number; pageSize: number; invoiceId?: string; billingProfileId?: string },
): Promise<ClientCreditEventPage> {
  const { page, pageSize, invoiceId, billingProfileId } = options;
  const narrowed: ClientCreditScope = billingProfileId
    ? {
        ...scope,
        profileIds: scope.profileIds.filter((id) => id === billingProfileId),
        includesDefault: scope.profiles.some((p) => p.billingProfileId === billingProfileId && p.isDefault),
      }
    : scope;
  const db = tenantDb(conn, tenant);

  const ledger = ledgerQuery(conn, tenant, narrowed);
  if (invoiceId) {
    const sourced = await creditsSourcedFrom(conn, tenant, narrowed, invoiceId);
    ledger.where((related) => {
      related.where('t.invoice_id', invoiceId);
      if (sourced.issuanceTransactionIds.length) related.orWhereIn('t.transaction_id', sourced.issuanceTransactionIds);
      if (sourced.creditIds.length) {
        related.orWhereRaw(
          `exists (select 1 from jsonb_array_elements(
              case when jsonb_typeof(coalesce(t.metadata->'applied_credits', t.metadata->'restored_credits')) = 'array'
                then coalesce(t.metadata->'applied_credits', t.metadata->'restored_credits') else '[]'::jsonb end
            ) as used where used->>'creditId' = any(?::text[]))`,
          [sourced.creditIds],
        );
      }
    });
  }
  ledger.select(conn.raw("'ledger' as source, t.transaction_id as source_id, t.created_at as occurred_at"));

  const returned = db.table('algapay_adjustment_effects as e').where('e.effect_kind', 'cash_reversal');
  db.tenantJoin(returned, 'algapay_adjustments as a', 'e.adjustment_id', 'a.adjustment_id');
  scopedAdjustments(returned, narrowed, invoiceId)
    .select(conn.raw("'cash' as source, e.effect_id as source_id, e.posted_at as occurred_at"));

  const unposted = db.table('algapay_adjustment_legs as leg').where('leg.kind', 'cash');
  db.tenantJoin(unposted, 'algapay_adjustments as a', 'leg.adjustment_id', 'a.adjustment_id');
  const posted = db.table('algapay_adjustment_effects as done')
    .select('done.effect_id')
    .where('done.effect_kind', 'cash_reversal')
    .whereRaw('?? = ??', ['done.leg_id', 'leg.leg_id']);
  db.tenantWhereColumn(posted, 'done.tenant', 'leg.tenant');
  scopedAdjustments(unposted, narrowed, invoiceId)
    .whereNotExists(posted)
    .select(conn.raw("'leg' as source, leg.leg_id as source_id, leg.updated_at as occurred_at"));

  const events = () => conn.from(ledger.clone().unionAll([returned.clone(), unposted.clone()], true).as('events'));
  const counted = await events().count('* as total').first() as Row | undefined;
  const rows = await events()
    .select('source', 'source_id')
    .orderBy([{ column: 'occurred_at', order: 'desc' }, { column: 'source_id', order: 'desc' }])
    .limit(pageSize)
    .offset((page - 1) * pageSize) as Row[];

  const hydrated = await hydrateEvents(conn, tenant, scope, rows);
  return {
    events: rows.flatMap((row) => hydrated.get(`${row.source}:${row.source_id}`) ?? []),
    total: Number(counted?.total ?? 0),
    page,
    pageSize,
  };
}

async function hydrateEvents(conn: Conn, tenant: string, scope: ClientCreditScope, rows: Row[]) {
  const db = tenantDb(conn, tenant);
  const idsOf = (source: string) => rows.filter((row) => row.source === source).map((row) => row.source_id);
  const result = new Map<string, ClientCreditEvent>();

  // Credit ledger rows.
  const ledgerIds = idsOf('ledger');
  let ledgerRows: Row[] = [];
  let issuedCredits: Row[] = [];
  if (ledgerIds.length) {
    const query = ledgerQuery(conn, tenant, scope).whereIn('t.transaction_id', ledgerIds);
    ledgerRows = await query.select(
      't.transaction_id', 't.type', 't.amount', 't.created_at', 't.invoice_id',
      't.description', 't.metadata', 't.refund_origin_leg_id',
      conn.raw(`${LEDGER_CURRENCY} as currency_code`),
      conn.raw(`${LEDGER_PROFILE} as effective_profile_id`),
    );
    issuedCredits = await db.table('credit_tracking')
      .where({ client_id: scope.clientId })
      .whereIn('transaction_id', ledgerRows.filter((row) => isClientCreditIssuanceType(row.type)).map((row) => row.transaction_id))
      .select('credit_id', 'transaction_id', 'remaining_amount', 'expiration_date', 'refund_origin_leg_id');
  }
  const origins = await creditOrigins(conn, tenant, unique([
    ...issuedCredits.map((row) => row.credit_id),
    ...ledgerRows.flatMap((row) => metadataCredits(row.metadata).map((credit) => credit.creditId)),
  ]));
  const usable = await usableRefundCreditIds(conn, tenant, scope);

  // Cash rows, posted and not.
  const cashIds = idsOf('cash');
  const legIds = idsOf('leg');
  const adjustmentColumns = [
    'a.mode', 'a.source_invoice_id', 'a.source_payment_id', 'a.billing_profile_id', 'a.currency_code',
    'a.client_safe_text',
  ];
  let cashRows: Row[] = [];
  if (cashIds.length) {
    const query = db.table('algapay_adjustment_effects as e').whereIn('e.effect_id', cashIds);
    db.tenantJoin(query, 'algapay_adjustments as a', 'e.adjustment_id', 'a.adjustment_id');
    cashRows = await scopedAdjustments(query, scope)
      .select('e.effect_id', 'e.amount_minor', 'e.posted_at', ...adjustmentColumns);
  }
  let legRows: Row[] = [];
  if (legIds.length) {
    const query = db.table('algapay_adjustment_legs as leg').whereIn('leg.leg_id', legIds);
    db.tenantJoin(query, 'algapay_adjustments as a', 'leg.adjustment_id', 'a.adjustment_id');
    legRows = await scopedAdjustments(query, scope)
      .select('leg.leg_id', 'leg.state', 'leg.updated_at', ...adjustmentColumns);
  }
  // Only the method kind is read from the payment; its metadata stays here.
  const methods = new Map<string, unknown>(cashRows.length || legRows.length
    ? (await db.table('invoice_payments')
        .whereIn('payment_id', unique([...cashRows, ...legRows].map((row) => row.source_payment_id)))
        .select('payment_id', conn.raw("metadata->>'algapay_method' as method")) as Row[])
        .map((row) => [row.payment_id, row.method])
    : []);

  const issuanceEffects = new Map<string, Row>();
  if (ledgerIds.length) {
    const query = db.table('algapay_adjustment_effects as e')
      .where('e.effect_kind', 'credit_issuance')
      .whereIn('e.transaction_id', ledgerIds);
    db.tenantJoin(query, 'algapay_adjustments as a', 'e.adjustment_id', 'a.adjustment_id');
    for (const row of await query.select('e.transaction_id', 'a.client_safe_text') as Row[]) {
      issuanceEffects.set(row.transaction_id, row);
    }
  }

  const refs = await openableInvoices(conn, tenant, scope, unique([
    ...ledgerRows.map((row) => row.invoice_id),
    ...[...origins.values()].flatMap((origin) => [origin.sourceInvoiceId, origin.creditNoteId]),
    ...[...cashRows, ...legRows].map((row) => row.source_invoice_id),
  ]));
  const due = await amountsDue(conn, tenant, scope,
    cashRows.filter((row) => row.mode === 'repayment').map((row) => row.source_invoice_id));

  const withheld = await externallyNumbered(conn, tenant, ledgerRows.map((row) => row.invoice_id));

  for (const row of ledgerRows) {
    const reversal = Boolean((row.metadata as Row | null)?.reversal_of);
    const kind = clientCreditEventKind(row.type, reversal, Number(row.amount));
    const amount = Math.abs(Number(row.amount));
    const issued = kind === 'credit_issued'
      ? issuedCredits.find((credit) => credit.transaction_id === row.transaction_id)
      : undefined;
    const used = metadataCredits(row.metadata);
    const creditIds = issued ? [issued.credit_id] : used.map((credit) => credit.creditId);
    const refundOnIssue = kind === 'credit_issued' && Boolean(row.refund_origin_leg_id);
    result.set(`ledger:${row.transaction_id}`, projectClientCreditEvent({
      eventId: row.transaction_id,
      kind,
      occurredAt: iso(row.created_at),
      currencyCode: row.currency_code,
      ...profileOf(scope, row.effective_profile_id),
      // Adjustments keep their sign; the other kinds say the direction themselves.
      amountMinor: kind === 'credit_adjusted' || kind === 'credit_transferred' ? Number(row.amount) : amount,
      nonExpiringMinor: refundOnIssue
        ? amount
        : used.reduce((total, credit) => total + (origins.get(credit.creditId)?.refund ? credit.amount : 0), 0),
      sourceInvoices: refsFor(refs, issued || used.length
        ? creditIds.map((id) => origins.get(id)?.sourceInvoiceId)
        : []),
      invoice: kind === 'credit_issued' ? null : refs.get(row.invoice_id) ?? null,
      // Credit taken back by a void sits on the voided credit note itself.
      creditNote: reversal && kind === 'credit_adjusted'
        ? refs.get(row.invoice_id) ?? null
        : refsFor(refs, creditIds.map((id) => origins.get(id)?.creditNoteId))[0] ?? null,
      remainingMinor: issued ? Number(issued.remaining_amount) : null,
      held: Boolean(issued?.refund_origin_leg_id) && Number(issued?.remaining_amount) > 0 && !usable.has(issued!.credit_id),
      expirationDate: isoOrNull(issued?.expiration_date),
      description: projectCreditDescription({
        type: row.type,
        refundOriginLegId: row.refund_origin_leg_id,
        description: withheld.has(row.invoice_id) ? null : row.description,
      }),
      clientSafeText: issuanceEffects.get(row.transaction_id)?.client_safe_text,
    }));
  }

  const cashEvent = (
    row: Row,
    event: Pick<ClientCreditEvent, 'eventId' | 'kind' | 'occurredAt' | 'amountMinor' | 'amountDueMinor'>,
  ) => projectClientCreditEvent({
    ...event,
    currencyCode: row.currency_code,
    ...profileOf(scope, row.billing_profile_id),
    method: projectPaymentMethod(methods.get(row.source_payment_id)),
    sourceInvoices: refsFor(refs, [row.source_invoice_id]),
    clientSafeText: row.client_safe_text,
  });
  for (const row of cashRows) {
    result.set(`cash:${row.effect_id}`, cashEvent(row, {
      eventId: row.effect_id,
      kind: row.mode === 'repayment' ? 'repayment' : 'cash_returned',
      occurredAt: iso(row.posted_at),
      amountMinor: Number(row.amount_minor),
      amountDueMinor: row.mode === 'repayment' ? due.get(row.source_invoice_id)?.amountDueMinor ?? null : null,
    }));
  }
  for (const row of legRows) {
    result.set(`leg:${row.leg_id}`, cashEvent(row, {
      eventId: row.leg_id,
      kind: row.state === 'failed' || row.state === 'replaced' ? 'cash_not_completed' : 'cash_in_progress',
      occurredAt: iso(row.updated_at),
      amountMinor: null,
      amountDueMinor: null,
    }));
  }
  return result;
}

/** Positive balances on invoices that are still collectible. */
export async function amountsDue(conn: Conn, tenant: string, scope: ClientCreditScope, invoiceIds: string[]) {
  const due = new Map<string, { amountDueMinor: number; currencyCode: string }>();
  const ids = unique(invoiceIds);
  if (!ids.length) return due;
  const db = tenantDb(conn, tenant);
  const query = db.table('invoices')
    .whereIn('invoice_id', ids)
    .where({ client_id: scope.clientId })
    .whereNotIn('status', ['draft', 'void', 'cancelled']);
  restrictToInvoiceScope(query, scope, 'billing_profile_id');
  const invoices: Row[] = await query.select('invoice_id', 'total_amount', 'credit_applied', 'currency_code');
  const paid = new Map<string, number>((await db.table('invoice_payments')
    .whereIn('invoice_id', ids)
    .groupBy('invoice_id')
    .select('invoice_id')
    .sum('amount as total') as Row[])
    .map((row) => [row.invoice_id, Number(row.total)]));
  for (const invoice of invoices) {
    const amountDueMinor = computeBalanceDue({
      totalAmount: Number(invoice.total_amount),
      creditApplied: Number(invoice.credit_applied ?? 0),
      totalPaid: paid.get(invoice.invoice_id) ?? 0,
    });
    if (amountDueMinor > 0) due.set(invoice.invoice_id, { amountDueMinor, currencyCode: invoice.currency_code });
  }
  return due;
}

async function usableRefundCreditIds(conn: Conn, tenant: string, scope: ClientCreditScope): Promise<Set<string>> {
  const query = tenantDb(conn, tenant).table('credit_tracking')
    .where('credit_tracking.client_id', scope.clientId)
    .whereNotNull('credit_tracking.refund_origin_leg_id')
    .whereIn('credit_tracking.billing_profile_id', scope.profileIds);
  restrictRefundCreditEligibility(query, conn, tenant, 'profile-currency-groups');
  return new Set(await query.pluck('credit_tracking.credit_id') as string[]);
}

/** Credit tracking rows in scope; refund rows always carry a profile, so match exactly. */
function scopedCredits(conn: Conn, tenant: string, scope: ClientCreditScope): Knex.QueryBuilder {
  const query = tenantDb(conn, tenant).table('credit_tracking')
    .where('credit_tracking.client_id', scope.clientId);
  restrictToInvoiceScope(query, scope, 'credit_tracking.billing_profile_id');
  return query;
}

async function creditBalances(conn: Conn, tenant: string, scope: ClientCreditScope): Promise<ClientCreditBalance[]> {
  const now = new Date();
  const rows: Row[] = await scopedCredits(conn, tenant, scope)
    .where('credit_tracking.remaining_amount', '>', 0)
    .where((credits) => {
      // Refund credit never expires, so none of it is dropped here.
      credits.whereNotNull('credit_tracking.refund_origin_leg_id').orWhere((ordinary) => {
        ordinary.where('credit_tracking.is_expired', false).where((dates) => {
          dates.whereNull('credit_tracking.expiration_date').orWhere('credit_tracking.expiration_date', '>', now.toISOString());
        });
      });
    })
    .orderBy([{ column: 'credit_tracking.created_at', order: 'desc' }, { column: 'credit_tracking.credit_id' }])
    .select('credit_id', 'billing_profile_id', 'currency_code', 'remaining_amount', 'created_at',
      'expiration_date', 'refund_origin_leg_id');
  if (!rows.length) return [];

  const usable = await usableRefundCreditIds(conn, tenant, scope);
  const origins = await creditOrigins(conn, tenant, rows.map((row) => row.credit_id));
  const refs = await openableInvoices(conn, tenant, scope,
    unique([...origins.values()].flatMap((origin) => [origin.sourceInvoiceId, origin.creditNoteId])));

  const balances = new Map<string, ClientCreditBalance>();
  for (const row of rows) {
    const profile = profileOf(scope, row.billing_profile_id);
    const key = `${profile.billingProfileId ?? ''}:${row.currency_code}`;
    let balance = balances.get(key);
    if (!balance) {
      balance = {
        ...profile,
        currencyCode: row.currency_code,
        ordinaryAvailableMinor: 0,
        refundAvailableMinor: 0,
        refundHeldMinor: 0,
        ordinaryCredits: [],
        refundCredits: [],
      };
      balances.set(key, balance);
    }
    const origin = origins.get(row.credit_id);
    const refund = Boolean(row.refund_origin_leg_id);
    const held = refund && !usable.has(row.credit_id);
    const line: ClientCreditLine = {
      creditId: row.credit_id,
      remainingMinor: Number(row.remaining_amount),
      createdAt: iso(row.created_at),
      expirationDate: refund ? null : isoOrNull(row.expiration_date),
      held,
      description: projectCreditDescription({
        type: origin?.type,
        refundOriginLegId: row.refund_origin_leg_id,
        description: origin?.description,
      }),
      sourceInvoices: refsFor(refs, [origin?.sourceInvoiceId]),
      creditNote: refsFor(refs, [origin?.creditNoteId])[0] ?? null,
    };
    if (!refund) {
      balance.ordinaryAvailableMinor += line.remainingMinor;
      balance.ordinaryCredits.push(line);
    } else {
      if (held) balance.refundHeldMinor += line.remainingMinor;
      else balance.refundAvailableMinor += line.remainingMinor;
      balance.refundCredits.push(line);
    }
  }
  const order = scope.profiles.map((profile) => profile.billingProfileId);
  return [...balances.values()].sort((a, b) =>
    order.indexOf(a.billingProfileId!) - order.indexOf(b.billingProfileId!) ||
    a.currencyCode.localeCompare(b.currencyCode));
}

export async function getClientCreditOverview(
  conn: Conn,
  tenant: string,
  scope: ClientCreditScope,
): Promise<ClientCreditOverview> {
  const db = tenantDb(conn, tenant);
  const policy = await resolveCreditDrawdownPolicy(conn, tenant, scope.clientId);
  const balances = await creditBalances(conn, tenant, scope);

  const hasRefundRecords = await hasScopedRefundRecords(conn, tenant, scope);

  let repaymentsDue: ClientRepaymentDue[] = [];
  if (hasRefundRecords) {
    const repayments = db.table('algapay_adjustment_effects as e')
      .where('e.effect_kind', 'cash_reversal')
      .where('a.mode', 'repayment');
    db.tenantJoin(repayments, 'algapay_adjustments as a', 'e.adjustment_id', 'a.adjustment_id');
    const invoiceIds: string[] = await scopedAdjustments(repayments, scope).pluck('a.source_invoice_id');
    const due = await amountsDue(conn, tenant, scope, invoiceIds);
    const refs = await openableInvoices(conn, tenant, scope, [...due.keys()]);
    repaymentsDue = [...due].flatMap(([invoiceId, amount]) => {
      const invoice = refs.get(invoiceId);
      return invoice ? [{ invoice, ...amount }] : [];
    }).sort((a, b) => a.invoice.invoiceNumber.localeCompare(b.invoice.invoiceNumber));
  }

  return {
    autoApplyEnabled: policy.autoApplyEnabled,
    showProfileNames: scope.profiles.length > 1,
    hasRefundRecords,
    balances,
    repaymentsDue,
  };
}

/** Rows behind the older credit summary action, scoped and projected. */
export async function listScopedClientCredits(conn: Conn, tenant: string, scope: ClientCreditScope, limit: number) {
  const db = tenantDb(conn, tenant);
  const query = scopedCredits(conn, tenant, scope);
  db.tenantJoin(query, 'transactions as issue', 'credit_tracking.transaction_id', 'issue.transaction_id', { type: 'left' });
  const rows: Row[] = await query
    .orderBy([{ column: 'credit_tracking.created_at', order: 'desc' }, { column: 'credit_tracking.credit_id' }])
    .limit(limit)
    .select(
      'credit_tracking.credit_id', 'credit_tracking.amount', 'credit_tracking.remaining_amount',
      'credit_tracking.created_at', 'credit_tracking.expiration_date', 'credit_tracking.is_expired',
      'credit_tracking.currency_code', 'credit_tracking.refund_origin_leg_id',
      'issue.type', 'issue.description', 'issue.invoice_id',
    );
  const withheld = await externallyNumbered(conn, tenant, rows.map((row) => row.invoice_id));
  return rows.map((row) => ({
    credit_id: String(row.credit_id),
    description: projectCreditDescription({
      type: row.type,
      refundOriginLegId: row.refund_origin_leg_id,
      description: withheld.has(row.invoice_id) ? null : row.description,
    }),
    amount: Number(row.amount ?? 0),
    remaining_amount: Number(row.remaining_amount ?? 0),
    created_at: String(row.created_at),
    expiration_date: row.expiration_date ? String(row.expiration_date) : null,
    is_expired: Boolean(row.is_expired),
    currency_code: (row.currency_code as string) ?? null,
  }));
}

/** Ordinary available credit in one currency. Currencies are never added together. */
export async function getScopedOrdinaryCredit(conn: Conn, tenant: string, scope: ClientCreditScope): Promise<number> {
  const client = await tenantDb(conn, tenant).table('clients')
    .where({ client_id: scope.clientId })
    .first('default_currency_code') as Row | undefined;
  const currency = client?.default_currency_code || 'USD';
  const balances = await creditBalances(conn, tenant, scope);
  return balances
    .filter((balance) => balance.currencyCode === currency)
    .reduce((total, balance) => total + balance.ordinaryAvailableMinor, 0);
}

/** Rows behind the older credit history action. The running balance spans profiles, so it is withheld. */
export async function listScopedClientCreditLedger(conn: Conn, tenant: string, scope: ClientCreditScope, limit: number) {
  const rows: Row[] = await ledgerQuery(conn, tenant, scope)
    .orderBy([{ column: 't.created_at', order: 'desc' }, { column: 't.transaction_id', order: 'desc' }])
    .limit(limit)
    .select('t.transaction_id', 't.type', 't.description', 't.amount', 't.created_at', 't.invoice_id',
      conn.raw(`${LEDGER_CURRENCY} as currency_code`), 't.refund_origin_leg_id');
  const refs = await openableInvoices(conn, tenant, scope, unique(rows.map((row) => row.invoice_id)));
  const withheld = await externallyNumbered(conn, tenant, rows.map((row) => row.invoice_id));
  return rows.map((row) => {
    const invoice = refs.get(row.invoice_id);
    return {
      transaction_id: String(row.transaction_id),
      type: String(row.type),
      description: projectCreditDescription({
        type: row.type,
        refundOriginLegId: row.refund_origin_leg_id,
        description: withheld.has(row.invoice_id) ? null : row.description,
      }),
      amount: Number(row.amount ?? 0),
      balance_after: null,
      created_at: String(row.created_at),
      invoice_id: invoice?.invoiceId ?? null,
      invoice_number: invoice?.invoiceNumber ?? null,
      currency_code: row.currency_code ? String(row.currency_code) : null,
    };
  });
}
