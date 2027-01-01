import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { buildTenantPortalUrl } from '@alga-psa/tenancy/server';
import { isAssetCheckoutError, resendCheckoutAcceptance } from '@alga-psa/shared/models/assetCheckoutModel';
import type { CheckoutAcceptanceEmailOutcome } from '@alga-psa/shared/utils/checkoutAcceptanceEmailSeam';
import { getConnection } from '../../db/db';
import { resolveEventEmailLocale, sendEventEmail, type SendEmailParams } from '../../notifications/sendEventEmail';
import { ACCEPTANCE_LINK_PATH_PREFIX } from '../../acceptance/publicAcceptancePaths';
import { displayName, formatInstant, isAssetNotificationEnabled } from './assetEmailCommon';

/**
 * Acceptance-request email (plan 2026-11-09-asset-checkout-parity, S33 / F040).
 *
 * DECISION: the acceptance email is NOT governed by the receipt toggles (`email_holders_on_checkout`,
 * `notifyHolder`). Acceptance cannot happen without the link, so it goes out whenever an acceptance
 * request is pending. It still respects the tenant's notification settings and the "Acceptance Request"
 * subtype / category gate (PRD E4 / E3).
 *
 * The raw link token is minted here (via resendCheckoutAcceptance, which revokes earlier links as
 * `superseded`, so a redelivered event leaves exactly one live link) and goes straight into the email.
 * It is never logged, published or stored.
 */

const LOG_PREFIX = '[AssetAcceptanceEmail]';
const SUBTYPE = 'Acceptance Request';
const TEMPLATE = 'asset-acceptance-request';

/** Resend errors that just mean "nothing to send": skipped quietly. */
const QUIET_CODES = new Set(['checkout_not_found', 'checkout_not_open', 'acceptance_not_required', 'acceptance_already_decided']);

export interface SendAcceptanceRequestOptions {
  /**
   * Event-driven sends must only act on a still-pending request, so a late redelivery cannot reopen a
   * declined checkout. The MSP Resend action leaves this off (a declined request may be re-asked).
   */
  requirePending?: boolean;
}

/** Issues a fresh link for the checkout and emails it to the request's recipient. Never throws. */
export async function sendCheckoutAcceptanceRequestEmail(
  tenant: string,
  checkoutId: string,
  actorUserId: string | null,
  options: SendAcceptanceRequestOptions = {},
): Promise<CheckoutAcceptanceEmailOutcome> {
  try {
    const db = await getConnection(tenant);
    const scoped = tenantDb(db, tenant);

    const checkout = await scoped.table('checkouts').where({ checkout_id: checkoutId }).first();
    if (!checkout || checkout.state !== 'open' || checkout.item_kind !== 'asset') return { sent: false, reason: 'not_open_asset_checkout' };
    if (!checkout.acceptance_request_id) return { sent: false, reason: 'acceptance_not_required' };
    if (options.requirePending ? checkout.acceptance_state !== 'pending' : checkout.acceptance_state === 'not_required' || checkout.acceptance_state === 'accepted') {
      return { sent: false, reason: 'not_pending' };
    }

    // Without a public origin there is no link to send; check before minting a token.
    if ((await buildTenantPortalUrl(tenant, ACCEPTANCE_LINK_PATH_PREFIX)) === null) {
      logger.warn(`${LOG_PREFIX} No public base URL; acceptance email not sent`, { tenant, checkoutId });
      return { sent: false, reason: 'no_public_url' };
    }

    const current = await scoped.table('acceptance_requests').where({ request_id: checkout.acceptance_request_id }).first();
    if (!current) return { sent: false, reason: 'request_not_found' };

    const gate = await isAssetNotificationEnabled(db, tenant, SUBTYPE, current.user_id ?? undefined);
    if (!gate.enabled) {
      logger.info(`${LOG_PREFIX} Acceptance email suppressed by notification settings`, { tenant, subtype: SUBTYPE });
      return { sent: false, reason: 'notifications_disabled' };
    }

    let resent;
    try {
      resent = await resendCheckoutAcceptance(db, tenant, checkoutId, { actorUserId });
    } catch (error) {
      if (isAssetCheckoutError(error) && QUIET_CODES.has(error.code)) return { sent: false, reason: error.code };
      throw error;
    }

    const request = await scoped.table('acceptance_requests').where({ request_id: resent.requestId }).first();
    const recipientEmail = typeof request?.recipient_email === 'string' ? request.recipient_email.trim() : '';
    if (!request || !recipientEmail) return { sent: false, reason: 'no_recipient' };
    const url = await buildTenantPortalUrl(tenant, `${ACCEPTANCE_LINK_PATH_PREFIX}/${resent.token}`);
    if (!url) return { sent: false, reason: 'no_public_url' };

    const asset = await scoped.table('assets').where({ asset_id: checkout.item_id }).first('name', 'asset_tag');
    const client = checkout.client_id
      ? await scoped.table('clients').where({ client_id: checkout.client_id }).first('client_name')
      : null;
    const tenantRow = await db('tenants').where({ tenant }).first('client_name');
    let holderName = '';
    if (request.contact_id) {
      const contact = await scoped.table('contacts').where({ contact_name_id: request.contact_id }).first('full_name');
      holderName = contact?.full_name ?? '';
    } else if (request.user_id) {
      holderName = await displayName(db, tenant, request.user_id);
    }

    const params: Omit<SendEmailParams, 'subject' | 'context'> = {
      mailClass: 'general',
      tenantId: tenant,
      to: recipientEmail,
      template: TEMPLATE,
      entityType: 'asset',
      entityId: checkout.item_id,
      ...(request.contact_id ? { contactId: request.contact_id } : {}),
      ...(request.user_id ? { recipientUserId: request.user_id } : {}),
      ...(gate.subtypeId ? { notificationSubtypeId: gate.subtypeId } : {}),
    };
    const locale = await resolveEventEmailLocale(params);

    await sendEventEmail({
      ...params,
      locale,
      subject: 'Acceptance request',
      context: {
        asset: { name: asset?.name ?? '', tag: asset?.asset_tag ?? '' },
        client: { name: client?.client_name ?? '' },
        holder: { name: holderName },
        checkout: {
          at: formatInstant(new Date(checkout.checked_out_at).toISOString(), locale, true),
          expectedCheckin: checkout.expected_checkin_at ? formatInstant(new Date(checkout.expected_checkin_at).toISOString(), locale, false) : '',
          note: checkout.note ?? '',
          byName: await displayName(db, tenant, checkout.checked_out_by ?? undefined),
        },
        company: { name: tenantRow?.client_name ?? '' },
        acceptance: { url },
      },
    });
    return { sent: true, checkout: resent.checkout, requestId: resent.requestId, linkExpiresAt: resent.linkExpiresAt };
  } catch (error) {
    // Never include the token or link in logs, and never reach back into the checkout.
    logger.error(`${LOG_PREFIX} Failed to send acceptance request email`, {
      tenant, checkoutId, error: error instanceof Error ? error.message : String(error),
    });
    return { sent: false, reason: 'error' };
  }
}
