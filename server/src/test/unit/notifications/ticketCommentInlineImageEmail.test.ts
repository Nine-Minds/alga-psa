import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: {
    downloadFile: vi.fn(),
  },
}));
// The provider's own attachment allowance; unknown (undefined) unless a test says otherwise.
vi.mock('../../../lib/notifications/providerAttachmentBudget', () => ({
  resolveProviderAttachmentBudget: vi.fn(async () => undefined),
}));
import { StorageService } from '@alga-psa/storage/StorageService';
import { getTenantContext } from '@alga-psa/db';
import { resolveProviderAttachmentBudget } from '../../../lib/notifications/providerAttachmentBudget';
import {
  extractDocumentViewFileId,
  isInlineTicketImageCid,
  rewriteTicketImagesToCid,
} from '../../../lib/eventBus/subscribers/ticketCommentInlineImageEmail';

function createMockDb(rows: any[]) {
  const builder = {
    join: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    whereIn: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    select: vi.fn().mockResolvedValue(rows),
  };

  const db = vi.fn().mockImplementation((table: string) => table === 'ticket_comment_attachments'
    ? { ...builder, select: vi.fn().mockResolvedValue([]) } : builder);
  return { db: db as any, builder };
}

describe('ticketCommentInlineImageEmail', () => {
  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('T015/T016/T017: maps ticket attachment image URLs to CID attachments and rewrites HTML src', async () => {
    const { db } = createMockDb([
      {
        document_id: 'doc-1',
        document_name: 'clipboard-image.png',
        file_id: 'file-1',
        mime_type: 'image/png',
      },
    ]);

    vi.spyOn(StorageService, 'downloadFile').mockResolvedValue({
      buffer: Buffer.from('png-bytes'),
      metadata: {
        original_name: 'clipboard-image.png',
        mime_type: 'image/png',
        size: 9,
      },
    });

    const result = await rewriteTicketImagesToCid({
      db,
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      cidScope: 'comment',
      html: '<p>Hello<img src="/api/documents/view/file-1" /></p>',
    });

    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]?.cid).toContain('ticket-comment-ticket-1-file-1');
    expect(result.html).toContain('src="cid:ticket-comment-ticket-1-file-1-1@alga-psa"');
    expect(result.outcomes).toEqual([
      expect.objectContaining({
        sourceUrl: '/api/documents/view/file-1',
        resolvedFileId: 'file-1',
        strategy: 'cid',
        reason: 'converted_to_cid',
      }),
    ]);
  });

  it('downloads the image inside the ticket tenant, which the subscriber has not entered', async () => {
    const { db } = createMockDb([
      { document_id: 'doc-1', document_name: 'clipboard-image.png', file_id: 'file-1', mime_type: 'image/png' },
    ]);
    let tenantDuringDownload: string | undefined;
    vi.spyOn(StorageService, 'downloadFile').mockImplementation(async () => {
      tenantDuringDownload = getTenantContext();
      return {
        buffer: Buffer.from('png-bytes'),
        metadata: { original_name: 'clipboard-image.png', mime_type: 'image/png', size: 9 },
      };
    });

    expect(getTenantContext()).toBeUndefined();
    await rewriteTicketImagesToCid({
      db,
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      cidScope: 'comment',
      html: '<p><img src="/api/documents/view/file-1" /></p>',
    });

    expect(tenantDuringDownload).toBe('tenant-1');
  });

  it('T018: falls back to original URL when CID generation fails', async () => {
    const { db } = createMockDb([
      {
        document_id: 'doc-1',
        document_name: 'clipboard-image.png',
        file_id: 'file-1',
        mime_type: 'image/png',
      },
    ]);

    vi.spyOn(StorageService, 'downloadFile').mockRejectedValue(new Error('download failure'));

    const html = '<p>Hello<img src="/api/documents/view/file-1" /></p>';
    const result = await rewriteTicketImagesToCid({
      db,
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      cidScope: 'comment',
      html,
    });

    expect(result.attachments).toHaveLength(0);
    expect(result.html).toContain('src="/api/documents/view/file-1"');
    expect(result.outcomes).toEqual([
      expect.objectContaining({
        sourceUrl: '/api/documents/view/file-1',
        resolvedFileId: 'file-1',
        strategy: 'url-fallback',
        reason: 'storage_download_failed',
      }),
    ]);
  });

  it('falls back to URL when inline image exceeds configured per-image limit', async () => {
    const { db } = createMockDb([
      {
        document_id: 'doc-1',
        document_name: 'big-image.png',
        file_id: 'file-1',
        mime_type: 'image/png',
        file_size: 1024,
      },
    ]);

    const downloadSpy = vi.spyOn(StorageService, 'downloadFile').mockResolvedValue({
      buffer: Buffer.from('unused'),
      metadata: {
        original_name: 'big-image.png',
        mime_type: 'image/png',
        size: 6,
      },
    });

    const html = '<p>Hello<img src="/api/documents/view/file-1" /></p>';
    const result = await rewriteTicketImagesToCid({
      db,
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      cidScope: 'comment',
      html,
      limits: {
        maxInlineImageBytes: 10,
        maxInlineImageTotalBytes: 100,
        maxInlineImageCount: 5,
      },
    });

    expect(result.attachments).toHaveLength(0);
    expect(result.html).toContain('src="/api/documents/view/file-1"');
    expect(result.outcomes).toEqual([
      expect.objectContaining({
        sourceUrl: '/api/documents/view/file-1',
        resolvedFileId: 'file-1',
        strategy: 'url-fallback',
        reason: 'attachment_over_max_bytes',
      }),
    ]);
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('falls back to URL when cumulative inline image bytes exceed configured total limit', async () => {
    const { db } = createMockDb([
      {
        document_id: 'doc-1',
        document_name: 'img-1.png',
        file_id: 'file-1',
        mime_type: 'image/png',
        file_size: 4,
      },
      {
        document_id: 'doc-2',
        document_name: 'img-2.png',
        file_id: 'file-2',
        mime_type: 'image/png',
        file_size: 4,
      },
    ]);

    vi.spyOn(StorageService, 'downloadFile').mockImplementation(async (fileId: string) => ({
      buffer: Buffer.from(fileId === 'file-1' ? 'aaaa' : 'bbbb'),
      metadata: {
        original_name: `${fileId}.png`,
        mime_type: 'image/png',
        size: 4,
      },
    }));

    const result = await rewriteTicketImagesToCid({
      db,
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      cidScope: 'comment',
      html: '<p><img src="/api/documents/view/file-1" /><img src="/api/documents/view/file-2" /></p>',
      limits: {
        maxInlineImageBytes: 10,
        maxInlineImageTotalBytes: 6,
        maxInlineImageCount: 5,
      },
    });

    expect(result.attachments).toHaveLength(1);
    expect(result.html).toContain('src="cid:ticket-comment-ticket-1-file-1-1@alga-psa"');
    expect(result.html).toContain('src="/api/documents/view/file-2"');
    expect(result.outcomes).toEqual([
      expect.objectContaining({
        sourceUrl: '/api/documents/view/file-1',
        resolvedFileId: 'file-1',
        strategy: 'cid',
        reason: 'converted_to_cid',
      }),
      expect.objectContaining({
        sourceUrl: '/api/documents/view/file-2',
        resolvedFileId: 'file-2',
        strategy: 'url-fallback',
        reason: 'attachment_total_bytes_exceeded',
      }),
    ]);
  });

  it('keeps the URL for an image the tenant provider would reject, so the email still sends', async () => {
    // Microsoft Graph refuses the whole message for an attachment over its 3 MB
    // simple-attachment limit, which would cost the notification itself.
    const { db } = createMockDb([
      { document_id: 'doc-1', document_name: 'screenshot.png', file_id: 'file-1', mime_type: 'image/png', file_size: 2_500_000 },
    ]);
    const downloadSpy = vi.spyOn(StorageService, 'downloadFile');
    vi.mocked(resolveProviderAttachmentBudget).mockResolvedValue(2_031_616);

    const result = await rewriteTicketImagesToCid({
      db,
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      cidScope: 'description',
      html: '<p><img src="/api/documents/view/file-1" /></p>',
    });

    expect(result.attachments).toHaveLength(0);
    expect(result.html).toContain('src="/api/documents/view/file-1"');
    expect(result.outcomes).toEqual([
      expect.objectContaining({ resolvedFileId: 'file-1', strategy: 'url-fallback', reason: 'attachment_over_max_bytes' }),
    ]);
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('inlines nothing for a provider that accepts no attachments', async () => {
    const { db } = createMockDb([
      { document_id: 'doc-1', document_name: 'shot.png', file_id: 'file-1', mime_type: 'image/png' },
    ]);
    const downloadSpy = vi.spyOn(StorageService, 'downloadFile');
    vi.mocked(resolveProviderAttachmentBudget).mockResolvedValue(0);

    const result = await rewriteTicketImagesToCid({
      db,
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      cidScope: 'description',
      html: '<p><img src="/api/documents/view/file-1" /></p>',
    });

    expect(result.attachments).toHaveLength(0);
    expect(result.html).toContain('src="/api/documents/view/file-1"');
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('does not read the provider settings when no image belongs to the ticket', async () => {
    const { db } = createMockDb([]);

    const result = await rewriteTicketImagesToCid({
      db,
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      cidScope: 'comment',
      html: '<p><img src="/api/documents/view/file-1" /></p>',
    });

    expect(result.outcomes).toEqual([
      expect.objectContaining({ resolvedFileId: 'file-1', strategy: 'url-fallback', reason: 'not_ticket_document' }),
    ]);
    expect(resolveProviderAttachmentBudget).not.toHaveBeenCalled();
  });

  it('names the CID after the scope, so a description image is its own part', async () => {
    const { db } = createMockDb([
      { document_id: 'doc-1', document_name: 'shot.png', file_id: 'file-1', mime_type: 'image/png' },
    ]);
    vi.spyOn(StorageService, 'downloadFile').mockResolvedValue({
      buffer: Buffer.from('png-bytes'),
      metadata: { original_name: 'shot.png', mime_type: 'image/png', size: 9 },
    });

    const result = await rewriteTicketImagesToCid({
      db,
      tenantId: 'tenant-1',
      ticketId: 'ticket-1',
      cidScope: 'description',
      html: '<p><img src="/api/documents/view/file-1" /></p>',
    });

    expect(result.attachments[0]?.cid).toBe('ticket-description-ticket-1-file-1-1@alga-psa');
    expect(result.html).toContain('src="cid:ticket-description-ticket-1-file-1-1@alga-psa"');
    // The send drops an unreferenced part only for the CIDs minted here.
    expect(isInlineTicketImageCid(result.attachments[0]?.cid)).toBe(true);
  });

  it('isInlineTicketImageCid ignores CIDs other senders mint', () => {
    expect(isInlineTicketImageCid('ticket-comment-ticket-1-file-1-1@alga-psa')).toBe(true);
    // prepareCommentAttachmentEmail's CID for a comment's image file, which is an
    // attachment in its own right even when the body never links to it.
    expect(isInlineTicketImageCid('comment-c1-doc-1@alga-psa')).toBe(false);
    expect(isInlineTicketImageCid(undefined)).toBe(false);
  });

  it('extractDocumentViewFileId parses relative and absolute document-view URLs', () => {
    expect(extractDocumentViewFileId('/api/documents/view/file-abc')).toBe('file-abc');
    expect(extractDocumentViewFileId('https://acme.example.com/api/documents/view/file-def?x=1')).toBe(
      'file-def'
    );
    expect(extractDocumentViewFileId('https://acme.example.com/not-documents/view/file-def')).toBeNull();
  });
});
