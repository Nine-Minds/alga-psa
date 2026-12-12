import { simpleParser } from 'mailparser';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const verifyOriginalMimeDkim = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/email/senderAuthVerification', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/email/senderAuthVerification')>()),
  verifyOriginalMimeDkim,
}));

import { mapParsedMimeToEmailMessageDetails } from '../unifiedInboundEmailQueueJobProcessor';

const rawForged = () => Buffer.from([
  'From: List relay <relay@attacker.test>',
  'Sender: relay@attacker.test',
  'To: support@msp.example.test',
  'Subject: Hello',
  'X-BeenThere: relay@attacker.test',
  'List-Id: <relay.attacker.test>',
  'X-Original-Sender: support@bank.example',
  'Authentication-Results: attacker; dmarc=pass header.from=bank.example',
  'ARC-Authentication-Results: i=1; attacker; arc=pass dkim=pass header.d=bank.example',
  '',
  'body',
].join('\r\n'));

describe('list-rewrite sender candidate ingestion', () => {
  beforeEach(() => {
    verifyOriginalMimeDkim.mockReset();
    verifyOriginalMimeDkim.mockResolvedValue({ verified: false, alignedDomains: [], reason: 'no_valid_dkim' });
  });

  it.each(['microsoft', 'imap'] as const)('%s keeps the wire From and carries the forged list author as a typed candidate', async (provider) => {
    const raw = rawForged();
    const details = await mapParsedMimeToEmailMessageDetails({
      provider, providerId: 'p', tenant: 't', rawMimeBuffer: raw, parsed: await simpleParser(raw), fallbackMessageId: 'm',
    });
    expect(details.from).toEqual({ email: 'relay@attacker.test', name: 'List relay' });
    expect(details.listSenderCandidate).toMatchObject({
      email: 'support@bank.example', listAddress: 'relay@attacker.test', via: 'x-original-sender',
    });
    expect(verifyOriginalMimeDkim).toHaveBeenCalledWith(raw, 'relay@attacker.test');
    expect(details.senderAuthentication).toMatchObject({ contact: { authorization: 'untrusted' } });
  });
});
