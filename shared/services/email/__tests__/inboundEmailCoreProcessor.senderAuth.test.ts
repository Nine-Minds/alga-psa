import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { senderAuthResultsFromEvidence } from '../../../lib/email/senderAuthVerification';

/**
 * processInboundInbox (durable V2 core) sender-auth wiring, tested at the prepare phase:
 * which trusted authserv-ids reach parseStagedMimeIntoEmailDetails, what a DB load failure
 * means, and that contact-only DKIM runs for IMAP only and never changes internal results.
 * The commit transaction is stopped with a sentinel; the prepare outputs are captured.
 */
const state = vi.hoisted(() => ({
  provider: 'imap' as 'imap' | 'google' | 'microsoft',
  rawMime: Buffer.from(''),
  configLoad: (() => ({ trusted_authserv_ids: null })) as () => unknown,
  tableCalls: [] as string[],
  parseCalls: [] as any[],
  parseResults: [] as any[],
  dkimCalls: [] as any[],
  envelope: undefined as Record<string, unknown> | undefined,
}));

const inboxRow = () => ({
  tenant: 'tenant-1', inbox_id: 'inbox-1', provider_id: 'p1', provider_type: state.provider,
  provider_message_id: 'msg-1', source_object_key: 'k', source_sha256: 'x', attempt_count: 1,
  lease_token: 't', lease_version: 1, status: 'processing', envelope: state.envelope,
});

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({}) }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_c: unknown, _t: string) => ({
    table: (name: string) => {
      state.tableCalls.push(name);
      return { where: () => ({ first: async () => state.configLoad() }) };
    },
  }),
  withAdminTransaction: async () => { throw new Error('stop_after_prepare'); },
}));
vi.mock('../inboundEmailDurableStore', () => ({
  claimInbox: async () => ({ claimed: true, row: inboxRow() }),
  getDurableMaxAttempts: () => 5,
  getInbox: vi.fn(), getEffectsForInbox: vi.fn(), getInboxLeaseExpiry: vi.fn(), insertArtifacts: vi.fn(),
  insertEffect: vi.fn(), lockInboxForUpdate: vi.fn(), reclaimInbox: vi.fn(), releaseInboxClaim: vi.fn(),
  transitionInbox: vi.fn(async () => true),
}));
vi.mock('../inboundEmailSourceStager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../inboundEmailSourceStager')>();
  return {
    ...actual,
    readStagedSourceMime: async () => state.rawMime,
    parseStagedMimeIntoEmailDetails: async (p: any) => {
      state.parseCalls.push(p);
      const r = await actual.parseStagedMimeIntoEmailDetails(p);
      state.parseResults.push(r);
      return r;
    },
  };
});
vi.mock('../../../lib/email/contactDkimEvidence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/email/contactDkimEvidence')>();
  return {
    ...actual,
    withContactDkimEvidence: async (...a: any[]) => {
      state.dkimCalls.push(a);
      return (actual.withContactDkimEvidence as any)(...a);
    },
  };
});
vi.mock('../inboundAuthTrust', () => ({
  resolveInboundAuthTrust: async () => ({ policy: { mode: 'off', trustedAuthservIds: [] }, arcSeal: { cv: 'none', sealingAuthservId: null } }),
}));
vi.mock('../processInboundEmailInApp', () => ({ processInboundEmailInApp: vi.fn() }));
vi.mock('../../../workflow/adapters/inboundEmailOutboxEventPublisher', () => ({ InboundEmailOutboxEventPublisher: class {} }));

const PASS = 'mx.corp.example; dmarc=pass header.from=tenant.example';
function mime(authResults: string[]) {
  return Buffer.from([
    ...authResults.map((v) => `Authentication-Results: ${v}`),
    'From: Tech <tech@tenant.example>', 'To: support@example.com', 'Subject: hi', 'Message-ID: <m1@tenant.example>', '', 'body', '',
  ].join('\r\n'));
}

async function runInbox() {
  const { processInboundInbox } = await import('../inboundEmailCoreProcessor');
  return processInboundInbox({ tenantId: 'tenant-1', inboxId: 'inbox-1', owner: 'o', leaseTtlMs: 1000 });
}

describe('processInboundInbox sender-auth wiring', () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    state.provider = 'imap';
    state.rawMime = mime([PASS]);
    state.configLoad = () => ({ trusted_authserv_ids: null });
    state.envelope = undefined;
    state.tableCalls.length = 0; state.parseCalls.length = 0; state.parseResults.length = 0; state.dkimCalls.length = 0;
  });

  it('imap: passes the DB-loaded, normalized trusted_authserv_ids into the parser and trusts a matching topmost block', async () => {
    state.configLoad = () => ({ trusted_authserv_ids: JSON.stringify([' MX.Corp.Example ', 'mx.corp.example', 'bad id;']) });
    await runInbox();
    expect(state.tableCalls).toContain('imap_email_provider_config');
    expect(state.parseCalls[0].imapTrustedAuthservIds).toEqual(['mx.corp.example']);
    const evidence = state.parseResults[0].emailData.senderAuth;
    expect(evidence).toMatchObject({ trusted: true, authservId: 'mx.corp.example' });
  });

  it('imap: no configured ids means nothing is trusted', async () => {
    await runInbox();
    expect(state.parseCalls[0].imapTrustedAuthservIds).toEqual([]);
    const { emailData } = state.parseResults[0];
    expect(emailData.senderAuth).toMatchObject({ trusted: false, results: null });
    expect(senderAuthResultsFromEvidence(emailData.senderAuth, 'tech@tenant.example')).toBeNull();
  });

  it('imap: carries the mailbox-origin evidence recorded at staging, and none when it is missing', async () => {
    await runInbox();
    expect(state.parseResults[0].emailData.mailboxOrigin).toBeUndefined();

    state.envelope = { mailboxOrigin: { sentLabel: true, inboundDeliveryTrace: false } };
    await runInbox();
    expect(state.parseResults[1].emailData.mailboxOrigin).toEqual({ sentLabel: true, inboundDeliveryTrace: false });
  });

  it('imap: a DB load error yields [] so nothing is trusted', async () => {
    state.configLoad = () => { throw new Error('db down'); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runInbox();
    expect(state.parseCalls[0].imapTrustedAuthservIds).toEqual([]);
    expect(state.parseResults[0].emailData.senderAuth).toMatchObject({ trusted: false, results: null });
    warn.mockRestore();
  });

  it('imap: contact-only DKIM runs and never changes the internal-attribution results', async () => {
    state.configLoad = () => ({ trusted_authserv_ids: ['mx.corp.example'] });
    await runInbox();
    const before = state.parseResults[0].emailData.senderAuth;
    expect(state.dkimCalls).toHaveLength(1);
    // The messages that reach the commit phase are the parse results after DKIM; re-run the
    // same step to compare its output against the pre-DKIM evidence.
    const { withContactDkimEvidence } = await vi.importActual<typeof import('../../../lib/email/contactDkimEvidence')>('../../../lib/email/contactDkimEvidence');
    const after = (await withContactDkimEvidence(state.parseResults[0].emailData, state.rawMime)).senderAuth!;
    expect(senderAuthResultsFromEvidence(after, 'tech@tenant.example')).toEqual(senderAuthResultsFromEvidence(before, 'tech@tenant.example'));
    expect(after.results).toEqual(before.results);
    expect(after.trusted).toBe(before.trusted);
  });

  it('imap, untrusted: DKIM adds contact evidence only, internal results stay null', async () => {
    const { withContactDkimEvidence } = await vi.importActual<typeof import('../../../lib/email/contactDkimEvidence')>('../../../lib/email/contactDkimEvidence');
    await runInbox();
    const out = await withContactDkimEvidence(state.parseResults[0].emailData, state.rawMime);
    expect(out.senderAuth!.contactDkim).toBeDefined();
    expect(senderAuthResultsFromEvidence(out.senderAuth, 'tech@tenant.example')).toBeNull();
  });

  it.each(['google', 'microsoft'] as const)('%s: no trusted-id lookup and no contact DKIM', async (provider) => {
    vi.stubEnv('INBOUND_MICROSOFT_TRUSTED_RECEIVER_PROVIDER_IDS', 'p1');
    state.provider = provider;
    state.rawMime = mime([provider === 'google' ? 'mx.google.com; dmarc=pass header.from=tenant.example' : 'mx.microsoft.com; dmarc=pass header.from=tenant.example']);
    await runInbox();
    expect(state.tableCalls).not.toContain('imap_email_provider_config');
    expect(state.parseCalls[0].imapTrustedAuthservIds).toEqual([]);
    expect(state.dkimCalls).toHaveLength(0);
    expect(state.parseResults[0].emailData.senderAuth).toMatchObject({ trusted: true });
    expect(state.parseResults[0].emailData.senderAuth.contactDkim).toBeUndefined();
  });
});
