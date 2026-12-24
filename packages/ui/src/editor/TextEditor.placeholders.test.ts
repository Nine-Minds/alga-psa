// @vitest-environment jsdom

import { createElement } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import type { BlockNoteEditor, PartialBlock } from '@blocknote/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TextEditor, { DEFAULT_BLOCK, trimTrailingPlaceholderBlocks } from './TextEditor';
import RichTextViewer from './RichTextViewer';

vi.mock('next/dynamic', async () => {
  const { lazy } = await import('react');
  return { default: (load: () => Promise<React.ComponentType>) => lazy(async () => ({ default: await load() })) };
});

const emptyParagraph: PartialBlock = { type: 'paragraph', content: [] };
const whitespaceParagraph: PartialBlock = {
  type: 'paragraph',
  content: [{ type: 'text', text: ' \t ', styles: {} }],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('trimTrailingPlaceholderBlocks', () => {
  it('retains the default trimming of an empty trailing parent with nested text', () => {
    const parent = { ...emptyParagraph, children: [{ type: 'paragraph' as const, content: 'Nested text' }] };
    expect(trimTrailingPlaceholderBlocks([parent, whitespaceParagraph])).toEqual([]);
  });
  it.each<PartialBlock>([
    { type: 'paragraph', content: 'Nested text' },
    { type: 'paragraph', content: [{ type: 'link', href: 'https://example.com', content: 'Link' }] },
    { type: 'file', props: { url: '/attachment.txt' } },
    { type: 'table', content: { type: 'tableContent', rows: [{ cells: ['Cell'] }] } },
  ])('retains an empty trailing ancestor of $type content and trims the placeholder after it', (descendant) => {
    const parent = {
      ...emptyParagraph,
      children: [{ ...emptyParagraph, children: [descendant] }],
    };
    expect(trimTrailingPlaceholderBlocks([parent, whitespaceParagraph], { preserveNestedContent: true })).toEqual([parent]);
  });

  it('trims blank trailing trees and keeps blank blocks between meaningful content', () => {
    const blankTree = { ...emptyParagraph, children: [whitespaceParagraph] };
    const heading: PartialBlock = {
      type: 'heading',
      content: [{ type: 'text', text: 'Title', styles: {} }],
    };
    const file: PartialBlock = { type: 'file', props: { name: 'attachment.txt' } };
    expect(trimTrailingPlaceholderBlocks([heading, emptyParagraph, file, blankTree], { preserveNestedContent: true })).toEqual([
      heading, emptyParagraph, file,
    ]);
    expect(trimTrailingPlaceholderBlocks([blankTree], { preserveNestedContent: true })).toEqual([]);
  });
});

it('keeps ordinary editor initialization and saves on the default trimming path', () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const initialContent: PartialBlock[] = [{
    ...emptyParagraph,
    id: 'parent',
    children: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nested text', styles: {} }] }],
  }];
  const editorRef = { current: null as BlockNoteEditor<any, any, any> | null };
  const onContentChange = vi.fn();
  render(createElement(TextEditor, { initialContent, editorRef, onContentChange }));

  const editor = editorRef.current!;
  expect.soft(editor.getBlock('parent')).toBeUndefined();
  act(() => { editor.replaceBlocks(editor.document.map((block) => block.id), initialContent); });
  expect(editor.getBlock('parent')).toBeDefined();
  expect(onContentChange).toHaveBeenLastCalledWith(DEFAULT_BLOCK);
});

it('initializes the editor with meaningful descendants when opted in and trims a trailing blank tree', () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const editorRef = { current: null as BlockNoteEditor<any, any, any> | null };
  render(createElement(TextEditor, {
    initialContent: [
      { ...emptyParagraph, id: 'parent', children: [{ type: 'paragraph', id: 'child', content: 'Nested text' }] },
      { ...emptyParagraph, id: 'blank', children: [{ ...emptyParagraph, children: [whitespaceParagraph] }] },
    ],
    preserveNestedContent: true,
    editorRef,
  }));

  expect(editorRef.current!.getBlock('child')).toBeDefined();
  expect(editorRef.current!.getBlock('blank')).toBeUndefined();
});

it('displays meaningful descendants when opted in and trims a trailing blank tree', async () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const view = render(createElement(RichTextViewer, {
    content: [
      { ...emptyParagraph, id: 'parent', children: [{ type: 'paragraph', id: 'child', content: 'Nested text' }] },
      { ...emptyParagraph, id: 'blank', children: [{ ...emptyParagraph, children: [whitespaceParagraph] }] },
    ],
    preserveNestedContent: true,
  }));

  expect(await view.findByText('Nested text')).not.toBeNull();
  expect(view.container.querySelector('[data-id="blank"]')).toBeNull();
});
