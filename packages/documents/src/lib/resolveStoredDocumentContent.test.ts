/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import { resolveStoredDocumentContent } from './resolveStoredDocumentContent';

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const doc = (...content: unknown[]) => ({ type: 'doc', content });

describe('resolveStoredDocumentContent', () => {
  it('passes a supported document through unchanged', () => {
    const stored = doc(paragraph('Hello'), { type: 'horizontalRule' });
    expect(resolveStoredDocumentContent(JSON.stringify(stored))).toEqual({
      status: 'ok', doc: stored, converted: false, text: '',
    });
  });

  it.each([null, undefined, '', [], '[]'])('reports %j as empty', (stored) => {
    expect(resolveStoredDocumentContent(stored)).toMatchObject({ status: 'empty', doc: null });
  });

  it('reports a document without anything visible as empty, but keeps an image or a table', () => {
    expect(resolveStoredDocumentContent(doc({ type: 'paragraph' })).status).toBe('empty');
    expect(resolveStoredDocumentContent(doc({ type: 'image', attrs: { src: '/a.png' } })).status).toBe('ok');
    const cell = { type: 'tableCell', content: [{ type: 'paragraph' }] };
    expect(resolveStoredDocumentContent(doc({ type: 'table', content: [{ type: 'tableRow', content: [cell] }] })).status).toBe('ok');
  });

  it('marks BlockNote and raw markdown as converted, and legacy node names as not', () => {
    const blocknote = resolveStoredDocumentContent([
      { type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Setup', styles: {} }] },
    ]);
    expect(blocknote).toMatchObject({ status: 'ok', converted: true });
    expect(blocknote.doc?.content?.[0]?.type).toBe('heading');

    const markdown = resolveStoredDocumentContent(doc(paragraph('# Title'), paragraph('Some **bold** text')));
    expect(markdown).toMatchObject({ status: 'ok', converted: true });
    expect(markdown.doc?.content?.[0]?.type).toBe('heading');

    const legacy = resolveStoredDocumentContent(
      doc({ type: 'bullet_list', content: [{ type: 'list_item', content: [paragraph('One')] }] }),
    );
    expect(legacy).toMatchObject({ status: 'ok', converted: false });
    expect(legacy.doc?.content?.[0]?.type).toBe('bulletList');
  });

  it('drops empty text nodes without calling it a loss', () => {
    // ProseMirror throws on an empty text node, and BlockNote stores them freely.
    const result = resolveStoredDocumentContent([
      { type: 'paragraph', content: [{ type: 'text', text: '', styles: {} }, { type: 'text', text: 'Kept', styles: {} }] },
    ]);
    expect(result.status).toBe('ok');
    expect(result.doc).toEqual(doc(paragraph('Kept')));
  });

  it('keeps the content of unknown nodes and drops unknown marks', () => {
    const result = resolveStoredDocumentContent(doc(
      paragraph('Before'),
      { type: 'callout', content: [paragraph('Inside'), { type: 'horizontalRule' }] },
      { type: 'chip', attrs: {}, text: 'Standalone' },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Glowing', marks: [{ type: 'glow' }, { type: 'bold' }] },
          { type: 'inlineChip', text: ' chip' },
        ],
      },
    ));
    expect(result.status).toBe('degraded');
    expect(result.doc?.content).toEqual([
      paragraph('Before'),
      paragraph('Inside'),
      { type: 'horizontalRule' },
      paragraph('Standalone'),
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Glowing', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' chip' },
        ],
      },
    ]);
  });

  it('shows text stored without a document around it', () => {
    expect(resolveStoredDocumentContent('First line\nSecond line')).toMatchObject({
      status: 'ok',
      doc: doc(paragraph('First line'), paragraph('Second line')),
    });
  });

  it('is unreadable, with the text it can find, for data that is no document', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(resolveStoredDocumentContent({ version: 9, content: [{ kind: 'p', text: 'Rescued' }] })).toEqual({
      status: 'unreadable', doc: null, converted: false, text: 'Rescued',
    });
    expect(resolveStoredDocumentContent(doc(null)).status).toBe('unreadable');
    expect(resolveStoredDocumentContent('42')).toMatchObject({ status: 'unreadable', text: '' });
  });
});
