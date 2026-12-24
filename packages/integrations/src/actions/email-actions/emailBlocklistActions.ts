'use server';

import { withAuth } from '@alga-psa/auth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { isNoReplyAddress } from '@alga-psa/shared/lib/email/noReplyAddress';
import { isValidEmail } from '@alga-psa/validation';
import { requireOutboundEmailAdmin } from './mspOutboundEmailAccess';

// Contact views only need the status of the addresses currently on the contact.
// Both entry points manage the same tenant policy, even for addresses without a contact.
export const listBlockedRecipients = withAuth(async (user, { tenant }, addresses?: string[]): Promise<string[] | null> => {
  const { knex } = await createTenantKnex();
  if (!(await requireOutboundEmailAdmin(user, knex)).allowed) return null;

  const query = tenantDb(knex, tenant).table('email_blocked_recipients');
  query.where({ is_blocked: true });
  if (addresses) query.whereIn('email_address', addresses.map(address => address.trim().toLowerCase()));
  return query.orderBy('email_address').pluck('email_address');
});

export const setRecipientBlocked = withAuth(async (user, { tenant }, address: string, blocked: boolean) => {
  const { knex } = await createTenantKnex();
  if (!(await requireOutboundEmailAdmin(user, knex)).allowed) throw new Error('Permission denied');

  const email_address = typeof address === 'string' ? address.trim().toLowerCase() : '';
  if (typeof blocked !== 'boolean' || email_address.length > 254 || !isValidEmail(email_address)) {
    throw new Error('Invalid recipient');
  }
  const query = tenantDb(knex, tenant).table('email_blocked_recipients');
  if (blocked) {
    await query.insert({ tenant, email_address, is_blocked: true })
      .onConflict(['tenant', 'email_address']).merge({ is_blocked: true });
  } else if (isNoReplyAddress(email_address)) {
    await query.where({ email_address }).update({ is_blocked: false });
  } else {
    await query.where({ email_address }).del();
  }
});
