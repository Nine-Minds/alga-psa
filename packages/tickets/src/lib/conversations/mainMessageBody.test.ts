import { describe, expect, it } from 'vitest';
import { filterMessageBody } from './mainMessageBody';

const OPEN = '11111111-1111-4111-8111-111111111111';
const PICTURE = '22222222-2222-4222-8222-222222222222';
const CLOSED = 'abcdefab-3333-4333-8333-333333333333';
const readable = new Map([[OPEN, { fileName: 'open.pdf' }], [PICTURE, { fileName: 'picture.png' }]]);
const download = (id: string) => `/api/documents/download/${id}`;
const view = (id: string) => `/api/documents/view/${id}`;

const text = (value: string) => ({ type: 'text', text: value, styles: {} });
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });
const link = (href: string, label: string) => ({ type: 'link', href, content: [text(label)] });
const media = (type: string, url: string, name: string, extra: Record<string, unknown> = {}) =>
  ({ type, props: { url, name, ...extra } });
const filter = (body: unknown) => filterMessageBody(typeof body === 'string' ? body : JSON.stringify(body), readable);
const blocks = (body: unknown) => JSON.parse(filter(body).body!);

describe('filterMessageBody', () => {
  it('returns a body without uploads exactly as written', () => {
    for (const body of [
      JSON.stringify([paragraph(text('secret.pdf is on the share'))], null, 2),
      'See [the manual](https://example.com/manual.pdf)',
      '{not json',
    ]) {
      expect(filterMessageBody(body, readable)).toEqual({ body, shown: new Set() });
    }
  });

  it.each(['file', 'video', 'audio', 'image'])('removes an unreadable %s block with its name and caption', (type) => {
    const result = blocks([
      paragraph(text('Before')),
      media(type, download(CLOSED), 'secret.pdf', { caption: 'secret caption' }),
      paragraph(text('After')),
    ]);
    expect(result).toEqual([paragraph(text('Before')), paragraph(text('After'))]);
  });

  it('keeps the children of a removed block', () => {
    expect(blocks([{ ...media('file', download(CLOSED), 'secret.pdf'), children: [paragraph(text('Nested'))] }]))
      .toEqual([paragraph(text('Nested'))]);
  });

  it('returns no body when nothing is left', () => {
    expect(filter([media('file', download(CLOSED), 'secret.pdf')]).body).toBeNull();
  });

  it.each(['file', 'video', 'audio'])('takes a readable %s block out of the body to be listed', (type) => {
    const result = filter([paragraph(text('Text')), media(type, download(OPEN), 'open.pdf')]);
    expect(JSON.parse(result.body!)).toEqual([paragraph(text('Text'))]);
    expect(result.shown).toEqual(new Set());
  });

  it('keeps a readable image inline', () => {
    const body = [media('image', view(PICTURE), 'picture.png')];
    expect(blocks(body)).toEqual(body);
    expect(filter(body).shown).toEqual(new Set([PICTURE]));
  });

  it('removes unreadable links, in text and in table cells, and keeps the readable ones', () => {
    const table = (cell: unknown[]) => ({ type: 'table', content: { type: 'tableContent', rows: [{ cells: [cell] }] } });
    const result = filter([
      paragraph(text('See '), link(download(CLOSED), 'secret.pdf'), text(' and '), link(download(OPEN), 'open.pdf')),
      table([link(`https://psa.example.com${view(CLOSED.toUpperCase())}?v=1`, 'secret.pdf')]),
    ]);
    expect(JSON.parse(result.body!)).toEqual([
      paragraph(text('See '), text(' and '), link(download(OPEN), 'open.pdf')),
      table([]),
    ]);
    expect(result.shown).toEqual(new Set([OPEN]));
  });

  it('lists a readable file whose link is labelled otherwise', () => {
    expect(filter([paragraph(link(download(OPEN), 'the report'))]).shown).toEqual(new Set());
  });

  it('filters ProseMirror images, links and text', () => {
    const result = blocks({ type: 'doc', content: [
      { type: 'image', attrs: { src: view(CLOSED), alt: 'secret.png' } },
      { type: 'paragraph', content: [
        { type: 'text', text: 'secret.pdf', marks: [{ type: 'link', attrs: { href: download(CLOSED) } }] },
        { type: 'text', text: `Raw ${download(CLOSED)}` },
      ] },
      { type: 'image', attrs: { src: view(PICTURE) } },
    ] });
    expect(result).toEqual({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Raw ' }] },
      { type: 'image', attrs: { src: view(PICTURE) } },
    ] });
  });

  it.each([
    ['link', `[secret.pdf](${download(CLOSED)})`],
    ['link with a title', `[secret](${download(CLOSED)} "secret title")`],
    ['image', `![secret.png](${view(CLOSED)})`],
    ['linked image', `[![secret.png](${view(CLOSED)})](${download(CLOSED)})`],
    ['bracketed name', `[secret [final].pdf](<${download(CLOSED)}>)`],
    ['reference', `[secret.pdf][ref]\n\n[ref]: ${download(CLOSED)} "secret title"`],
    ['collapsed reference', `[secret.pdf][]\n\n[secret.pdf]: ${download(CLOSED)}`],
    ['autolink', `<https://psa.example.com${download(CLOSED)}>`],
    ['bare URL', `https://psa.example.com${download(CLOSED)}`],
    ['HTML link', `<a href="${download(CLOSED)}" title="secret">secret.pdf</a>`],
    ['HTML image', `<img alt="secret > more" src="${view(CLOSED)}">`],
    ['HTML figure', `<figure><img src="${view(CLOSED)}"><figcaption>secret caption</figcaption></figure>`],
    ['HTML video', `<video controls><source src="${view(CLOSED)}">secret.mp4</video>`],
  ])('removes an unreadable markdown or HTML %s and keeps the text around it', (_label, reference) => {
    const { body } = filter(`Before\n\n${reference}\n\nAfter`);
    expect(body).toMatch(/^Before\n+After$/);
  });

  it('removes a URL mentioned in brackets in a sentence', () => {
    expect(filter(`The log (see ${download(CLOSED)}) is attached`).body).toBe('The log (see ) is attached');
  });

  it('filters markdown written inside a block', () => {
    expect(blocks([paragraph(text(`Log: [secret.pdf](${download(CLOSED)}) done`))]))
      .toEqual([paragraph(text('Log:  done'))]);
  });

  it('keeps readable markdown references and says which names they already show', () => {
    const body = `![](${view(PICTURE)}) [open.pdf](${download(OPEN)})`;
    expect(filter(body)).toEqual({ body, shown: new Set([PICTURE, OPEN]) });
  });

  it.each([
    ['truncated JSON', `[{"type":"file","props":{"name":"secret.pdf","url":"${download(CLOSED)}"`],
    ['an unclosed markdown link', `[secret](name ${download(CLOSED)}`],
    ['brackets too deep to match', `[a [b [secret]]](${download(CLOSED)})`],
    ['an unknown HTML element', `<div data-name="secret.pdf" data-url="${download(CLOSED)}"></div>`],
    ['a link split across text items', JSON.stringify([paragraph(text('[secret.pdf]('), text(`${download(CLOSED)})`))])],
    ['an id elsewhere in the block', JSON.stringify([{ type: 'paragraph', props: { note: `secret ${CLOSED}` },
      content: [link(download(CLOSED), 'secret')] }])],
  ])('omits a body it cannot take apart: %s', (_label, body) => {
    expect(filterMessageBody(body, readable).body).toBeNull();
  });
});
