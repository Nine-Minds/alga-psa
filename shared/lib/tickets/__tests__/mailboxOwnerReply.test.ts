import { describe, expect, it } from 'vitest';
import { buildMailboxOwnerReplyMetadata, mailboxOwnerReplyAuthorName, mailboxOwnerReplyReachedAddresses, mailboxOwnerReplyRecipients, readMailboxOwnerReply } from '../mailboxOwnerReply';

describe('mailboxOwnerReply metadata', () => {
  it('lists the mailbox and every To/Cc address once, normalized', () => {
    expect(buildMailboxOwnerReplyMetadata({
      from: { email: 'Support@Example.com' },
      to: [{ email: 'Client@Example.com' }, { email: '' }],
      cc: [{ email: 'client@example.com' }, { email: 'copied@example.net' }],
    })).toEqual({ alreadyDelivered: ['support@example.com', 'client@example.com', 'copied@example.net'] });
  });

  it("keeps a contact's other addresses apart from the ones the email was sent to", () => {
    const from = { email: 'support@example.com' };
    const mailboxOwnerReply = buildMailboxOwnerReplyMetadata(
      { from, to: [{ email: 'second@example.org' }] },
      ['First@example.org', 'second@example.org'],
    );
    expect(mailboxOwnerReply).toEqual({
      alreadyDelivered: ['support@example.com', 'second@example.org'],
      sameContactAddresses: ['first@example.org'],
    });
    const metadata = { email: { fromAddress: from.email }, mailboxOwnerReply };
    expect(mailboxOwnerReplyRecipients(metadata)).toEqual(['second@example.org']);
    expect(mailboxOwnerReplyReachedAddresses(readMailboxOwnerReply(metadata)))
      .toEqual(['support@example.com', 'second@example.org', 'first@example.org']);
    expect(mailboxOwnerReplyReachedAddresses(null)).toEqual([]);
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
