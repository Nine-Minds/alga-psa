/**
 * @vitest-environment jsdom
 */
import { Editor, getSchema } from '@tiptap/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDocumentContentExtensions } from './documentContentExtensions';

const surfaces = {
  collaborative: { linkOpenOnClick: false, undoRedo: false, tableResizable: true },
  fallback: { linkOpenOnClick: false, tableResizable: true },
  viewer: { linkOpenOnClick: true },
};

const everything = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Everything' }] },
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
        { type: 'text', text: 'under', marks: [{ type: 'underline' }] },
        { type: 'mention', attrs: { userId: 'user-1', displayName: 'Alice' } },
        { type: 'hardBreak' },
      ],
    },
    { type: 'image', attrs: { src: '/api/documents/view/file-1', width: 320 } },
    {
      type: 'table',
      content: [{
        type: 'tableRow',
        content: [
          { type: 'tableHeader', content: [{ type: 'paragraph' }] },
          { type: 'tableCell', content: [{ type: 'paragraph' }] },
        ],
      }],
    },
    { type: 'aiResponseBlock', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Answer' }] }] },
  ],
};

describe('createDocumentContentExtensions', () => {
  let editor: Editor | undefined;
  afterEach(() => editor?.destroy());

  it('gives every surface the same nodes and marks', () => {
    const [collaborative, fallback, viewer] = Object.values(surfaces).map((options) => {
      const schema = getSchema(createDocumentContentExtensions(options));
      return { nodes: Object.keys(schema.nodes).sort(), marks: Object.keys(schema.marks).sort() };
    });
    expect(fallback).toEqual(collaborative);
    expect(viewer).toEqual(collaborative);
  });

  it.each(Object.entries(surfaces))('%s accepts everything an editor can write', (_name, options) => {
    const schema = getSchema(createDocumentContentExtensions(options));
    expect(() => schema.nodeFromJSON(everything).check()).not.toThrow();
  });

  it('keeps links safe and does not register link or underline twice', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    editor = new Editor({
      extensions: createDocumentContentExtensions(surfaces.collaborative),
      content: everything,
    });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();

    const anchor = editor.view.dom.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe('https://example.com');
    expect(anchor?.getAttribute('target')).toBe('_blank');
    expect(anchor?.getAttribute('rel')).toBe('noopener noreferrer');

    const linkOptions = editor.extensionManager.extensions.find(({ name }) => name === 'link')?.options;
    expect(linkOptions).toMatchObject({ openOnClick: false, autolink: true, linkOnPaste: true });
  });
});
