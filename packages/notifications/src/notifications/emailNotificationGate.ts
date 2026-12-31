/**
 * The administrator and personal switches an outbound notification must pass.
 *
 * `EmailNotificationService.sendNotification` applies these for every sender
 * that goes through it. A sender that needs attachments cannot use that path —
 * it compiles and sends its own message through `TenantEmailService.sendEmail`
 * — so it asks here instead, and reads the same four switches in the same order
 * through `resolveEmailPreferenceEnabled`: without this, a subtype a user has
 * switched off on their profile screen would keep arriving.
 *
 * The tenant-level answer is resolved once per send and the personal answer per
 * recipient, because that is where the queries differ.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveEmailPreferenceEnabled } from './emailPreferenceState';

/** Which switch refused. `opted_out` is the recipient's own; the rest are an administrator's. */
export type EmailNotificationBlock =
  | 'subtype_missing'
  | 'notifications_disabled'
  | 'category_disabled'
  | 'subtype_disabled'
  | 'opted_out';

export interface EmailNotificationGate {
  /** For `email_sending_logs` attribution; null when the subtype is gone. */
  subtypeId: number | null;
  /** Set when an administrator switch already blocks every recipient. */
  blocked: EmailNotificationBlock | null;
}

/**
 * The tenant-wide half of the gate: notifications enabled at all, the category
 * enabled, the subtype enabled. Both category and subtype default to enabled
 * when the tenant has no row, matching `sendNotification`.
 */
export async function resolveEmailNotificationGate(
  knex: Knex | Knex.Transaction,
  tenant: string,
  subtypeName: string,
): Promise<EmailNotificationGate> {
  const db = tenantDb(knex, tenant);
  // Global table: the subtype and its category are product definitions, not
  // tenant rows. Only the override tables below are tenant-scoped.
  const subtype = await db.table('notification_subtypes').where({ name: subtypeName }).first();
  if (!subtype) return { subtypeId: null, blocked: 'subtype_missing' };

  const settings = await db.table('notification_settings').first('is_enabled');
  if (!resolveEmailPreferenceEnabled(settings?.is_enabled, true, true, true)) {
    return { subtypeId: subtype.id, blocked: 'notifications_disabled' };
  }

  const categorySetting = await db
    .table('tenant_notification_category_settings')
    .where({ category_id: subtype.category_id })
    .first('is_enabled');
  if (!resolveEmailPreferenceEnabled(true, categorySetting?.is_enabled, true, true)) {
    return { subtypeId: subtype.id, blocked: 'category_disabled' };
  }

  const subtypeSetting = await db
    .table('tenant_notification_subtype_settings')
    .where({ subtype_id: subtype.id })
    .first('is_enabled');
  if (!resolveEmailPreferenceEnabled(true, true, subtypeSetting?.is_enabled, true)) {
    return { subtypeId: subtype.id, blocked: 'subtype_disabled' };
  }

  return { subtypeId: subtype.id, blocked: null };
}

/**
 * The personal half: the recipient's own switch for this subtype.
 *
 * A contact is matched through the portal user that carries them, which is the
 * account whose profile screen shows that switch; a contact with no portal
 * account has nothing to have switched off.
 */
export async function resolveRecipientEmailNotificationBlock(
  knex: Knex | Knex.Transaction,
  tenant: string,
  gate: EmailNotificationGate,
  recipient: { userId?: string | null; contactId?: string | null },
): Promise<EmailNotificationBlock | null> {
  if (gate.blocked) return gate.blocked;
  if (gate.subtypeId === null) return 'subtype_missing';

  const db = tenantDb(knex, tenant);
  let userIds: string[] = [];
  if (recipient.userId) {
    userIds = [recipient.userId];
  } else if (recipient.contactId) {
    const portalUsers = await db
      .table('users')
      .where({ contact_id: recipient.contactId })
      .select('user_id');
    userIds = portalUsers.map((row: { user_id: string }) => row.user_id);
  }
  if (userIds.length === 0) return null;

  const preferences = await db
    .table('user_notification_preferences')
    .whereIn('user_id', userIds)
    .andWhere({ subtype_id: gate.subtypeId })
    .select('is_enabled');
  // An opt-out wins: a recipient who turned this off on any of their accounts
  // asked not to receive it.
  const optedOut = preferences.some((row: { is_enabled: boolean }) => row.is_enabled === false);
  return optedOut ? 'opted_out' : null;
}
