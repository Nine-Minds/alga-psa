import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  renderTicketDescriptionHtml,
  renderTicketRichTextHtml,
} from '../../../lib/api/services/ticketRichRender';

describe('ticketRichRender helper', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('derives HTML for serialized BlockNote JSON using the shared formatting package', () => {
    const html = renderTicketRichTextHtml(
      JSON.stringify([
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'Bold reply',
              styles: { bold: true },
            },
          ],
        },
      ])
    );

    expect(html).toContain('<strong>Bold reply</strong>');
  });

  it("derives HTML for ProseMirror '{type:\"doc\"}' payloads using the shared formatting package", () => {
    const html = renderTicketRichTextHtml({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'Hello from ProseMirror',
            },
          ],
        },
      ],
    });

    expect(html).toBe('<p>Hello from ProseMirror</p>');
  });

  it('renders multiline plain-text comments with visible breaks and literal markup', () => {
    expect(renderTicketRichTextHtml('Hi,\n\n1. First\n2. <Second>')).toBe(
      '<p>Hi,<br><br>1. First<br>2. &lt;Second&gt;</p>',
    );
  });

  it('derives description HTML from ticket attributes for mobile detail responses without parsing plain text as JSON', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const html = renderTicketDescriptionHtml({
      description: 'Legacy plain text description',
    });

    expect(html).toBe('<p>Legacy plain text description</p>');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});
