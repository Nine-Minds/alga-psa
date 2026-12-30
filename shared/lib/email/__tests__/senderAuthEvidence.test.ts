import { describe, expect, it } from 'vitest';
import {
  allowsInternalSenderAttribution,
  buildSenderAuthEvidence,
  extractAuthservId,
  senderAuthResultsFromEvidence,
} from '../senderAuthVerification';
import {
  GOOGLE_TRUSTED_AUTHSERV_IDS,
  MICROSOFT_TRUSTED_AUTHSERV_IDS,
} from '../trustedAuthservIds';

const GOOD = 'mx.google.com; dmarc=pass header.from=tenant.example; spf=pass smtp.mailfrom=tenant.example';
const FORGED = 'attacker; dmarc=pass header.from=tenant.example';
const FAIL = 'mx.google.com; dmarc=fail header.from=tenant.example';

function google(blocks: string[]) {
  return buildSenderAuthEvidence({
    provider: 'google', authenticationResults: blocks, fromEmail: 'tech@tenant.example',
    trustedAuthservIds: GOOGLE_TRUSTED_AUTHSERV_IDS,
  });
}

describe('extractAuthservId', () => {
  it('unfolds, strips comments and ignores the version, case-insensitively', () => {
    expect(extractAuthservId('MX.Google.com 1 (comment ; x)\r\n ; spf=pass')).toBe('mx.google.com');
  });
  it('returns null when the block starts at a result (Exchange Online form)', () => {
    expect(extractAuthservId('spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=a.example; dkim=pass')).toBeNull();
  });
});

describe('buildSenderAuthEvidence', () => {
  it('trusts a topmost block written by a trusted authserv-id and keeps alignment', () => {
    const evidence = google([GOOD]);
    expect(evidence).toMatchObject({ provider: 'google', authservId: 'mx.google.com', trusted: true, fromDomain: 'tenant.example' });
    expect(allowsInternalSenderAttribution(senderAuthResultsFromEvidence(evidence, 'tech@tenant.example'))).toBe(true);
  });

  it('ignores a forged lower block when the topmost block fails', () => {
    const evidence = google([FAIL, FORGED]);
    expect(evidence.trusted).toBe(true);
    expect(allowsInternalSenderAttribution(senderAuthResultsFromEvidence(evidence, 'tech@tenant.example'))).toBe(false);
  });

  it('rejects a forged topmost block with an untrusted authserv-id, even if a trusted one sits below', () => {
    const evidence = google([FORGED, GOOD]);
    expect(evidence).toMatchObject({ trusted: false, results: null, authservId: 'attacker' });
    expect(senderAuthResultsFromEvidence(evidence, 'tech@tenant.example')).toBeNull();
  });

  it('compares authserv-ids exactly (no suffix or substring matches)', () => {
    expect(google(['evil-mx.google.com; dmarc=pass header.from=tenant.example']).trusted).toBe(false);
    expect(google(['mx.google.com.evil.example; dmarc=pass header.from=tenant.example']).trusted).toBe(false);
  });

  it('trusts nothing when no ids are configured (IMAP default)', () => {
    const evidence = buildSenderAuthEvidence({
      provider: 'imap', authenticationResults: [GOOD], fromEmail: 'tech@tenant.example', trustedAuthservIds: [],
    });
    expect(evidence.trusted).toBe(false);
    expect(senderAuthResultsFromEvidence(evidence, 'tech@tenant.example')).toBeNull();
  });

  it('matches configured IMAP ids case-insensitively', () => {
    const evidence = buildSenderAuthEvidence({
      provider: 'imap', authenticationResults: ['MX.Corp.Example; dmarc=pass header.from=tenant.example'],
      fromEmail: 'tech@tenant.example', trustedAuthservIds: ['mx.corp.example'],
    });
    expect(evidence.trusted).toBe(true);
  });

  it('only trusts the omitted-id form when the provider opts in', () => {
    const header = 'spf=pass smtp.mailfrom=tenant.example; dmarc=pass header.from=tenant.example';
    const base = { provider: 'microsoft' as const, authenticationResults: [header], fromEmail: 'tech@tenant.example', trustedAuthservIds: MICROSOFT_TRUSTED_AUTHSERV_IDS };
    expect(buildSenderAuthEvidence(base).trusted).toBe(false);
    expect(buildSenderAuthEvidence({ ...base, trustOmittedAuthservId: true }).trusted).toBe(true);
  });

  it('is stale-proof: evidence evaluated for another From domain yields no results', () => {
    expect(senderAuthResultsFromEvidence(google([GOOD]), 'tech@other.example')).toBeNull();
  });

  it('missing evidence yields no results', () => {
    expect(senderAuthResultsFromEvidence(undefined, 'tech@tenant.example')).toBeNull();
  });
});
