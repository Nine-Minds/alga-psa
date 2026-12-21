import { describe, expect, it } from 'vitest';
import { evaluateContactAttribution } from '../authResultsChain';
import { buildSenderAuthEvidence, trustedAuthBlocksFromEvidence } from '../senderAuthVerification';
import {
  MICROSOFT_TRUSTED_AUTHSERV_IDS,
  MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID,
} from '../trustedAuthservIds';

// Contact (requester) crediting for a new inbound ticket reads the receiving MTA's block from
// ingestion evidence only. These cases use the exact header shapes the production browser
// journeys send (e2e-tests/tests/inbound-email.spec.ts, microsoft-mailbox.spec.ts), so the
// journeys' expectations are pinned here as well.
const SENDER = 'portal-user@example.invalid';
const IMAP_HEADER =
  'imap-test-server; dmarc=pass header.from=example.invalid; spf=pass smtp.mailfrom=example.invalid; dkim=pass header.d=example.invalid';

function contactTrusted(evidence: ReturnType<typeof buildSenderAuthEvidence>) {
  return evaluateContactAttribution({ blocks: trustedAuthBlocksFromEvidence(evidence, SENDER), arcSets: [] }).trusted;
}

function imap(trustedAuthservIds: string[]) {
  return buildSenderAuthEvidence({
    provider: 'imap', authenticationResults: [IMAP_HEADER], fromEmail: SENDER, trustedAuthservIds,
  });
}

function microsoft(header: string) {
  return buildSenderAuthEvidence({
    provider: 'microsoft', authenticationResults: [header], fromEmail: SENDER,
    trustedAuthservIds: MICROSOFT_TRUSTED_AUTHSERV_IDS, trustOmittedAuthservId: MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID,
  });
}

describe('contact attribution uses only provenance-verified Authentication-Results', () => {
  it('IMAP: a mailbox that trusts its receiving MTA credits the aligned sender as the contact', () => {
    expect(contactTrusted(imap(['imap-test-server']))).toBe(true);
  });

  it('IMAP: the same header on a mailbox that trusts no servers does not credit the contact', () => {
    expect(contactTrusted(imap([]))).toBe(false);
  });

  it('IMAP: trusting a different server does not credit the contact', () => {
    expect(contactTrusted(imap(['mx.other.example']))).toBe(false);
  });

  it('Microsoft: a block stamped by mx.microsoft.com credits the aligned sender', () => {
    expect(contactTrusted(microsoft(
      'mx.microsoft.com; spf=pass smtp.mailfrom=example.invalid; dkim=pass header.d=example.invalid'
    ))).toBe(true);
  });

  it('Microsoft: an untrusted authserv-id (for example an emulator id) does not credit the sender', () => {
    expect(contactTrusted(microsoft(
      'graph-emulator; spf=pass smtp.mailfrom=example.invalid; dkim=pass header.d=example.invalid'
    ))).toBe(false);
  });
});
