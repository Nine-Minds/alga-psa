import { describe, expect, it, vi } from 'vitest';

/** Durable (V2) path: files of an email stored as an internal note stay staff-only. */
const state = vi.hoisted(() => ({ isInternal: false }));
const processArtifactsMock = vi.hoisted(() => vi.fn(async () => ({ embeddedImageUrlMappings: [] })));

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({}) }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (table: string) => ({
      where: () => ({ first: async () => (table === 'comments' ? { is_internal: state.isInternal } : { status: 'success', file_id: 'f', document_id: 'd' }) }),
    }),
  }),
}));
vi.mock('../inboundEmailDurableStore', () => ({
  claimArtifact: async () => ({ claimed: true, row: { artifact_key: 'a', source_attachment_id: 'a', lease_token: 't', lease_version: 1 } }),
  getInbox: async () => ({
    tenant: 'tenant-1', provider_id: 'p1', provider_type: 'imap', source_object_key: 'k', source_sha256: 'x',
    status: 'succeeded', outcome_kind: 'replied', ticket_id: 'ticket-1', comment_id: 'comment-1',
  }),
  getDurableLeaseTtlMs: () => 1000,
  transitionArtifact: async () => true,
}));
vi.mock('../inboundEmailSourceStager', () => ({
  readStagedSourceMime: async () => Buffer.from(''),
  parseStagedMimeIntoEmailDetails: async () => ({ emailData: { id: 'm1' } }),
}));
vi.mock('../processInboundEmailArtifacts', () => ({ processInboundEmailArtifactsBestEffort: processArtifactsMock }));

describe('processInboundArtifactJob', () => {
  it.each([true, false])('passes the visibility of the stored comment on (internal: %s)', async (isInternal) => {
    state.isInternal = isInternal;
    const { processInboundArtifactJob } = await import('../inboundEmailArtifactWorker');

    expect(await processInboundArtifactJob({ jobId: 'j', tenantId: 'tenant-1', inboxId: 'inbox-1', recordId: 'a' } as any, {} as any))
      .toEqual({ disposition: 'ack' });

    expect(processArtifactsMock).toHaveBeenLastCalledWith(expect.objectContaining({ staffOnly: isInternal }));
  });
});
