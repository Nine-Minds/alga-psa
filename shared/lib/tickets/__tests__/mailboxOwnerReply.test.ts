import { describe, expect, it } from 'vitest';
import { buildMailboxOwnerReplyMetadata, mailboxOwnerReplyAuthorName, mailboxOwnerReplyRecipients, readMailboxOwnerReply } from '../mailboxOwnerReply';

describe('mailboxOwnerReply metadata', () => {
  it('lists the mailbox and every To/Cc address once, normalized', () => {
    expect(buildMailboxOwnerReplyMetadata({
      from: { email: 'Support@Example.com' },
      to: [{ email: 'Client@Example.com' }, { email: '' }],
      cc: [{ email: 'client@example.com' }, { email: 'copied@example.net' }],
    })).toEqual({ alreadyDelivered: ['support@example.com', 'client@example.com', 'copied@example.net'] });
  });

  it('reads back only a real marker', () => {
    expect(readMailboxOwnerReply({ mailboxOwnerReply: { alreadyDelivered: ['a@example.com', 1] } })).toEqual({ alreadyDelivered: ['a@example.com'] });
    for (const metadata of [null, undefined, {}, { mailboxOwnerReply: true }]) expect(readMailboxOwnerReply(metadata)).toBeNull();
  });

  it('lists who the reply went to, without the mailbox that sent it', () => {
    const email = { fromAddress: 'support@example.com' };
    const mailboxOwnerReply = { alreadyDelivered: ['support@example.com', 'client@example.com', 'copied@example.net'] };
    expect(mailboxOwnerReplyRecipients({ email, mailboxOwnerReply })).toEqual(['client@example.com', 'copied@example.net']);
    for (const metadata of [null, { email }]) expect(mailboxOwnerReplyRecipients(metadata)).toEqual([]);
  });

  it('names only a mailbox-owner reply after the mailbox', () => {
    const email = { fromName: 'Support Desk', fromAddress: 'support@example.com' };
    const mailboxOwnerReply = { alreadyDelivered: [] };
    expect(mailboxOwnerReplyAuthorName({ email, mailboxOwnerReply })).toBe('Support Desk');
    expect(mailboxOwnerReplyAuthorName({ email: { fromAddress: email.fromAddress }, mailboxOwnerReply })).toBe('support@example.com');
    expect(mailboxOwnerReplyAuthorName({ email })).toBeNull();
  });
});
