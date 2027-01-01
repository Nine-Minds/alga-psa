/** @vitest-environment node */
import { simpleParser } from 'mailparser';
import { afterEach, expect, it, vi } from 'vitest';
import { MicrosoftGraphAdapter } from '@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter';
import { buildInboundHeaderBag, resolveInboundHeaders } from '@alga-psa/shared/lib/email/inboundHeaderBag';
import {
  allowsContactSenderAttribution, buildSenderAuthEvidenceFromParsedMime, isMicrosoftIntraOrgSender,
} from '@alga-psa/shared/lib/email/senderAuthVerification';

afterEach(() => vi.unstubAllEnvs());

const from = 'sender@example.test';
const trusted = 'mx.receiver.test';
const good = `${trusted}; dkim=pass header.d=example.test`;

async function graphMessage(assertions: string[]) {
  const adapter = new MicrosoftGraphAdapter({ id: 'provider', tenant: 'fixture', provider_type: 'microsoft', mailbox: 'help@example.test',
    provider_config: {} } as any);
  Object.defineProperty(adapter, 'httpClient', { value: { get: async () => ({
    data: { id: 'fixture-message', from: { emailAddress: { address: from } }, internetMessageHeaders: [
      { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' },
      ...assertions.map(value => ({ name: 'Authentication-Results', value })),
    ] },
  }) } });
  return adapter.getMessageDetails('fixture-message');
}

it.each([
  [['untrusted.test; dkim=pass header.d=example.test', 'mx.microsoft.com; auth=pass smtp.auth=sender@example.test policy.auth-mechanism=mailbox'], false],
  [['mx.microsoft.com; auth=pass smtp.auth=sender@example.test policy.auth-mechanism=connector'], false],
  [['mx.microsoft.com; auth=pass smtp.auth=other@example.test policy.auth-mechanism=mailbox'], false],
  [['mx.microsoft.com; auth=pass smtp.auth=sender@example.test policy.auth-mechanism=mailbox; dmarc=fail'], false],
  [['mx.microsoft.com; auth=pass smtp.auth=sender@example.test policy.auth-mechanism=mailbox; auth=pass smtp.auth=other@example.test policy.auth-mechanism=mailbox'], false],
  [['mx.microsoft.com; auth=pass smtp.auth=sender@example.test policy.auth-mechanism=mailbox'], true],
  [['mx.microsoft.com; auth=pass smtp.auth=sender@example.test policy.auth-mechanism=smtp-auth'], true],
  [[], false],
] as const)('T015/T017 uses only receiver assertions and binds internal attribution to From', async (headers, allowed) => {
  vi.stubEnv('INBOUND_MICROSOFT_TRUSTED_RECEIVER_PROVIDER_IDS', 'provider');
  const result = await graphMessage([...headers]);
  expect(result.senderAuth?.assertions?.map(item => item.value)).toEqual(headers);
  expect(isMicrosoftIntraOrgSender(result.senderAuth, result.from.email)).toBe(allowed);
  expect(result.headers).not.toHaveProperty('authentication-results');
});

it('T015 refuses a named assertion when the Graph inbox has no verified receiver contract', async () => {
  vi.stubEnv('INBOUND_MICROSOFT_TRUSTED_RECEIVER_PROVIDER_IDS', undefined);
  const result = await graphMessage([
    'mx.microsoft.com; auth=pass smtp.auth=sender@example.test policy.auth-mechanism=mailbox; dkim=pass header.d=example.test',
  ]);
  expect(result.senderAuth).toMatchObject({ source: 'none', trusted: false });
  expect(isMicrosoftIntraOrgSender(result.senderAuth, result.from.email)).toBe(false);
});

it.each([
  [[good], [trusted], true],
  [[good], [], false],
  [[good], ['wrong.test'], false],
  [['untrusted.test; dkim=fail', good], [trusted], false],
] as const)('T036 accepts only the configured IMAP receiver in the first assertion', async (assertions, ids, allowed) => {
  const parsed = await simpleParser([
    `From: ${from}`, ...assertions.map(value => `Authentication-Results: ${value}`), '', 'message',
  ].join('\r\n'));
  const evidence = buildSenderAuthEvidenceFromParsedMime({
    provider: 'imap', parsed, fromEmail: from, imapTrustedAuthservIds: ids,
  });
  expect(evidence.source).toBe(allowed ? 'imap-trusted-authserv' : 'none');
  expect(allowsContactSenderAttribution(evidence.results)).toBe(allowed);
});

it('T016/T034 removes authentication and reserved headers from list data and requires typed receiver evidence', async () => {
  for (const verdict of ['fail', 'pass']) {
    const list = 'list@lists.example.test';
    const parsed = await simpleParser([
      `From: ${list}`, `X-BeenThere: ${list}`, `X-Original-Sender: ${from}`, 'List-Id: <fixtures.lists.example.test>',
      'X-Resolved-Original-Sender: fake@example.test', 'X-List-Address: fake@example.test',
      `Authentication-Results: ${trusted}; dkim=${verdict} header.d=example.test`,
      'ARC-Authentication-Results: i=1; mx.example.test; dkim=pass header.d=example.test',
      'ARC-Seal: i=1; d=example.test; cv=none', 'ARC-Message-Signature: i=1; d=example.test',
      '', 'fixture',
    ].join('\r\n'));
    const bag = buildInboundHeaderBag(parsed);
    for (const name of ['authentication-results', 'arc-authentication-results', 'arc-seal', 'arc-message-signature',
      'x-resolved-original-sender', 'x-list-address']) {
      expect(bag).not.toHaveProperty(name);
    }
    const evidence = buildSenderAuthEvidenceFromParsedMime({
      provider: 'imap', parsed, fromEmail: list, imapTrustedAuthservIds: [trusted],
    });
    expect(resolveInboundHeaders(parsed).from.email).toBe(list);
    expect(resolveInboundHeaders(parsed, evidence).from.email).toBe(verdict === 'pass' ? from : list);
  }
});
