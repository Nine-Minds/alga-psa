/**
 * alga-2026-0003457: ticket emails printed the Markdown-flavoured description
 * rendition in their HTML body (`![](/api/documents/view/...)`, `**bold**`,
 * `[text](url)`). The HTML body now takes the sanitised HTML rendition, with the
 * description's images as CID attachments; the text/plain part keeps the text one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: { downloadFile: vi.fn() },
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
// The tenant provider's attachment allowance; unknown here, so the configured limits stand.
vi.mock('../../../lib/notifications/providerAttachmentBudget', () => ({
  resolveProviderAttachmentBudget: vi.fn(async () => undefined),
}));

import { StorageService } from '@alga-psa/storage/StorageService';
import {
  buildTicketDescriptionEmailParts,
  resolveTicketRawDescription,
  resolveTicketDescriptionSource,
} from '../../../lib/eventBus/subscribers/ticketDescriptionEmail';

const DESCRIPTION_BLOCKS = [
  {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Printer is down. ', styles: {} },
      { type: 'text', text: 'Wim Kerkhoff', styles: { bold: true } },
      { type: 'text', text: ' | Founder and CEO ', styles: {} },
      {
        type: 'link',
        href: 'http://www.topleft.team/',
        content: [{ type: 'text', text: 'www.topleft.team', styles: {} }],
      },
    ],
  },
  { type: 'image', props: { url: '/api/documents/view/file-1', caption: 'signature logo' } },
];

const MARKDOWN_MARKERS = ['![', '**', ']('];

function createMockDb(rows: any[]) {
  const builder = {
    join: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    whereIn: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    select: vi.fn().mockResolvedValue(rows),
  };
  const db = vi.fn().mockImplementation((table: string) => (table === 'ticket_comment_attachments'
    ? { ...builder, select: vi.fn().mockResolvedValue([]) }
    : builder));
  return db as any;
}

const imageDocumentRow = {
  document_id: 'doc-1',
  document_name: 'signature-logo.png',
  file_id: 'file-1',
  mime_type: 'image/png',
};

const parts = (db: any, rawDescription: unknown, inlineImages?: boolean) =>
  buildTicketDescriptionEmailParts({
    db,
    tenantId: 'tenant-1',
    ticketId: 'ticket-1',
    rawDescription: typeof rawDescription === 'string' ? rawDescription : JSON.stringify(rawDescription),
    ...(inlineImages === undefined ? {} : { inlineImages }),
  });

describe('buildTicketDescriptionEmailParts', () => {
  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('renders image, bold and link as HTML with a CID image, and keeps the text rendition', async () => {
    vi.spyOn(StorageService, 'downloadFile').mockResolvedValue({
      buffer: Buffer.from('png-bytes'),
      metadata: { original_name: 'signature-logo.png', mime_type: 'image/png', size: 9 },
    });

    const result = await parts(createMockDb([imageDocumentRow]), DESCRIPTION_BLOCKS);

    for (const marker of MARKDOWN_MARKERS) {
      expect(result.html, marker).not.toContain(marker);
    }
    expect(result.html).toContain('<strong>Wim Kerkhoff</strong>');
    expect(result.html).toContain('href="http://www.topleft.team/"');
    expect(result.html).toContain('src="cid:ticket-description-ticket-1-file-1-1@alga-psa"');
    expect(result.html).not.toContain('/api/documents/view/file-1');
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]).toMatchObject({
      cid: 'ticket-description-ticket-1-file-1-1@alga-psa',
      filename: 'signature-logo.png',
      contentType: 'image/png',
    });

    // The text/plain rendition is Markdown-flavoured on purpose and must not move.
    expect(result.text).toContain('**Wim Kerkhoff**');
    expect(result.text).toContain('[www.topleft.team](http://www.topleft.team/)');
    expect(result.text).toContain('![signature logo](/api/documents/view/file-1)');
  });

  it('still sends readable HTML when the image cannot be downloaded', async () => {
    vi.spyOn(StorageService, 'downloadFile').mockRejectedValue(new Error('storage down'));

    const result = await parts(createMockDb([imageDocumentRow]), DESCRIPTION_BLOCKS);

    expect(result.attachments).toEqual([]);
    expect(result.html).toContain('<strong>Wim Kerkhoff</strong>');
    expect(result.html).not.toContain('**');
    // No CID to point at, so the image keeps its own src rather than a dead part.
    expect(result.html).toContain('/api/documents/view/file-1');
  });

  it('an image-resolution failure never blocks the description', async () => {
    const brokenDb = vi.fn().mockImplementation(() => {
      throw new Error('documents lookup failed');
    }) as any;

    const result = await parts(brokenDb, DESCRIPTION_BLOCKS);

    expect(result.attachments).toEqual([]);
    expect(result.html).toContain('<strong>Wim Kerkhoff</strong>');
    expect(result.text).toContain('**Wim Kerkhoff**');
  });

  it('inlineImages: false sanitises the HTML without touching storage', async () => {
    const downloadSpy = vi.spyOn(StorageService, 'downloadFile');

    const result = await parts(createMockDb([imageDocumentRow]), DESCRIPTION_BLOCKS, false);

    expect(downloadSpy).not.toHaveBeenCalled();
    expect(result.attachments).toEqual([]);
    expect(result.html).toContain('<strong>Wim Kerkhoff</strong>');
    expect(result.html).toContain('src="/api/documents/view/file-1"');
  });

  it('falls back to the escaped paragraph when there is no description', async () => {
    const result = await parts(createMockDb([]), '');

    expect(result.text).toBe('No description provided.');
    expect(result.html).toBe('<p>No description provided.</p>');
    expect(result.attachments).toEqual([]);
  });

  it('still returns a description when sanitising itself fails, with no stray parts', async () => {
    // Sanitising loads jsdom/DOMPurify on first use, so it can fail on
    // infrastructure rather than content; the handlers whose templates only
    // mention the description could not fail on it before this helper existed.
    const sanitizer = await import('@alga-psa/shared/lib/email/sanitizeEmailHtml');
    const spy = vi.spyOn(sanitizer, 'sanitizeEmailHtml').mockRejectedValue(new Error('jsdom unavailable'));
    vi.spyOn(StorageService, 'downloadFile').mockResolvedValue({
      buffer: Buffer.from('png-bytes'),
      metadata: { original_name: 'signature-logo.png', mime_type: 'image/png', size: 9 },
    });
    try {
      const result = await parts(createMockDb([imageDocumentRow]), DESCRIPTION_BLOCKS);

      expect(result.text).toContain('**Wim Kerkhoff**');
      expect(result.html).toBe(`<p>${result.text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`);
      // The fallback HTML references no image, so no part rides along unreferenced.
      expect(result.attachments).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('sanitises HTML the converter passes through verbatim', async () => {
    const formatting = await import('@alga-psa/formatting/blocknoteUtils');
    const spy = vi.spyOn(formatting, 'formatBlockNoteContent').mockReturnValue({
      html: '<p>ok</p><script>alert(1)</script><img src=x onerror=alert(2)>',
      text: 'ok',
    } as any);
    try {
      const result = await parts(createMockDb([]), 'anything');
      expect(result.html).toContain('<p>ok</p>');
      expect(result.html).not.toMatch(/script|onerror/i);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('resolveTicketRawDescription', () => {
  it('prefers attributes.description, then the row column', async () => {
    expect(await resolveTicketRawDescription({
      attributes: { description: ' from attributes ' },
      description: 'from column',
    })).toBe('from attributes');
    expect(await resolveTicketRawDescription({ attributes: {}, description: 'from column' }))
      .toBe('from column');
    expect(await resolveTicketRawDescription({ attributes: {} })).toBe('');
  });

  it('falls back to the oldest comment only when asked (email-ingested tickets)', async () => {
    const first = vi.fn().mockResolvedValue({ note: 'inbound email body' });
    const query: any = { select: () => query, where: () => query, orderBy: () => query, first };
    const db: any = vi.fn().mockReturnValue(query);

    expect(await resolveTicketRawDescription({ ticket_id: 'ticket-1', attributes: {} }))
      .toBe('');
    expect(first).not.toHaveBeenCalled();

    expect(await resolveTicketRawDescription(
      { ticket_id: 'ticket-1', attributes: {} },
      { db, tenantId: 'tenant-1' }
    )).toBe('inbound email body');
  });

  it('retains the comment identity for delivery-time visibility checks without overriding a ticket description', async () => {
    const first = vi.fn().mockResolvedValue({ note: 'inbound body', comment_id: 'comment-1' });
    const query: any = { select: () => query, where: () => query, orderBy: () => query, first };
    const db: any = vi.fn().mockReturnValue(query);

    expect(await resolveTicketDescriptionSource(
      { ticket_id: 'ticket-1' }, { db, tenantId: 'tenant-1' },
    )).toEqual({ rawDescription: 'inbound body', commentId: 'comment-1' });
    first.mockClear();
    expect(await resolveTicketDescriptionSource(
      { ticket_id: 'ticket-1', description: 'ticket description' }, { db, tenantId: 'tenant-1' },
    )).toEqual({ rawDescription: 'ticket description' });
    expect(first).not.toHaveBeenCalled();
  });
});
