import { describe, expect, it } from 'vitest';
import { isNoReplyAddress } from '../noReplyAddress';

describe('no-reply sender detection', () => {
  it.each([
    'no-reply@accounts.google.com', 'NOREPLY@example.com', 'no_reply@example.com',
    'no.reply@example.com', 'do-not-reply@example.com', 'DoNotReply@example.com',
    'dont_reply@example.com', 'no-replies@example.com', 'no-response@example.com',
    'do.not.respond@example.com', 'billing-noreply@example.com', 'no-reply+order-42@example.com',
  ])('recognizes %s', address => expect(isNoReplyAddress(address)).toBe(true));

  it.each([
    'reply@example.com', 'notifications@example.com', 'support@no-reply.example.com',
    'notnoreply@example.com', 'noreplying@example.com', 'noreply@', 'no-reply',
    'No Reply <person@example.com>', 'noreply@example.com,person@example.com',
  ])('ignores %s', address => expect(isNoReplyAddress(address)).toBe(false));
});
