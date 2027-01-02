/**
 * Delivers the notices that the AlgaPay posting transactions recorded
 * (F095, F096, F098). Runs after commit, so a mail failure never touches money.
 *
 *  1. `alga-pay` is evaluated first. Off suppresses what is waiting, so turning
 *     it on later releases nothing; an unavailable evaluation changes nothing.
 *  2. Pending notices sharing a scope (client, billing profile, currency) are
 *     planned together into one delivery row per recipient under one message key.
 *  3. A message is the co-pending rows of one scope planned together for one
 *     recipient. It is claimed, rechecked against current state and
 *     authorization, and sent outside any transaction. This table owns the only
 *     retry.
 *
 * Delivery is at least once: a crash between the provider accepting a message
 * and the row being marked sent repeats it after the lease expires.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { isValidEmail } from '@alga-psa/core';
import { featureFlags } from '@alga-psa/core/server';
import { formatCurrencyFromMinorUnits, formatDate } from '@alga-psa/core/formatters';
import {
  algapayAdjustmentTables, tenantDb, type AlgapayAdjustmentRow,
} from '@alga-psa/db';
import { getUserInfoForEmail, resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { resolveInvoiceBillingRecipient } from '@alga-psa/billing/services';
import {
  ALGAPAY_ADJUSTMENT_NOTICE_DELIVERIES as DELIVERIES,
  ALGAPAY_ADJUSTMENT_NOTICES as NOTICES,
  adjustmentNoticeStateKey,
  type AdjustmentNoticeKind,
} from '@alga-psa/billing/services/algapay/adjustmentNoticeIntents';
import { ALGAPAY_FEATURE_FLAG } from '@alga-psa/billing/services/algapay/connectionConfig';
import {
  amountsDue, getClientCreditOverview, loadClientCreditScope, openableInvoices,
} from '@alga-psa/billing/lib/clientCreditView';
import { buildPortalInvoiceUrl } from '@alga-psa/billing/lib/payments/invoicePaymentUrls';
import { projectPaymentMethod } from '@alga-psa/shared/billingClients/clientCreditProjection';
import { resolveInvoiceCopyRecipients } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import { resolvePortalInvoiceScope } from '@alga-psa/shared/billingClients/portalInvoiceScope';
import { emailPreferencesEnabled } from '../eventBus/subscribers/prepaidBalanceAlertDelivery';
import { sendEventEmail } from './sendEventEmail';

const TEMPLATE = 'algapay-adjustment-notice';
const SUBTYPE = 'Refund and Credit Updates';
const BATCH_LIMIT = 100;
const LEASE_MS = 5 * 60_000;
/** Minutes before each further attempt; the last failure is terminal, about a day in. */
const RETRY_MINUTES = [1, 5, 15, 60, 180, 360, 720];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const OPEN = ['pending', 'processing'];

const TEMPLATE_FLAG: Record<AdjustmentNoticeKind, string> = {
  refund_pending: 'refundPending',
  funds_returned: 'fundsReturned',
  refund_failed: 'refundFailed',
  credit_available: 'creditAvailable',
  credit_failed: 'creditFailed',
  credit_used: 'creditUsed',
  credit_restored: 'creditRestored',
  repayment_due: 'repaymentDue',
  repayment_requested: 'repaymentRequested',
};

interface NoticeRow {
  notice_id: string;
  adjustment_id: string;
  kind: AdjustmentNoticeKind;
  batch_key: string;
  state_key: string;
  leg_id: string | null;
  attempt_id: string | null;
  amount_minor: string | number;
  target_invoice_id: string | null;
  target_invoice_number: string | null;
  created_at: Date;
}

interface DeliveryRow {
  delivery_id: string;
  notice_id: string;
  adjustment_id: string;
  message_key: string;
  recipient_key: string;
  recipient_email: string;
  attempt_count: number;
}

interface Claim {
  workerId: string;
  attempt: number;
  rows: DeliveryRow[];
}

export interface AdjustmentNoticeRunSummary {
  flag: 'on' | 'off' | 'unavailable';
  sent: number;
  retrying: number;
  exhausted: number;
}

const normalize = (email: string) => email.trim().toLowerCase();
const afterMinutes = (conn: Knex, minutes: number) => conn.raw("now() + ? * interval '1 millisecond'", [minutes * 60_000]);

/**
 * Who may be told about one billing profile: the profile's invoice recipient and
 * the saved copy recipients, who already receive its invoices and receipts. A
 * portal user restricted to other profiles is left out whichever way they appear.
 */
export async function resolveAdjustmentNoticeRecipients(
  knex: Knex, tenant: string, clientId: string, billingProfileId: string,
): Promise<string[]> {
  const primary = await resolveInvoiceBillingRecipient({ knexOrTrx: knex, tenantId: tenant, clientId, billingProfileId });
  const { copies } = await resolveInvoiceCopyRecipients({
    knexOrTrx: knex, tenantId: tenant, clientId, billingProfileId, toEmail: primary.recipientEmail,
  });
  const candidates = [
    primary.recipientEmail,
    ...copies.filter(copy => copy.status === 'send').map(copy => copy.email),
  ].filter((email): email is string => isValidEmail(email));

  const db = tenantDb(knex, tenant);
  const recipients = new Map<string, string>();
  for (const email of candidates) {
    const key = normalize(email);
    const primaryContactIds: string[] = await db.table('contacts')
      .where({ client_id: clientId })
      .whereRaw('lower(trim(email)) = ?', [key])
      .pluck('contact_name_id');
    const additionalQuery = db.table('contact_additional_email_addresses as a');
    db.tenantJoin(additionalQuery, 'contacts as c', 'c.contact_name_id', 'a.contact_name_id');
    const additionalContactIds: string[] = await additionalQuery
      .where('c.client_id', clientId)
      .whereRaw('lower(trim(a.email_address)) = ?', [key])
      .pluck('a.contact_name_id');
    const contactIds = [...new Set([...primaryContactIds, ...additionalContactIds])];
    const users: Array<{ user_id: string; contact_id: string | null }> = await db.table('users')
      .where({ user_type: 'client', is_inactive: false })
      .where(query => {
        query.whereRaw('lower(trim(email)) = ?', [key]);
        if (contactIds.length) query.orWhereIn('contact_id', contactIds);
      })
      .select('user_id', 'contact_id');
    let permitted = true;
    for (const user of users) {
      const scope = await resolvePortalInvoiceScope(knex, tenant, user);
      if (scope?.clientId === clientId && !scope.profileIds.includes(billingProfileId)) permitted = false;
    }
    if (permitted) recipients.set(key, email.trim());
  }
  return [...recipients.values()];
}

/** Record what a switched-off flag withholds, so it is never sent later. */
async function suppressWaiting(knex: Knex, tenant: string) {
  const db = tenantDb(knex, tenant);
  await db.table(NOTICES).where({ status: 'pending' }).update({ status: 'suppressed', resolved_at: knex.fn.now() });
  await db.table(DELIVERIES).whereIn('status', OPEN)
    .update({ status: 'skipped', last_error: 'alga-pay is off', worker_id: null, updated_at: knex.fn.now() });
}

async function planScope(
  knex: Knex,
  tenant: string,
  scope: string,
  clientId: string,
  billingProfileId: string,
  adjustmentIds: string[],
) {
  await knex.transaction(async trx => {
    const db = tenantDb(trx, tenant);
    const notices: NoticeRow[] = await db.table(NOTICES)
      .where({ status: 'pending' })
      .whereIn('adjustment_id', adjustmentIds)
      .orderBy(['created_at', 'notice_id'])
      .forUpdate()
      .select('*');
    if (!notices.length) return;

    const recipients = await resolveAdjustmentNoticeRecipients(trx, tenant, clientId, billingProfileId);
    const messageKey = `${randomUUID()}:${scope}`;
    for (const notice of notices) {
      for (const email of recipients) {
        await db.table(DELIVERIES).insert({
          tenant,
          delivery_id: randomUUID(),
          notice_id: notice.notice_id,
          adjustment_id: notice.adjustment_id,
          state_key: notice.state_key,
          message_key: messageKey,
          recipient_key: normalize(email),
          recipient_email: email,
        }).onConflict(['tenant', 'adjustment_id', 'recipient_key', 'state_key']).ignore();
      }
      await db.table(NOTICES).where({ notice_id: notice.notice_id }).update({
        status: recipients.length ? 'planned' : 'no_recipient', resolved_at: trx.fn.now(),
      });
    }
  });
}

/** Lock every row of the oldest due message, so two workers never split it. */
async function claimMessage(knex: Knex, tenant: string, tried: Set<string>): Promise<Claim | 'taken' | null> {
  const due: Array<Pick<DeliveryRow, 'message_key' | 'recipient_key'>> = await tenantDb(knex, tenant).table(DELIVERIES)
    .whereIn('status', OPEN)
    .where('available_at', '<=', knex.fn.now())
    .orderBy(['created_at', 'delivery_id'])
    .limit(BATCH_LIMIT)
    .select('message_key', 'recipient_key');
  const next = due.find(row => !tried.has(`${row.message_key}|${row.recipient_key}`));
  if (!next) return null;
  tried.add(`${next.message_key}|${next.recipient_key}`);

  return knex.transaction(async trx => {
    const db = tenantDb(trx, tenant);
    const rows: Array<DeliveryRow & { claimable: boolean }> = await db.table(DELIVERIES)
      .where({ message_key: next.message_key, recipient_key: next.recipient_key })
      .whereIn('status', OPEN)
      .orderBy('delivery_id')
      .forUpdate()
      .select('*', trx.raw('available_at <= now() as claimable'));
    if (!rows.length || rows.some(row => !row.claimable)) return 'taken';
    const attempt = Math.max(...rows.map(row => row.attempt_count)) + 1;
    const ids = rows.map(row => row.delivery_id);
    if (attempt > MAX_ATTEMPTS) {
      await db.table(DELIVERIES).whereIn('delivery_id', ids)
        .update({ status: 'exhausted', worker_id: null, updated_at: trx.fn.now() });
      return 'taken';
    }
    const workerId = randomUUID();
    await db.table(DELIVERIES).whereIn('delivery_id', ids).update({
      status: 'processing', worker_id: workerId, attempt_count: attempt,
      available_at: afterMinutes(trx, LEASE_MS / 60_000), updated_at: trx.fn.now(),
    });
    return { workerId, attempt, rows };
  });
}

/** Finish rows this worker still owns. */
async function finish(
  knex: Knex, tenant: string, workerId: string, deliveryIds: string[], fields: Record<string, unknown>,
) {
  if (!deliveryIds.length) return;
  await tenantDb(knex, tenant).table(DELIVERIES)
    .whereIn('delivery_id', deliveryIds)
    .where({ worker_id: workerId, status: 'processing' })
    .update({ ...fields, worker_id: null, updated_at: knex.fn.now() });
}

const amountDueOn = async (knex: Knex, tenant: string, adjustment: AlgapayAdjustmentRow) => {
  const scope = await loadClientCreditScope(knex, tenant, adjustment.client_id, new Set([adjustment.billing_profile_id]));
  return (await amountsDue(knex, tenant, scope, [adjustment.source_invoice_id]))
    .get(adjustment.source_invoice_id)?.amountDueMinor ?? null;
};

/** The kind to announce now, or null when a later change has overtaken the claim. */
async function currentKind(
  knex: Knex, tenant: string, notice: NoticeRow, adjustment: AlgapayAdjustmentRow,
): Promise<AdjustmentNoticeKind | null> {
  const ledger = algapayAdjustmentTables(knex, tenant);
  const ids = { adjustment_id: notice.adjustment_id };
  const recorded = (filter: Record<string, unknown>) => tenantDb(knex, tenant).table(NOTICES)
    .where({ ...ids, ...filter }).first('notice_id');

  switch (notice.kind) {
    case 'refund_pending': {
      const attempt = await ledger.attempts().findOne({ ...ids, attempt_id: notice.attempt_id! });
      return attempt && ['reserved', 'processing', 'unknown'].includes(attempt.state) ? notice.kind : null;
    }
    case 'refund_failed':
    case 'credit_failed': {
      const leg = await ledger.legs().findOne({ ...ids, leg_id: notice.leg_id! });
      const latest = await ledger.attempts().latest(notice.adjustment_id, notice.leg_id!);
      return leg?.state === 'failed' && latest?.attempt_id === notice.attempt_id ? notice.kind : null;
    }
    case 'credit_used': {
      const applicationId = notice.state_key.slice(notice.state_key.indexOf(':') + 1);
      return await recorded({ state_key: adjustmentNoticeStateKey('credit_restored', applicationId) })
        ? null : notice.kind;
    }
    case 'repayment_due':
      // Once released, the payment request tells both facts.
      if (await recorded({ kind: 'repayment_requested' })) return null;
      return await amountDueOn(knex, tenant, adjustment) ? notice.kind : 'funds_returned';
    case 'repayment_requested':
      return await amountDueOn(knex, tenant, adjustment) ? notice.kind : null;
    default:
      return notice.kind;
  }
}

/** Template facts from the client portal's allowlisted read model. */
async function noticeContext(
  knex: Knex,
  tenant: string,
  locale: string,
  adjustment: AlgapayAdjustmentRow,
  entries: Array<{ notice: NoticeRow; kind: AdjustmentNoticeKind; adjustment: AlgapayAdjustmentRow }>,
) {
  const { client_id: clientId, billing_profile_id: profileId, currency_code: currency } = adjustment;
  const db = tenantDb(knex, tenant);
  const ledger = algapayAdjustmentTables(knex, tenant);
  const scope = await loadClientCreditScope(knex, tenant, clientId, new Set([profileId]));
  const money = (minor: number) => formatCurrencyFromMinorUnits(minor, locale, currency);

  const legs = new Map<string, { converted: boolean; creditNoteId: string | null }>();
  const attemptNumbers = new Map<string, number>();
  for (const { notice } of entries) {
    if (!notice.leg_id) continue;
    const ids = { adjustment_id: notice.adjustment_id, leg_id: notice.leg_id };
    if (!legs.has(notice.leg_id)) {
      const leg = await ledger.legs().findOne(ids);
      const issued = await ledger.effects().findOne({ leg_id: notice.leg_id, effect_kind: 'credit_issuance' });
      legs.set(notice.leg_id, {
        converted: Boolean(leg?.replaces_leg_id),
        creditNoteId: issued?.credit_note_invoice_id ?? null,
      });
    }
    if (notice.attempt_id && !attemptNumbers.has(notice.attempt_id)) {
      const attempt = await ledger.attempts().findOne({ ...ids, attempt_id: notice.attempt_id });
      attemptNumbers.set(notice.attempt_id, attempt?.attempt_number ?? 1);
    }
  }

  const refs = await openableInvoices(knex, tenant, scope, [...new Set(entries.flatMap(entry => [
    entry.adjustment.source_invoice_id,
    entry.notice.target_invoice_id,
    entry.notice.leg_id ? legs.get(entry.notice.leg_id)?.creditNoteId : null,
  ]).filter((id): id is string => Boolean(id)))]);
  const balance = (await getClientCreditOverview(knex, tenant, scope)).balances
    .filter(row => row.currencyCode === currency)
    .reduce((total, row) => total + row.ordinaryAvailableMinor + row.refundAvailableMinor, 0);

  const items: Array<Record<string, unknown> & { sourceInvoice?: string }> = [];
  for (const { notice, kind, adjustment: source } of entries) {
    const leg = notice.leg_id ? legs.get(notice.leg_id) : undefined;
    const attempts = notice.attempt_id ? (attemptNumbers.get(notice.attempt_id) ?? 1) : 1;
    const sourceRef = refs.get(source.source_invoice_id);
    const targetRef = notice.target_invoice_id ? refs.get(notice.target_invoice_id) : undefined;
    // A deleted invoice keeps the number it had; one not yet client-facing shows none.
    const deletedTarget = notice.target_invoice_id && !targetRef &&
      !await db.table('invoices').where({ invoice_id: notice.target_invoice_id }).first('invoice_id')
      ? notice.target_invoice_number : null;
    const isCash = ['refund_pending', 'funds_returned', 'refund_failed', 'repayment_due'].includes(kind);
    const method = isCash ? projectPaymentMethod((await db.table('invoice_payments')
      .where({ payment_id: source.source_payment_id })
      .first(knex.raw("metadata->>'algapay_method' as method")))?.method) : null;
    const isCredit = ['credit_available', 'credit_used', 'credit_restored'].includes(kind);
    const due = kind === 'repayment_due' || kind === 'repayment_requested'
      ? await amountDueOn(knex, tenant, source) : null;
    const linked = targetRef ?? sourceRef;
    items.push({
      [TEMPLATE_FLAG[kind]]: true,
      amount: money(Number(notice.amount_minor)),
      date: formatDate(notice.created_at, locale),
      sourceInvoice: sourceRef?.invoiceNumber,
      appliedInvoice: targetRef?.invoiceNumber ?? deletedTarget,
      creditNote: leg?.creditNoteId ? refs.get(leg.creditNoteId)?.invoiceNumber : undefined,
      isCash,
      card: method === 'card',
      bank: method === 'bank_account',
      original: method === 'original',
      retrying: kind === 'refund_pending' && attempts > 1,
      retryResult: kind !== 'refund_pending' && attempts > 1,
      converted: kind === 'credit_available' && leg?.converted,
      earlierReturned: kind === 'repayment_requested',
      nonExpiring: isCredit,
      amountDue: due ? money(due) : undefined,
      safeText: source.client_safe_text ?? undefined,
      linkedInvoice: linked?.invoiceNumber,
      url: linked ? await buildPortalInvoiceUrl(tenant, linked.invoiceId) ?? undefined : undefined,
    });
  }

  const client = await db.table('clients').where({ client_id: clientId }).first('client_name');
  return {
    notice: {
      clientName: client?.client_name ?? '',
      items,
      statuses: [...new Set(entries.map(entry => TEMPLATE_FLAG[entry.kind]))].map(flag => ({ [flag]: true })),
      invoiceNumbers: [...new Set(items.flatMap(item => item.sourceInvoice ?? []))].join(', '),
      balance: money(balance),
      currency,
    },
  };
}

async function deliver(knex: Knex, tenant: string, claim: Claim) {
  const db = tenantDb(knex, tenant);
  const ledger = algapayAdjustmentTables(knex, tenant);
  const email = claim.rows[0].recipient_email;
  const notices: NoticeRow[] = await db.table(NOTICES)
    .whereIn('notice_id', claim.rows.map(row => row.notice_id))
    .orderBy(['created_at', 'state_key'])
    .select('*');

  const entries: Array<{ notice: NoticeRow; kind: AdjustmentNoticeKind; adjustment: AlgapayAdjustmentRow }> = [];
  const dropped: Record<'superseded' | 'skipped', string[]> = { superseded: [], skipped: [] };
  const live: string[] = [];
  for (const notice of notices) {
    const ids = claim.rows.filter(row => row.notice_id === notice.notice_id).map(row => row.delivery_id);
    const adjustment = await ledger.adjustments().findOne({ adjustment_id: notice.adjustment_id });
    // Rechecked at send time: contacts and portal access change.
    const authorized = adjustment && (await resolveAdjustmentNoticeRecipients(
      knex, tenant, adjustment.client_id, adjustment.billing_profile_id,
    )).some(candidate => normalize(candidate) === claim.rows[0].recipient_key);
    const kind = authorized ? await currentKind(knex, tenant, notice, adjustment) : null;
    if (!authorized) dropped.skipped.push(...ids);
    else if (!kind) dropped.superseded.push(...ids);
    else {
      entries.push({ notice, kind, adjustment });
      live.push(...ids);
    }
  }
  await finish(knex, tenant, claim.workerId, dropped.superseded, { status: 'superseded' });
  await finish(knex, tenant, claim.workerId, dropped.skipped, { status: 'skipped', last_error: 'Recipient is no longer authorized' });
  if (!entries.length) return 'dropped';

  const userInfo = await getUserInfoForEmail(tenant, email);
  const preferences = await emailPreferencesEnabled(knex, tenant, SUBTYPE, userInfo?.userId);
  if (!preferences.enabled) {
    await finish(knex, tenant, claim.workerId, live, { status: 'skipped', last_error: 'Disabled by notification settings' });
    return 'dropped';
  }

  const [{ adjustment }] = entries;
  const locale = await resolveEmailLocale(tenant, { ...(userInfo ?? { email }), clientId: adjustment.client_id });
  await sendEventEmail({
    mailClass: 'billing',
    tenantId: tenant,
    to: email,
    subject: 'Refund and credit update',
    template: TEMPLATE,
    locale,
    recipientClientId: adjustment.client_id,
    notificationSubtypeId: preferences.subtypeId,
    entityType: 'invoice',
    entityId: adjustment.source_invoice_id,
    callerOwnsRetries: true,
    context: await noticeContext(knex, tenant, locale, adjustment, entries),
  });
  await finish(knex, tenant, claim.workerId, live, { status: 'sent', sent_at: knex.fn.now(), last_error: null });
  return 'sent';
}

export async function runAlgaPayAdjustmentNotices(
  knex: Knex, tenant: string,
): Promise<AdjustmentNoticeRunSummary> {
  const summary: AdjustmentNoticeRunSummary = { flag: 'unavailable', sent: 0, retrying: 0, exhausted: 0 };
  // Outside every transaction: evaluation can use the network.
  const flag = await featureFlags.evaluate(ALGAPAY_FEATURE_FLAG, { tenantId: tenant });
  if (flag.status !== 'evaluated') return summary;
  if (!flag.enabled) {
    await suppressWaiting(knex, tenant);
    return { ...summary, flag: 'off' };
  }
  summary.flag = 'on';

  const pendingAdjustments: Array<{ adjustment_id: string }> = await tenantDb(knex, tenant).table(NOTICES)
    .where({ status: 'pending' }).groupBy('adjustment_id').orderByRaw('min(created_at)')
    .limit(BATCH_LIMIT).select('adjustment_id');
  if (pendingAdjustments.length) {
    const ledger = algapayAdjustmentTables(knex, tenant);
    const scopes = new Map<string, { clientId: string; billingProfileId: string; adjustmentIds: string[] }>();
    for (const { adjustment_id } of pendingAdjustments) {
      const adjustment = await ledger.adjustments().findOne({ adjustment_id });
      if (!adjustment) {
        logger.error('[AlgaPayAdjustmentNotices] Refund notice adjustment not found', { tenant, adjustmentId: adjustment_id });
        continue;
      }
      const scope = `${adjustment.client_id}:${adjustment.billing_profile_id}:${adjustment.currency_code}`;
      const group = scopes.get(scope) ?? {
        clientId: adjustment.client_id,
        billingProfileId: adjustment.billing_profile_id,
        adjustmentIds: [],
      };
      group.adjustmentIds.push(adjustment_id);
      scopes.set(scope, group);
    }
    for (const [scope, group] of scopes) {
      try {
        await planScope(knex, tenant, scope, group.clientId, group.billingProfileId, group.adjustmentIds);
      } catch (error) {
        logger.error('[AlgaPayAdjustmentNotices] Could not plan a notice', { tenant, scope, error });
      }
    }
  }

  const tried = new Set<string>();
  for (let count = 0; count < BATCH_LIMIT; count++) {
    const claim = await claimMessage(knex, tenant, tried);
    if (!claim) break;
    if (claim === 'taken') continue;
    try {
      if (await deliver(knex, tenant, claim) === 'sent') summary.sent += 1;
    } catch (error) {
      const exhausted = claim.attempt >= MAX_ATTEMPTS;
      summary[exhausted ? 'exhausted' : 'retrying'] += 1;
      const message = error instanceof Error ? error.message : String(error);
      logger.error('[AlgaPayAdjustmentNotices] Delivery failed', {
        tenant, deliveryId: claim.rows[0].delivery_id, attempt: claim.attempt, error: message,
      });
      await finish(knex, tenant, claim.workerId, claim.rows.map(row => row.delivery_id), {
        status: exhausted ? 'exhausted' : 'pending',
        last_error: message.slice(0, 500),
        ...(exhausted ? {} : { available_at: afterMinutes(knex, RETRY_MINUTES[claim.attempt - 1]) }),
      });
    }
  }
  return summary;
}
