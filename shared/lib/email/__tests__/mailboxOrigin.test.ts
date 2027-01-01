import { buildSenderAuthEvidence } from '../senderAuthVerification';
import { simpleParser } from 'mailparser';
import { describe, expect, it } from 'vitest';
import { buildImapMailboxOriginEvidence, isMailboxOriginProven, readMailboxOriginEvidence } from '../mailboxOrigin';

async function parse(extraHeaders: string[] = []) {
  return simpleParser(Buffer.from([
    ...extraHeaders,
    'From: Tech <tech@example.com>', 'To: client@example.com', 'Subject: Re: Printer',
    'Message-ID: <m1@example.com>', '', 'body', '',
  ].join('\r\n')));
}

const provenByImap = (mailboxOrigin: ReturnType<typeof buildImapMailboxOriginEvidence>) =>
  isMailboxOriginProven({ provider: 'imap', from: { email: 'tech@example.com' }, mailboxOrigin });

describe('buildImapMailboxOriginEvidence', () => {
  it('proves a Gmail sent copy, including one submitted over SMTP', async () => {
    const parsed = await parse(['Received: from laptop by smtp.example.com with ESMTPSA id 1']);
    const evidence = buildImapMailboxOriginEvidence({ parsed, gmailLabels: new Set(['\\Sent', '\\Important', 'Support']) });
    expect(evidence).toEqual({ sentLabel: true, inboundDeliveryTrace: false });
    expect(provenByImap(evidence)).toBe(true);
  });

  it.each([
    'Delivered-To: tech@example.com',
    'X-Received: by 2002:a05:1 with SMTP id 1',
    'Authentication-Results: mx.example.com; spf=fail',
    'ARC-Authentication-Results: i=1; mx.example.com; spf=fail',
    'Received-SPF: fail',
  ])('does not prove a delivered message filed under Sent (%s)', async (header) => {
    const evidence = buildImapMailboxOriginEvidence({ parsed: await parse([header]), gmailLabels: ['\\Sent'] });
    expect(evidence).toEqual({ sentLabel: true, inboundDeliveryTrace: true });
    expect(provenByImap(evidence)).toBe(false);
  });

  it('requires the system label, not a user label of the same name', async () => {
    const evidence = buildImapMailboxOriginEvidence({ parsed: await parse(), gmailLabels: ['Sent', 'Support'] });
    expect(provenByImap(evidence)).toBe(false);
  });

  it('gives no evidence without labels and fails closed without raw header lines', async () => {
    expect(buildImapMailboxOriginEvidence({ parsed: await parse(), gmailLabels: undefined })).toBeUndefined();
    expect(provenByImap(undefined)).toBe(false);
    expect(buildImapMailboxOriginEvidence({ parsed: {}, gmailLabels: ['\\Sent'] })?.inboundDeliveryTrace).toBe(true);
  });
});

describe('isMailboxOriginProven', () => {
  const from = { email: 'tech@example.com' };
  const senderAuth = buildSenderAuthEvidence({
    provider: 'microsoft', fromEmail: from.email, trustedAuthservIds: ['mx.microsoft.com'],
    authenticationResults: ['mx.microsoft.com; auth=pass smtp.auth=tech@example.com policy.auth-mechanism=mailbox'],
  });

  it('requires receiver-attested mailbox identity for Exchange mail', () => {
    expect(isMailboxOriginProven({ provider: 'microsoft', from })).toBe(false);
    expect(isMailboxOriginProven({ provider: 'microsoft', from, senderAuth })).toBe(true);
    expect(isMailboxOriginProven({ provider: 'microsoft', from: { email: 'other@example.com' }, senderAuth })).toBe(false);
    expect(isMailboxOriginProven({ provider: 'google', from, senderAuth })).toBe(false);
  });

  it('refuses a From recovered from a mailing-list rewrite', () => {
    expect(isMailboxOriginProven({
      provider: 'microsoft', from, senderAuth, verifiedListRewrite: { senderEmail: from.email },
    })).toBe(false);
  });
});

describe('readMailboxOriginEvidence', () => {
  it('accepts only the two booleans', () => {
    expect(readMailboxOriginEvidence({ sentLabel: true, inboundDeliveryTrace: false, extra: 1 })).toEqual({ sentLabel: true, inboundDeliveryTrace: false });
    for (const value of [undefined, null, 'x', {}, { sentLabel: 'true', inboundDeliveryTrace: false }]) {
      expect(readMailboxOriginEvidence(value)).toBeUndefined();
    }
  });
});
