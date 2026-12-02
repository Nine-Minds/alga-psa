import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveTicketEmailTemplate } from './templateVariables/ticketEmailAudience';

export type NotificationGate =
  | { kind: 'allowed'; subtype: { id: number; category_id: number } }
  | { kind: 'globally-disabled' }
  | { kind: 'subtype-missing' }
  | { kind: 'subtype-disabled' }
  | { kind: 'category-disabled'; categoryId: number };

/** Shared tenant gate for email delivery and the activity recorded at submit time. */
export async function readNotificationGate(
  knex: Knex,
  tenantId: string,
  subtypeName: string,
): Promise<NotificationGate> {
  const scopedDb = tenantDb(knex, tenantId);
  const settings = await scopedDb.table('notification_settings').first();

  let gate: NotificationGate;

  if (settings && !settings.is_enabled) {
    gate = { kind: 'globally-disabled' };
  } else {
    const subtype = await scopedDb.table('notification_subtypes')
      .where({ name: subtypeName })
      .first();

    if (!subtype) {
      gate = { kind: 'subtype-missing' };
    } else {
      const [subtypeSetting, categorySetting] = await Promise.all([
        scopedDb.table('tenant_notification_subtype_settings')
          .where({ subtype_id: subtype.id })
          .first(),
        scopedDb.table('tenant_notification_category_settings')
          .where({ category_id: subtype.category_id })
          .first(),
      ]);

      if (subtypeSetting && !subtypeSetting.is_enabled) {
        gate = { kind: 'subtype-disabled' };
      } else if (categorySetting && !categorySetting.is_enabled) {
        gate = { kind: 'category-disabled', categoryId: subtype.category_id };
      } else {
        gate = { kind: 'allowed', subtype: { id: subtype.id, category_id: subtype.category_id } };
      }
    }
  }

  return gate;
}

export async function contactCommentEmailEnabled(
  knex: Knex,
  tenantId: string,
  resolveGate = readNotificationGate,
): Promise<boolean> {
  const { subtype } = resolveTicketEmailTemplate('ticket-comment-added', 'Ticket Comment Added', 'client');
  const gate = await resolveGate(knex, tenantId, subtype);
  // Missing subtype rows use the email sender's existing send-by-default fallback.
  return gate.kind === 'allowed' || gate.kind === 'subtype-missing';
}
