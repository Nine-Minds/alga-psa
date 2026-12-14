import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { getEmailEventChannel } from '@alga-psa/notifications';
import { EventSchemas, type BaseEvent } from '@alga-psa/event-bus/events';
import { resolveEffectiveContact } from '@alga-psa/shared/models/assetCheckoutModel';
import { getAssetCheckoutSettings } from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import { getConnection } from '../../db/db';
import { getEventBus } from '../index';
import { resolveEventEmailLocale, sendEventEmail, type SendEmailParams } from '../../notifications/sendEventEmail';

/**
 * Checkout / check-in receipts for asset holders (plan 2026-11-09-asset-checkout-parity, F039/F043).
 *
 * Mail goes out only when ALL hold: the item is an asset, the dialog asked for it
 * (`payload.notifyHolder === true`), the tenant enabled the matching receipt setting, and the
 * tenant's notification settings / `Assets` category / subtype are on. The template lookup
 * (tenant override, else system) is sendEventEmail's; this file never reads templates itself.
 */

const LOG_PREFIX = '[AssetEmailSubscriber]';
const EVENT_TYPES = ['ASSET_CHECKED_OUT', 'ASSET_CHECKED_IN'] as const;
type AssetEmailEventType = (typeof EVENT_TYPES)[number];

const RECEIPTS: Record<AssetEmailEventType, { subtype: string; template: string }> = {
  ASSET_CHECKED_OUT: { subtype: 'Checkout Receipt', template: 'asset-checkout-receipt' },
  ASSET_CHECKED_IN: { subtype: 'Check-in Receipt', template: 'asset-checkin-receipt' },
};

interface AssetReceiptPayload {
  tenantId: string;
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

interface ReceiptRecipient {
  email: string;
  /** The recipient's own display name (contacts only); used to greet an effective contact. */
  name?: string;
  userId?: string;
  contactId?: string;
  clientId?: string;
}

async function isAssetNotificationEnabled(
  db: Knex,
  tenantId: string,
  subtypeName: string,
  recipientUserId?: string
): Promise<{ enabled: boolean; subtypeId?: number }> {
  const scoped = tenantDb(db, tenantId);

  const settings = await scoped.table('notification_settings').first();
  if (settings && !settings.is_enabled) return { enabled: false };

  const subtype = await scoped.table('notification_subtypes').where({ name: subtypeName }).first();
  if (!subtype) {
    // The migration seeds it; a tenant without it has not been migrated, so send nothing.
    logger.warn(`${LOG_PREFIX} Notification subtype not found`, { subtypeName, tenantId });
    return { enabled: false };
  }

  const subtypeSetting = await scoped.table('tenant_notification_subtype_settings').where({ subtype_id: subtype.id }).first();
  if (!(subtypeSetting?.is_enabled ?? true)) return { enabled: false };

  const categorySetting = await scoped.table('tenant_notification_category_settings').where({ category_id: subtype.category_id }).first();
  if (!(categorySetting?.is_enabled ?? true)) return { enabled: false };

  if (recipientUserId) {
    const preference = await scoped
      .table('user_notification_preferences')
      .where({ user_id: recipientUserId, subtype_id: subtype.id })
      .first();
    if (preference && !preference.is_enabled) return { enabled: false };
  }

  return { enabled: true, subtypeId: subtype.id };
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

/** Handles one ASSET_CHECKED_OUT / ASSET_CHECKED_IN event. Never throws. */
export async function handleAssetEmailEvent(event: BaseEvent): Promise<void> {
  try {
    const eventType = event.eventType as AssetEmailEventType;
    const receipt = RECEIPTS[eventType];
    const schema = EventSchemas[eventType];
    if (!receipt || !schema) return;

    const payload = (schema.parse(event) as { payload: AssetReceiptPayload }).payload;
    if (payload.itemKind !== 'asset' || payload.notifyHolder !== true) return;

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
    // A receipt failure must never reach back into the checkout.
    logger.error(`${LOG_PREFIX} Failed to send asset receipt email`, {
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
    logger.info(`${LOG_PREFIX} Registered`, { channel });
  } catch (error) {
    logger.error('Failed to register asset email subscriber:', error);
    throw error;
  }
}

export async function unregisterAssetEmailSubscriber(): Promise<void> {
  try {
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
