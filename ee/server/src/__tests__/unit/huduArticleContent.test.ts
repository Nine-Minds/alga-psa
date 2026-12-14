/**
 * Hudu article HTML ⇄ BlockNote conversion (Phase 3).
 *
 * The real parser runs here (that is the point — a mocked parser would prove
 * nothing about fidelity), so the HTML→blocks half does genuine round trips.
 * The blocks→HTML half is the module's own serializer and is asserted
 * structurally.
 *
 * The documented conversion limits are pinned as tests, not prose: remote
 * images survive as URLs, unexportable blocks flatten to text, and script/style
 * content is stripped in both directions.
 *
 * One limit is about WHICH parser: the conversion must not reach
 * `@blocknote/server-util`, whose React subgraph has no `createContext` in
 * Next's server build — that made every KB pull fail at runtime while these
 * (plain-Node) tests stayed green. The import graph is therefore asserted
 * statically below.
 */

import { describe, expect, it } from 'vitest';
// @ts-expect-error Vite raw import (static source scan, huduI18n precedent).
import articleContentSource from '@ee/lib/integrations/hudu/articleContent.ts?raw';
import {
  blockPlainText,
  blocksToHuduHtml,
  huduArticleHasBody,
  huduHtmlToBlocks,
  parseBlockData,
  readDocumentBlocks,
  sanitizeArticleHtml,
  type HuduBlock,
} from '@ee/lib/integrations/hudu/articleContent';

describe('sanitizeArticleHtml', () => {
  it('strips script, style, iframe and inline event handlers', () => {
    const dirty = `
      <p>Keep me</p>
      <script>steal()</script>
      <style>.x{color:red}</style>
      <iframe src="https://evil.example.com"></iframe>
      <a href="javascript:alert(1)" onclick="alert(2)">link</a>
    `;
    const clean = sanitizeArticleHtml(dirty);
    expect(clean).toContain('Keep me');
    expect(clean).not.toContain('steal()');
    expect(clean).not.toContain('color:red');
    expect(clean).not.toContain('evil.example.com');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('javascript:');
  });

  it('tolerates null/undefined bodies', () => {
    expect(sanitizeArticleHtml(undefined as unknown as string)).toBe('');
  });
});

describe('the pull conversion stays out of React', () => {
  /**
   * A unit test cannot observe the failure itself: vitest runs plain Node,
   * where React has a `createContext`. What it CAN pin is the cause — any edge
   * from this module to `@blocknote/server-util` (directly, or through the
   * shared `contentConversion` that imports it) crashes the conversion inside
   * Next's server build. A dynamic import does not help; it only moves the
   * crash to the first call.
   */
  it('never imports @blocknote/server-util, or the shared module that does', () => {
    // Specifiers only, comments stripped first: the module header NAMES both
    // of them to explain why they are absent, so a whole-source scan would
    // read its own comment.
    const code = (articleContentSource as string)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const specifiers = [...code.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)].map(
      (match) => match[1]
    );

    expect(specifiers).toContain('@alga-psa/jobs/handler-utils/kbImportBlocks');
    expect(specifiers.filter((specifier) => /@blocknote\/|contentConversion/.test(specifier))).toEqual(
      []
    );
  });
});

describe('huduHtmlToBlocks (pull)', () => {
  it('parses headings, paragraphs and lists into blocks', async () => {
    const blocks = await huduHtmlToBlocks(
      '<h2>VPN Setup</h2><p>Install the client.</p><ul><li>Download</li><li>Sign in</li></ul>'
    );
    const types = blocks.map((block) => block.type);
    expect(types[0]).toBe('heading');
    expect(types).toContain('paragraph');
    expect(types.filter((type) => type === 'bulletListItem').length).toBe(2);
    expect(blockPlainText(blocks[0])).toBe('VPN Setup');
  });

  it('keeps an inline Hudu-hosted image as a REMOTE url (documented limit)', async () => {
    const url = 'https://hudu.localtest.me/rails/active_storage/blobs/abc/diagram.png';
    const blocks = await huduHtmlToBlocks(`<p>Before</p><img src="${url}" alt="Network diagram" />`);
    const image = blocks.find((block) => block.type === 'image');
    expect(image).toBeTruthy();
    expect((image?.props as { url?: string })?.url).toBe(url);
  });

  it('never carries script content into blocks', async () => {
    const blocks = await huduHtmlToBlocks('<p>Safe</p><script>alert(1)</script>');
    expect(JSON.stringify(blocks)).not.toContain('alert(1)');
  });

  it('returns one empty paragraph for a blank body so the document is editable', async () => {
    expect(await huduHtmlToBlocks('')).toEqual([
      {
        type: 'paragraph',
        props: { textAlignment: 'left', backgroundColor: 'default', textColor: 'default' },
        content: [],
      },
    ]);
    expect((await huduHtmlToBlocks(null)).length).toBe(1);
  });
});

describe('blocksToHuduHtml (push)', () => {
  const paragraph = (text: string): HuduBlock => ({
    type: 'paragraph',
    content: [{ type: 'text', text, styles: {} }],
  });

  it('renders headings at their level and paragraphs as <p>', () => {
    const html = blocksToHuduHtml([
      { type: 'heading', props: { level: 3 }, content: [{ type: 'text', text: 'Runbook', styles: {} }] },
      paragraph('Step one.'),
    ]);
    expect(html).toBe('<h3>Runbook</h3><p>Step one.</p>');
  });

  it('groups consecutive list items into one list and marks checklists', () => {
    const html = blocksToHuduHtml([
      { type: 'bulletListItem', content: [{ type: 'text', text: 'A', styles: {} }] },
      { type: 'bulletListItem', content: [{ type: 'text', text: 'B', styles: {} }] },
      { type: 'numberedListItem', content: [{ type: 'text', text: 'One', styles: {} }] },
      { type: 'checkListItem', props: { checked: true }, content: [{ type: 'text', text: 'Done', styles: {} }] },
      { type: 'checkListItem', props: { checked: false }, content: [{ type: 'text', text: 'Todo', styles: {} }] },
    ]);
    expect(html).toBe(
      '<ul><li>A</li><li>B</li></ul><ol><li>One</li></ol><ul><li>[x] Done</li><li>[ ] Todo</li></ul>'
    );
  });

  it('carries inline marks and safe links, and drops unsafe hrefs', () => {
    const html = blocksToHuduHtml([
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'bold', styles: { bold: true } },
          { type: 'text', text: 'it', styles: { italic: true } },
          { type: 'link', href: 'https://example.com', content: [{ type: 'text', text: 'ok', styles: {} }] },
          { type: 'link', href: 'javascript:alert(1)', content: [{ type: 'text', text: 'bad', styles: {} }] },
        ],
      },
    ]);
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>it</em>');
    expect(html).toContain('<a href="https://example.com">ok</a>');
    expect(html).toContain('bad');
    expect(html).not.toContain('javascript:');
  });

  it('renders a link carried as an inline STYLE (the shape the pull produces)', () => {
    const html = blocksToHuduHtml([
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'see ', styles: {} },
          { type: 'text', text: 'the kit', styles: { link: { href: 'https://example.com/kit' }, bold: true } },
          { type: 'text', text: 'nope', styles: { link: { href: 'javascript:alert(1)' } } },
        ],
      } as HuduBlock,
    ]);
    expect(html).toContain('<a href="https://example.com/kit"><strong>the kit</strong></a>');
    expect(html).toContain('nope');
    expect(html).not.toContain('javascript:');
  });

  it('escapes HTML in text so article content cannot inject markup', () => {
    const html = blocksToHuduHtml([paragraph('<img src=x onerror=alert(1)>')]);
    expect(html).toBe('<p>&lt;img src=x onerror=alert(1)&gt;</p>');
  });

  it('renders tables as tables', () => {
    const html = blocksToHuduHtml([
      {
        type: 'table',
        content: {
          rows: [
            { cells: [[{ type: 'text', text: 'Host', styles: {} }], [{ type: 'text', text: 'IP', styles: {} }]] },
            { cells: [[{ type: 'text', text: 'dc01', styles: {} }], [{ type: 'text', text: '10.0.0.1', styles: {} }]] },
          ],
        },
      } as HuduBlock,
    ]);
    expect(html).toBe(
      '<table><tbody><tr><td>Host</td><td>IP</td></tr><tr><td>dc01</td><td>10.0.0.1</td></tr></tbody></table>'
    );
  });

  it('FLATTENS an unexportable block to a paragraph of its text (documented limit)', () => {
    const html = blocksToHuduHtml([
      { type: 'audio', props: { url: 'https://example.com/a.mp3' }, content: [{ type: 'text', text: 'Recording', styles: {} }] },
    ]);
    expect(html).toBe('<p>Recording</p>');
  });

  it('keeps nested children rather than dropping them', () => {
    const html = blocksToHuduHtml([
      {
        type: 'bulletListItem',
        content: [{ type: 'text', text: 'Parent', styles: {} }],
        children: [paragraph('Child')],
      },
    ]);
    expect(html).toBe('<ul><li>Parent<p>Child</p></li></ul>');
  });

  it('never returns a blank body (Hudu rejects an empty content on create)', () => {
    expect(blocksToHuduHtml([])).toBe('<p></p>');
    expect(blocksToHuduHtml(null)).toBe('<p></p>');
  });
});

describe('round trip', () => {
  it('survives heading + paragraph + list + link text through both directions', async () => {
    const original =
      '<h2>Onboarding</h2><p>Give the new hire a <strong>laptop</strong>.</p>' +
      '<ul><li>Create the account</li><li>Assign a <a href="https://example.com/kit">kit</a></li></ul>';

    const blocks = await huduHtmlToBlocks(original);
    const html = blocksToHuduHtml(blocks);

    expect(html).toContain('<h2>Onboarding</h2>');
    expect(html).toContain('<strong>laptop</strong>');
    expect(html).toContain('<li>Create the account</li>');
    expect(html).toContain('<a href="https://example.com/kit">kit</a>');

    // And back again: a second pull produces the same readable structure.
    const reparsed = await huduHtmlToBlocks(html);
    expect(reparsed.map((block) => block.type)).toEqual(blocks.map((block) => block.type));
  });
});

describe('parseBlockData', () => {
  it('accepts an array, a JSON string, and refuses anything else', () => {
    expect(parseBlockData([{ type: 'paragraph' }])).toEqual([{ type: 'paragraph' }]);
    expect(parseBlockData('[{"type":"paragraph"}]')).toEqual([{ type: 'paragraph' }]);
    expect(parseBlockData('not json')).toEqual([]);
    expect(parseBlockData('{"type":"paragraph"}')).toEqual([]);
    expect(parseBlockData(null)).toEqual([]);
  });
});

/**
 * The column has TWO stored shapes. `CollaborativeEditor` converts a BlockNote
 * array to a ProseMirror document and PERSISTS it the first time the document
 * is opened — so every article this sync pulls becomes ProseMirror as soon as
 * an admin looks at it, with no edit of any kind. Reading only the array shape
 * made the push serialize an EMPTY body over the customer's live Hudu article
 * and report the write as a success.
 */
describe('the editor shape (ProseMirror) is readable', () => {
  const pmDoc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Runbook' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Call ' },
          { type: 'text', text: 'the on-call', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' first.' },
        ],
      },
    ],
  };

  it('does not read as an empty body — the push defect this guards', () => {
    const read = readDocumentBlocks(pmDoc);
    expect(read.ok).toBe(true);
    expect(read.ok && read.blocks.length).toBe(2);

    const html = blocksToHuduHtml(parseBlockData(pmDoc));
    // The precise failure: '<p></p>' is what used to reach Hudu.
    expect(html).not.toBe('<p></p>');
    expect(html).toBe('<h2>Runbook</h2><p>Call <strong>the on-call</strong> first.</p>');
  });

  it('reads the same document whether the column holds JSON text or jsonb', () => {
    expect(blocksToHuduHtml(parseBlockData(JSON.stringify(pmDoc)))).toBe(
      blocksToHuduHtml(parseBlockData(pmDoc))
    );
  });

  it('carries every mark, link and structure the editor can store', () => {
    const html = blocksToHuduHtml(
      parseBlockData({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'i', marks: [{ type: 'italic' }] },
              { type: 'text', text: 's', marks: [{ type: 'strike' }] },
              { type: 'text', text: 'u', marks: [{ type: 'underline' }] },
              { type: 'text', text: 'c', marks: [{ type: 'code' }] },
              {
                type: 'text',
                text: 'docs',
                marks: [{ type: 'link', attrs: { href: 'https://example.com/x' } }],
              },
            ],
          },
          {
            type: 'bulletList',
            content: [
              { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] },
              { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }] },
            ],
          },
          {
            type: 'orderedList',
            content: [
              { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }] },
            ],
          },
          { type: 'codeBlock', content: [{ type: 'text', text: 'rm -rf /tmp/x' }] },
          { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quoted' }] }] },
          { type: 'horizontalRule' },
          { type: 'image', attrs: { src: 'https://hudu.example.com/a.png', alt: 'diagram' } },
        ],
      })
    );

    expect(html).toContain('<em>i</em>');
    expect(html).toContain('<s>s</s>');
    expect(html).toContain('<u>u</u>');
    expect(html).toContain('<code>c</code>');
    expect(html).toContain('<a href="https://example.com/x">docs</a>');
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(html).toContain('<ol><li>first</li></ol>');
    expect(html).toContain('<pre><code>rm -rf /tmp/x</code></pre>');
    expect(html).toContain('<blockquote><p>quoted</p></blockquote>');
    expect(html).toContain('<hr />');
    expect(html).toContain('<img src="https://hudu.example.com/a.png" alt="diagram" />');
  });

  it('keeps a table and its cells', () => {
    const html = blocksToHuduHtml(
      parseBlockData({
        type: 'doc',
        content: [
          {
            type: 'table',
            content: [
              {
                type: 'tableRow',
                content: [
                  { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Host' }] }] },
                  { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'IP' }] }] },
                ],
              },
              {
                type: 'tableRow',
                content: [
                  { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'dc01' }] }] },
                  { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '10.0.0.1' }] }] },
                ],
              },
            ],
          },
        ],
      })
    );
    expect(html).toContain('<td>Host</td><td>IP</td>');
    expect(html).toContain('<td>dc01</td><td>10.0.0.1</td>');
  });

  it('keeps nested list text instead of flattening it away', () => {
    const html = blocksToHuduHtml(
      parseBlockData({
        type: 'doc',
        content: [
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'outer' }] },
                  {
                    type: 'bulletList',
                    content: [
                      {
                        type: 'listItem',
                        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'inner' }] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      })
    );
    expect(html).toContain('outer');
    expect(html).toContain('inner');
  });

  it('normalizes the legacy snake_case node types', () => {
    const html = blocksToHuduHtml(
      parseBlockData({
        type: 'doc',
        content: [
          {
            type: 'bullet_list',
            content: [
              { type: 'list_item', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'legacy' }] }] },
            ],
          },
          { type: 'horizontal_rule' },
        ],
      })
    );
    expect(html).toContain('<ul><li>legacy</li></ul>');
    expect(html).toContain('<hr />');
  });

  it('degrades an unknown node to its text rather than dropping it', () => {
    const html = blocksToHuduHtml(
      parseBlockData({
        type: 'doc',
        content: [{ type: 'someFutureNode', content: [{ type: 'text', text: 'still here' }] }],
      })
    );
    expect(html).toContain('still here');
  });

  it('strips script content coming from the editor shape too', () => {
    const html = blocksToHuduHtml(
      parseBlockData({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'ok', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
            ],
          },
        ],
      })
    );
    expect(html).not.toContain('javascript:');
    expect(html).toContain('ok');
  });
});

describe('readDocumentBlocks refuses what it cannot read', () => {
  it('reports an unreadable column instead of yielding no blocks', () => {
    expect(readDocumentBlocks('not json')).toEqual({ ok: false, reason: 'unreadable' });
    expect(readDocumentBlocks('{"type":"paragraph"}')).toEqual({ ok: false, reason: 'unreadable' });
    expect(readDocumentBlocks({ some: 'object' })).toEqual({ ok: false, reason: 'unreadable' });
    expect(readDocumentBlocks(42)).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('treats a genuinely empty document as readable and empty', () => {
    expect(readDocumentBlocks(null)).toEqual({ ok: true, blocks: [] });
    expect(readDocumentBlocks(undefined)).toEqual({ ok: true, blocks: [] });
    expect(readDocumentBlocks('')).toEqual({ ok: true, blocks: [] });
    expect(readDocumentBlocks('   ')).toEqual({ ok: true, blocks: [] });
    expect(readDocumentBlocks([])).toEqual({ ok: true, blocks: [] });
    expect(readDocumentBlocks({ type: 'doc', content: [] })).toEqual({ ok: true, blocks: [] });
  });
});

describe('huduArticleHasBody', () => {
  it('sees text, images and tables as a body', () => {
    expect(huduArticleHasBody('<p>Real content</p>')).toBe(true);
    expect(huduArticleHasBody('<p><img src="https://x/y.png" /></p>')).toBe(true);
    expect(huduArticleHasBody('<table><tbody><tr><td></td></tr></tbody></table>')).toBe(true);
  });

  it('sees a blank body as blank', () => {
    expect(huduArticleHasBody('<p></p>')).toBe(false);
    expect(huduArticleHasBody('<p>&nbsp;</p>')).toBe(false);
    expect(huduArticleHasBody('')).toBe(false);
    expect(huduArticleHasBody(null)).toBe(false);
    expect(huduArticleHasBody(undefined)).toBe(false);
  });

  /**
   * The push guard is `!huduArticleHasBody(serialized)`, so the two functions
   * have to agree about the shapes a document can actually hold. The editor's
   * `emptyDoc()` is the one that reaches the guard in production, and it has
   * ONE empty paragraph — a `blocks.length === 0` test never fired on it and a
   * real article was overwritten with the body below.
   */
  it('rejects the body every empty document shape serializes to', () => {
    const emptyShapes: unknown[] = [
      { type: 'doc', content: [{ type: 'paragraph' }] }, // packages/documents emptyDoc()
      { type: 'doc', content: [] },
      [],
      [{ type: 'paragraph', content: [] }],
      [{ type: 'paragraph', content: [{ type: 'text', text: '   ', styles: {} }] }],
    ];
    for (const shape of emptyShapes) {
      expect(huduArticleHasBody(blocksToHuduHtml(parseBlockData(shape)))).toBe(false);
    }
    // And must not over-reach: a text-free body a reader still sees survives.
    expect(
      huduArticleHasBody(
        blocksToHuduHtml(parseBlockData([{ type: 'image', props: { url: 'https://x/y.png' } }]))
      )
    ).toBe(true);
  });
});
