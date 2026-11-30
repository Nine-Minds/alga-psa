import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The durable artifact worker patches the bodies the commit phase stored. It therefore has to
 * hand the rewriter the body that was stored — the parsed reply — and the rendition of it that
 * proves the content is still the pipeline's own. Passing the raw body instead meant the
 * customer's inline screenshot was never recovered on this path, and would have rewritten the
 * comment back into the quoted history the parser removed (alga-2026-0003353).
 */
const applyEmbeddedImageUrlMappingsToStoredBodiesMock = vi.fn(async (..._args: any[]) => undefined);
const transitionArtifactMock = vi.fn(async (..._args: any[]) => true);
const processInboundEmailArtifactsBestEffortMock = vi.fn(async (..._args: any[]) => ({
  embeddedImageUrlMappings: [
    { source: 'cid', reference: 'shot1', fileId: 'file-1', documentId: 'doc-1', url: '/api/documents/view/file-1' },
  ],
}));

let emailBody: { text?: string; html?: string } = {};

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => ({}),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => ({
      where: () => ({
        first: async () => ({
          status: 'success',
          file_id: 'file-1',
          document_id: 'doc-1',
          error_message: null,
        }),
      }),
    }),
  }),
}));

vi.mock('../inboundEmailDurableStore', () => ({
  claimArtifact: async () => ({
    claimed: true,
    row: {
      artifact_key: 'att-1',
      artifact_type: 'attachment',
      source_attachment_id: 'att-1',
      lease_token: 'token-1',
      lease_version: 1,
      attempt_count: 0,
    },
  }),
  getArtifact: async () => null,
  reclaimArtifact: async () => ({ claimed: false, reason: 'not_needed' }),
  getInbox: async () => ({
    tenant: 'tenant-1',
    provider_id: 'provider-1',
    provider_type: 'microsoft',
    provider_message_id: 'message-1',
    source_object_key: 'object-1',
    source_sha256: 'sha-1',
    status: 'succeeded',
    ticket_id: 'ticket-1',
    comment_id: 'comment-1',
    outcome_kind: 'replied',
  }),
  transitionArtifact: (...args: any[]) => transitionArtifactMock(...args),
  getDurableLeaseTtlMs: () => 30_000,
  getDurableMaxAttempts: () => 5,
}));

vi.mock('../inboundEmailSourceStager', () => ({
  readStagedSourceMime: async () => Buffer.from('raw mime'),
  parseStagedMimeIntoEmailDetails: async () => ({
    emailData: { id: 'email-1', subject: 'Re: Deployment', body: emailBody },
  }),
}));

vi.mock('../processInboundEmailArtifacts', () => ({
  processInboundEmailArtifactsBestEffort: (...args: any[]) => processInboundEmailArtifactsBestEffortMock(...args),
}));

vi.mock('../inboundEmbeddedImageUrlRewrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../inboundEmbeddedImageUrlRewrite')>();
  return {
    ...actual,
    applyEmbeddedImageUrlMappingsToStoredBodies: (...args: any[]) => (
      applyEmbeddedImageUrlMappingsToStoredBodiesMock(...args)
    ),
  };
});

const runWorker = async () => {
  const { processInboundArtifactJob } = await import('../inboundEmailArtifactWorker');
  return processInboundArtifactJob(
    { jobId: 'job-1', tenantId: 'tenant-1', inboxId: 'inbox-1', recordId: 'att-1' } as any,
    {} as any,
  );
};

const rewriteArgs = () => applyEmbeddedImageUrlMappingsToStoredBodiesMock.mock.calls[0][0] as any;

describe('inboundEmailArtifactWorker stored-body rewrite arguments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transitionArtifactMock.mockResolvedValue(true as any);
  });

  it('recovers the inline image of a body the parser stored from text alone', async () => {
    // The safety net rejected the HTML trim, so the comment holds no `cid:` to resolve. The
    // rewriter only appends the served images when it is told there was no parsed HTML.
    emailBody = {
      text: 'The console reports the following error:\n> ACCESS DENIED (code 5)\n'
        + 'Please investigate this failure before attempting another deployment.\n'
        + '--- Please reply above this line ---\nOld notification',
      html: '<p>Console error:</p><blockquote class="gmail_quote"><p>ACCESS DENIED (code 5)</p>'
        + '<p>Please investigate this failure before attempting another deployment.</p></blockquote>'
        + '<img src="cid:shot1">',
    };

    const disposition = await runWorker();
    expect(disposition).toEqual({ disposition: 'ack' });

    const args = rewriteArgs();
    expect(args.html).toBeUndefined();
    expect(args.text).toContain('ACCESS DENIED (code 5)');
    expect(args.targets).toHaveLength(1);
    expect(args.targets[0]).toMatchObject({ kind: 'comment', id: 'comment-1' });
    expect(args.targets[0].originalContent).toBeDefined();

    // The rewriter recognizes its own content by that rendition, which is what lets it append.
    const { blocksFromEmailBody } = await import('../inboundEmbeddedImageUrlRewrite');
    expect(args.targets[0].originalContent).toBe(
      JSON.stringify(await blocksFromEmailBody({ html: args.html, text: args.text })),
    );
  });

  it('hands over the parsed reply, never the raw body with its quoted history', async () => {
    emailBody = {
      text: 'Here is the screenshot.\n\n--- Please reply above this line ---\nOld notification\nComment from Dana Tech',
      html: '<div>Here is the screenshot.<img src="cid:shot1"></div>'
        + '<div data-alga-reply-boundary="true">--- Please reply above this line ---</div>'
        + '<p>Old notification</p><p>Comment from Dana Tech</p>',
    };

    await runWorker();

    const args = rewriteArgs();
    expect(args.text).toBe('Here is the screenshot.');
    expect(args.html).toContain('cid:shot1');
    for (const leaked of ['Old notification', 'Comment from Dana Tech', 'reply above this line']) {
      expect(args.html).not.toContain(leaked);
    }
  });
});
