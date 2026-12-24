import type { Knex } from 'knex';
import addressparser from 'nodemailer/lib/addressparser';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import type { BaseEmailParams, EmailAddress } from './BaseEmailService';

type Recipients = Pick<BaseEmailParams, 'to' | 'cc' | 'bcc'>;
type Refusal = {
  success: false;
  error: string;
  metadata: { definitelyNotSent: true; retryable: boolean; errorCode: string };
};

// A string may be a display address or a list accepted by the SMTP transport.
// Keep its original representation unless a mailbox actually needs filtering.
function mailboxes(value: Recipients['to']): EmailAddress[] {
  return (Array.isArray(value) ? value : [value]).flatMap((entry) => {
    const raw = typeof entry === 'string' ? entry : entry.email;
    const parsed = addressparser(raw, { flatten: true });
    return parsed.map(({ address, name }) => ({
      email: address,
      name: typeof entry === 'string' ? name || undefined : entry.name || name || undefined,
    }));
  });
}

export async function checkOutboundRecipients(
  knex: Knex | Knex.Transaction,
  tenant: string,
  recipients: Recipients,
): Promise<{ allowed: true; recipients: Recipients; blocked: string[] } | { allowed: false; result: Refusal }> {
  try {
    const to = mailboxes(recipients.to);
    const cc = mailboxes(recipients.cc ?? []);
    const bcc = mailboxes(recipients.bcc ?? []);
    const key = (address: EmailAddress) => address.email.trim().toLowerCase();
    const addresses = [...new Set([...to, ...cc, ...bcc].map(key))];
    const blocked: string[] = await tenantDb(knex, tenant).table('email_blocked_recipients')
      .where({ is_blocked: true }).whereIn('email_address', addresses).pluck('email_address');
    if (!blocked.length) return { allowed: true, recipients, blocked };

    const excluded = new Set(blocked);
    const keep = (address: EmailAddress) => !excluded.has(key(address));
    const remaining = to.filter(keep);
    // Never redirect a personalized message or promote a blind copy to To.
    if (!remaining.length) {
      return {
        allowed: false,
        result: {
          success: false,
          error: 'Outbound email to this recipient is blocked.',
          metadata: { definitelyNotSent: true, retryable: false, errorCode: 'RECIPIENT_BLOCKED' },
        },
      };
    }

    return { allowed: true, recipients: { to: remaining, cc: cc.filter(keep), bcc: bcc.filter(keep) }, blocked };
  } catch (error) {
    logger.error('Could not check outbound email recipients', { tenant, error });
    return {
      allowed: false,
      result: {
        success: false,
        error: 'Could not check blocked email recipients.',
        metadata: { definitelyNotSent: true, retryable: true, errorCode: 'RECIPIENT_CHECK_FAILED' },
      },
    };
  }
}
