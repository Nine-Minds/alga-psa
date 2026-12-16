import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { getEmailEventChannel } from '@alga-psa/notifications';
import { EventSchemas, type BaseEvent } from '@alga-psa/event-bus/events';
import { resolveCheckoutTimezone, resolveEffectiveContact } from '@alga-psa/shared/models/assetCheckoutModel';
import { getAssetCheckoutSettings } from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import { checkoutDueDate } from '@alga-psa/shared/models/checkoutOverdue';
import { featureFlags } from '../../feature-flags/featureFlags';
import { Temporal } from '@js-temporal/polyfill';
import { getConnection } from '../../db/db';
import { getEventBus } from '../index';
import { resolveEventEmailLocale, sendEventEmail, type SendEmailParams } from '../../notifications/sendEventEmail';
import { displayName, formatInstant, isAssetNotificationEnabled } from './assetEmailCommon';
import { sendCheckoutAcceptanceRequestEmail } from './assetAcceptanceEmail';
import { enqueueCheckoutAcceptanceReceipt } from '../../jobs/handlers/storeCheckoutAcceptanceReceiptHandler';
import { registerCheckoutAcceptanceEmailSender, registerCheckoutAcceptanceReceiptEnqueuer } from '@alga-psa/shared/utils/checkoutAcceptanceEmailSeam';

/**
 * Checkout / check-in receipts for asset holders (plan 2026-11-09-asset-checkout-parity, F039/F043).
 *
 * Mail goes out only when ALL hold: the item is an asset, the dialog asked for it
 * (`payload.notifyHolder === true`), the tenant enabled the matching receipt setting, and the
 * tenant's notification settings / `Assets` category / subtype are on. The template lookup
 * (tenant override, else system) is sendEventEmail's; this file never reads templates itself.
 *
 * The acceptance-request email (S33 / F040) is separate: it is sent for any pending acceptance and is not
 * governed by `notifyHolder` or the receipt settings (see assetAcceptanceEmail.ts).
 */

const LOG_PREFIX = '[AssetEmailSubscriber]';
const RECEIPT_EVENT_TYPES = ['ASSET_CHECKED_OUT', 'ASSET_CHECKED_IN'] as const;
const EVENT_TYPES = [...RECEIPT_EVENT_TYPES, 'ASSET_CHECKIN_DUE'] as const;
type AssetEmailEventType = (typeof RECEIPT_EVENT_TYPES)[number];

/**
 * Check-in reminder / overdue mail (S34, F041). `due` sends nothing. Gated server-side by the `asset-checkout` flag
 * (the trigger fires for every open checkout, including migrated loaners and imports) and by the tenant's
 * `email_holders_on_checkout` setting; there is no dedicated reminder/overdue toggle.
 */
const CHECKIN_DUE_MAIL: Record<string, { subtype: string; template: string; subject: string }> = {
  reminder: { subtype: 'Check-in Reminder', template: 'asset-checkin-reminder', subject: 'Check-in reminder' },
  overdue: { subtype: 'Checkout Overdue', template: 'asset-checkout-overdue', subject: 'Checkout overdue' },
};

const RECEIPTS: Record<AssetEmailEventType, { subtype: string; template: string }> = {
  ASSET_CHECKED_OUT: { subtype: 'Checkout Receipt', template: 'asset-checkout-receipt' },
  ASSET_CHECKED_IN: { subtype: 'Check-in Receipt', template: 'asset-checkin-receipt' },
};

interface AssetReceiptPayload {
  tenantId: string;
  checkoutId?: string;
  acceptanceState?: string;
  itemKind?: string;
  itemId?: string;
  assetId?: string;
  clientId?: string;
  holderKind?: string;
  holderId?: string;
  holderName?: string;
  expectedCheckinAt?: string;
  checkedOutAt?: string;
  checkedInAt?: string;
  checkedOutByUserId?: string;
  checkedInByUserId?: string;
  note?: string;
  notifyHolder?: boolean;
}

interface AssetCheckinDuePayload {
  tenantId: string;
  checkoutId: string;
  itemKind?: string;
  itemId?: string;
  assetId?: string;
  holderName?: string;
  expectedCheckinAt: string;
  phase: string;
}

interface ReceiptRecipient {
  email: string;
  /** The recipient's own display name (contacts only); used to greet an effective contact. */
  name?: string;
  userId?: string;
  contactId?: string;
  clientId?: string;
}

async function contactRecipient(db: Knex, tenantId: string, contactId: string): Promise<ReceiptRecipient | null> {
  const contact = await tenantDb(db, tenantId)
    .table('contacts')
    .where({ contact_name_id: contactId })
    .first('contact_name_id', 'email', 'client_id', 'full_name');
  const email = typeof contact?.email === 'string' ? contact.email.trim() : '';
  if (!email) return null;
  return {
    email,
    name: typeof contact.full_name === 'string' ? contact.full_name.trim() || undefined : undefined,
    contactId: contact.contact_name_id,
    clientId: contact.client_id ?? undefined,
  };
}

/**
 * Who gets the receipt. contact -> the contact; user -> the user; location/asset -> only the
 * effective contact, and only when `notify_effective_holder` is on; client (and anything else) -> nobody.
 * The effective contact is resolved from the event's holder, never from `assets.contact_name_id`,
 * which a check-in has already cleared.
 */
export async function resolveReceiptRecipient(
  db: Knex,
  tenantId: string,
  payload: Pick<AssetReceiptPayload, 'holderKind' | 'holderId'>,
  notifyEffectiveHolder: boolean
): Promise<ReceiptRecipient | null> {
  const { holderKind, holderId } = payload;
  if (!holderId) return null;

  switch (holderKind) {
    case 'contact':
      return contactRecipient(db, tenantId, holderId);
    case 'user': {
      const user = await tenantDb(db, tenantId)
        .table('users')
        .where({ user_id: holderId })
        .first('user_id', 'email', 'is_inactive');
      const email = typeof user?.email === 'string' ? user.email.trim() : '';
      if (!email || user?.is_inactive) return null;
      return { email, userId: user.user_id };
    }
    case 'location':
    case 'asset': {
      if (!notifyEffectiveHolder) return null;
      // A location has no effective contact under PRD A5 (effective contact is defined through
      // asset-holder chains only), so F043 sends nothing for it; an asset resolves through its chain.
      const effectiveContactId = holderKind === 'asset' ? await resolveEffectiveContact(db, tenantId, holderId) : null;
      return effectiveContactId ? contactRecipient(db, tenantId, effectiveContactId) : null;
    }
    default:
      return null;
  }
}

function formatInstant(value: string | undefined, locale: string, withTime: boolean): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      ...(withTime ? { timeStyle: 'short' } : {}),
      timeZone: 'UTC',
    }).format(date) + (withTime ? ' UTC' : '');
  } catch {
    return value;
  }
}

async function displayName(db: Knex, tenantId: string, userId?: string): Promise<string> {
  if (!userId) return '';
  const user = await tenantDb(db, tenantId).table('users').where({ user_id: userId }).first('first_name', 'last_name');
  return [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
}

/** Whole tenant-local days from the due date to today, at least 1 (the overdue phase only fires once past due). */
function overdueDays(expectedCheckinAt: string, timezone: string, now: Date = new Date()): number {
  const due = checkoutDueDate(expectedCheckinAt, timezone);
  if (!due) return 1;
  const today = Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(timezone).toPlainDate();
  const days = Temporal.PlainDate.from(due).until(today, { largestUnit: 'days' }).days;
  return Math.max(1, days);
}

/** Same rule as the emitter's `resolveReminderLeadDays` (packages/jobs assetCheckinDue.ts): only a positive integer lead is on. */
function hasReminderLeadTime(configured: number | null | undefined): boolean {
  return typeof configured === 'number' && Number.isInteger(configured) && configured > 0;
}

async function handleCheckinDueEvent(event: BaseEvent): Promise<void> {
  const payload = (EventSchemas.ASSET_CHECKIN_DUE.parse(event) as { payload: AssetCheckinDuePayload }).payload;
  const mail = CHECKIN_DUE_MAIL[payload.phase];
  if (!mail || payload.itemKind !== 'asset') return;

  const tenantId = payload.tenantId;
  const assetId = payload.assetId ?? payload.itemId;
  if (!tenantId || !assetId) return;

  if (!(await featureFlags.isEnabled('asset-checkout', { tenantId }))) return;

  const db = await getConnection(tenantId);
  const settings = await getAssetCheckoutSettings(db, tenantId);
  if (!settings.email_holders_on_checkout) return;
  if (payload.phase === 'reminder' && !hasReminderLeadTime(settings.reminder_lead_days)) return;

  const scoped = tenantDb(db, tenantId);
  const checkout = await scoped.table('checkouts').where({ checkout_id: payload.checkoutId }).first();
  if (!checkout || checkout.state !== 'open' || checkout.checked_in_at) return;
  const currentDue = checkout.expected_checkin_at ? new Date(checkout.expected_checkin_at).getTime() : NaN;
  if (currentDue !== new Date(payload.expectedCheckinAt).getTime()) return;

  // The holder comes from the live row, which is what the stale-checkout guard just validated.
  const holder = { holderKind: checkout.holder_kind as string, holderId: checkout.holder_id as string };
  const recipient = await resolveReceiptRecipient(db, tenantId, holder, settings.notify_effective_holder);
  if (!recipient) {
    logger.debug(`${LOG_PREFIX} No recipient with an email address for check-in due mail`, {
      tenantId, assetId, holderKind: holder.holderKind, phase: payload.phase,
    });
    return;
  }

  const gate = await isAssetNotificationEnabled(db, tenantId, mail.subtype, recipient.userId);
  if (!gate.enabled) {
    logger.info(`${LOG_PREFIX} Check-in due mail suppressed by notification settings`, { tenantId, subtype: mail.subtype });
    return;
  }

  const asset = await scoped.table('assets').where({ asset_id: assetId }).first('name', 'asset_tag');
  const client = checkout.client_id
    ? await scoped.table('clients').where({ client_id: checkout.client_id }).first('client_name')
    : null;
  const tenantRow = await db('tenants').where({ tenant: tenantId }).first('client_name');

  const params: Omit<SendEmailParams, 'subject' | 'context'> = {
    mailClass: 'general',
    tenantId,
    to: recipient.email,
    template: mail.template,
    entityType: 'asset',
    entityId: assetId,
    ...(recipient.contactId ? { contactId: recipient.contactId } : {}),
    ...(recipient.userId ? { recipientUserId: recipient.userId } : {}),
    ...(recipient.clientId ? { recipientClientId: recipient.clientId } : {}),
    ...(gate.subtypeId ? { notificationSubtypeId: gate.subtypeId } : {}),
  };
  const locale = await resolveEventEmailLocale(params);
  const timezone = await resolveCheckoutTimezone(db, tenantId);
  const checkedOutAt = checkout.checked_out_at ? new Date(checkout.checked_out_at).toISOString() : undefined;

  await sendEventEmail({
    ...params,
    locale,
    subject: mail.subject,
    context: {
      asset: { name: asset?.name ?? '', tag: asset?.asset_tag ?? '' },
      client: { name: client?.client_name ?? '' },
      holder: { name: (holder.holderKind === 'asset' ? recipient.name : undefined) ?? payload.holderName ?? '' },
      checkout: {
        at: formatInstant(checkedOutAt, locale, true),
        expectedCheckin: formatInstant(payload.expectedCheckinAt, locale, false),
        note: checkout.checkout_note ?? '',
        byName: await displayName(db, tenantId, checkout.checked_out_by ?? undefined),
      },
      company: { name: tenantRow?.client_name ?? '' },
      ...(payload.phase === 'overdue' ? { overdue: { days: overdueDays(payload.expectedCheckinAt, timezone) } } : {}),
    },
  });
}

/** Handles one asset email event (receipts and check-in due mail). Never throws. */
export async function handleAssetEmailEvent(event: BaseEvent): Promise<void> {
  try {
    if (event.eventType === 'ASSET_CHECKIN_DUE') {
      await handleCheckinDueEvent(event);
      return;
    }
    const eventType = event.eventType as AssetEmailEventType;
    const receipt = RECEIPTS[eventType];
    const schema = EventSchemas[eventType];
    if (!receipt || !schema) return;

    const payload = (schema.parse(event) as { payload: AssetReceiptPayload }).payload;
    if (payload.itemKind !== 'asset') return;

    // F040: a pending acceptance gets its link emailed regardless of the receipt toggles (see
    // assetAcceptanceEmail.ts). Never throws; the receipt below is independent of it.
    if (
      eventType === 'ASSET_CHECKED_OUT'
      && payload.acceptanceState === 'pending'
      && (payload.holderKind === 'contact' || payload.holderKind === 'user')
      && payload.checkoutId
      && payload.tenantId
    ) {
      await sendCheckoutAcceptanceRequestEmail(payload.tenantId, payload.checkoutId, payload.checkedOutByUserId ?? null, { requirePending: true });
    }

    if (payload.notifyHolder !== true) return;

    const tenantId = payload.tenantId;
    const assetId = payload.assetId ?? payload.itemId;
    if (!tenantId || !assetId) return;

    const db = await getConnection(tenantId);

    const settings = await getAssetCheckoutSettings(db, tenantId);
    const enabled = eventType === 'ASSET_CHECKED_OUT' ? settings.email_holders_on_checkout : settings.email_holders_on_checkin;
    if (!enabled) return;

    const recipient = await resolveReceiptRecipient(db, tenantId, payload, settings.notify_effective_holder);
    if (!recipient) {
      logger.debug(`${LOG_PREFIX} No recipient with an email address for receipt`, {
        tenantId, assetId, holderKind: payload.holderKind, eventType,
      });
      return;
    }

    const gate = await isAssetNotificationEnabled(db, tenantId, receipt.subtype, recipient.userId);
    if (!gate.enabled) {
      logger.info(`${LOG_PREFIX} Receipt suppressed by notification settings`, { tenantId, subtype: receipt.subtype });
      return;
    }

    const scoped = tenantDb(db, tenantId);
    const asset = await scoped.table('assets').where({ asset_id: assetId }).first('name', 'asset_tag');
    const client = payload.clientId
      ? await scoped.table('clients').where({ client_id: payload.clientId }).first('client_name')
      : null;
    const tenantRow = await db('tenants').where({ tenant: tenantId }).first('client_name');
    const actorId = eventType === 'ASSET_CHECKED_OUT' ? payload.checkedOutByUserId : payload.checkedInByUserId;

    const params: Omit<SendEmailParams, 'subject' | 'context'> = {
      mailClass: 'general',
      tenantId,
      to: recipient.email,
      template: receipt.template,
      entityType: 'asset',
      entityId: assetId,
      ...(recipient.contactId ? { contactId: recipient.contactId } : {}),
      ...(recipient.userId ? { recipientUserId: recipient.userId } : {}),
      ...(recipient.clientId ? { recipientClientId: recipient.clientId } : {}),
      ...(gate.subtypeId ? { notificationSubtypeId: gate.subtypeId } : {}),
    };
    const locale = await resolveEventEmailLocale(params);

    await sendEventEmail({
      ...params,
      locale,
      subject: eventType === 'ASSET_CHECKED_OUT' ? 'Checkout receipt' : 'Check-in receipt',
      context: {
        asset: { name: asset?.name ?? '', tag: asset?.asset_tag ?? '' },
        client: { name: client?.client_name ?? '' },
        // An asset holder's receipt goes to its effective contact, so greet that person, not the asset.
        holder: { name: (payload.holderKind === 'asset' ? recipient.name : undefined) ?? payload.holderName ?? '' },
        checkout: {
          at: formatInstant(payload.checkedOutAt ?? payload.checkedInAt, locale, true),
          expectedCheckin: formatInstant(payload.expectedCheckinAt, locale, false),
          note: payload.note ?? '',
          byName: await displayName(db, tenantId, actorId),
        },
        company: { name: tenantRow?.client_name ?? '' },
      },
    });
  } catch (error) {
    // A mail failure must never reach back into the checkout or the date trigger.
    logger.error(`${LOG_PREFIX} Failed to send asset email`, {
      eventType: event?.eventType,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function registerAssetEmailSubscriber(): Promise<void> {
  try {
    const channel = getEmailEventChannel();
    for (const eventType of EVENT_TYPES) {
      // @ts-ignore - EventType union
      await getEventBus().subscribe(eventType, handleAssetEmailEvent, { channel });
    }
    registerCheckoutAcceptanceEmailSender((tenant, checkoutId, actorUserId) =>
      sendCheckoutAcceptanceRequestEmail(tenant, checkoutId, actorUserId));
    registerCheckoutAcceptanceReceiptEnqueuer(enqueueCheckoutAcceptanceReceipt);
    logger.info(`${LOG_PREFIX} Registered`, { channel });
  } catch (error) {
    logger.error('Failed to register asset email subscriber:', error);
    throw error;
  }
}

export async function unregisterAssetEmailSubscriber(): Promise<void> {
  try {
    registerCheckoutAcceptanceEmailSender(undefined);
    registerCheckoutAcceptanceReceiptEnqueuer(undefined);
    const channel = getEmailEventChannel();
    for (const eventType of EVENT_TYPES) {
      // @ts-ignore - EventType union
      await getEventBus().unsubscribe(eventType, handleAssetEmailEvent, { channel });
    }
  } catch (error) {
    logger.error('Failed to unregister asset email subscriber:', error);
    throw error;
  }
}
