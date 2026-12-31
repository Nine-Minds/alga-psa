import { simpleParser } from 'mailparser';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Mailbox-origin evidence from the IMAP fetch to EmailMessageDetails (V1) and the staged inbox row (V2). */
const state = vi.hoisted(() => ({ pointer: {} as Record<string, unknown>, inboxRows: [] as any[] }));

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({}) }));
vi.mock('../inboundEmailDurableStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../inboundEmailDurableStore')>()),
  upsertIngress: async (_db: unknown, input: any) => {
    state.pointer = input.provider_pointer;
    return { ...input, ingress_id: 'ingress-1', status: 'received' };
  },
  claimIngress: async () => ({
    claimed: true,
    row: {
      tenant: 'tenant-1', ingress_id: 'ingress-1', provider_id: 'p1', provider_type: 'imap',
      provider_pointer: state.pointer, lease_token: 't', lease_version: 1,
    },
  }),
  upsertInbox: async (_db: unknown, input: any) => {
    state.inboxRows.push(input);
    return { inbox_id: 'inbox-1' };
  },
  transitionIngress: async () => true,
}));
vi.mock('../inboundEmailSourceStager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../inboundEmailSourceStager')>()),
  stageInboundSourceMime: async () => ({ objectKey: 'k', sha256: 'x', sizeBytes: 1, uploaded: true }),
}));

const RAW = Buffer.from([
  'From: Tech <tech@example.com>', 'To: client@example.com', 'Subject: Re: Printer', 'Message-ID: <m1@example.com>', '', 'body', '',
].join('\r\n'));

describe('mailbox-origin evidence', () => {
  beforeEach(() => {
    state.inboxRows.length = 0;
  });

  it('is stamped on IMAP messages fetched with Gmail labels, and only on those', async () => {
    const { mapParsedMimeToEmailMessageDetails } = await import('../unifiedInboundEmailQueueJobProcessor');
    const base = { providerId: 'p1', tenant: 'tenant-1', rawMimeBuffer: RAW, parsed: await simpleParser(RAW), fallbackMessageId: 'uid-1' };

    expect(mapParsedMimeToEmailMessageDetails({ ...base, provider: 'imap', gmailLabels: new Set(['\\Sent']) }).mailboxOrigin)
      .toEqual({ sentLabel: true, inboundDeliveryTrace: false });
    expect(mapParsedMimeToEmailMessageDetails({ ...base, provider: 'imap' }).mailboxOrigin).toBeUndefined();
    expect(mapParsedMimeToEmailMessageDetails({ ...base, provider: 'microsoft', gmailLabels: ['\\Sent'] }).mailboxOrigin).toBeUndefined();
  });

  it.each([
    [{ sentLabel: true, inboundDeliveryTrace: false }],
    [undefined],
  ])('is carried from the staged pointer to the inbox envelope (%j)', async (mailboxOrigin) => {
    const { stageIngressFromReadySource } = await import('../inboundEmailIngressStagingWorker');
    const inboxId = await stageIngressFromReadySource({
      tenant: 'tenant-1', providerId: 'p1', providerType: 'imap', ingressKey: 'key-1', rawMime: RAW,
      pointer: { mailbox: 'Support', uidValidity: '1', uid: 7, mailboxOrigin },
    });

    expect(inboxId).toBe('inbox-1');
    expect(state.inboxRows[0].envelope.mailboxOrigin).toEqual(mailboxOrigin);
  });
});
