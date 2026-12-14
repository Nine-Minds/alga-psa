/**
 * alga-2026-0003457: a ticket email carries the description's images as CID
 * parts. The template that actually renders is the tenant's if they have one,
 * and a tenant row still printing `ticket.description` shows no image — the
 * parts would arrive as stray attachments.
 */
import { describe, expect, it } from 'vitest';
import { retainReferencedInlineAttachments } from '../../../lib/notifications/sendEventEmail';
import type { EmailAttachment } from '../../../types/email.types';

const inline = (cid: string): EmailAttachment => ({
  filename: `${cid}.png`,
  content: Buffer.from('png'),
  contentType: 'image/png',
  cid,
});
const file: EmailAttachment = {
  filename: 'invoice.pdf',
  content: Buffer.from('pdf'),
  contentType: 'application/pdf',
};

describe('retainReferencedInlineAttachments', () => {
  it('keeps the inline parts the rendered body references', () => {
    const attachments = [inline('ticket-description-t1-f1-1@alga-psa')];
    const html = '<p><img src="cid:ticket-description-t1-f1-1@alga-psa" /></p>';

    expect(retainReferencedInlineAttachments(html, attachments)).toBe(attachments);
  });

  it('drops an inline part the body never shows and keeps the file attachments', () => {
    const referenced = inline('ticket-comment-t1-f1-1@alga-psa');
    const attachments = [referenced, inline('ticket-description-t1-f2-1@alga-psa'), file];
    const html = '<p><img src="cid:ticket-comment-t1-f1-1@alga-psa" />{{{ticket.description}}}</p>';

    expect(retainReferencedInlineAttachments(html, attachments)).toEqual([referenced, file]);
  });

  it('keeps a comment attachment whose image the body never links to', () => {
    // prepareCommentAttachmentEmail gives every image document a CID by mime type
    // alone and keeps image names out of the "Attached files" list, so a body that
    // never names the file (an SVG, served from /api/documents/download) has no
    // `cid:` reference. The part is still the file the recipient must receive.
    const attachments = [inline('comment-c1-d1@alga-psa'), file];
    const html = '<p>See the diagram.</p>';

    expect(retainReferencedInlineAttachments(html, attachments)).toBe(attachments);
  });

  it('leaves an empty or absent attachment list alone', () => {
    expect(retainReferencedInlineAttachments('<p>hi</p>', [])).toEqual([]);
    expect(retainReferencedInlineAttachments('<p>hi</p>', undefined)).toBeUndefined();
  });
});
