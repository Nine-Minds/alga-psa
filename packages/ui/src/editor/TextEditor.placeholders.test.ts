// @vitest-environment jsdom

import type { PartialBlock } from '@blocknote/core';
import { describe, expect, it } from 'vitest';
import { trimTrailingPlaceholderBlocks } from './TextEditor';

const emptyParagraph: PartialBlock = { type: 'paragraph', content: [] };
const whitespaceParagraph: PartialBlock = {
  type: 'paragraph',
  content: [{ type: 'text', text: ' \t ', styles: {} }],
};

describe('trimTrailingPlaceholderBlocks', () => {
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
    expect(trimTrailingPlaceholderBlocks([parent, whitespaceParagraph])).toEqual([parent]);
  });

  it('trims blank trailing trees and keeps blank blocks between meaningful content', () => {
    const blankTree = { ...emptyParagraph, children: [whitespaceParagraph] };
    const heading: PartialBlock = {
      type: 'heading',
      content: [{ type: 'text', text: 'Title', styles: {} }],
    };
    const file: PartialBlock = { type: 'file', props: { name: 'attachment.txt' } };
    expect(trimTrailingPlaceholderBlocks([heading, emptyParagraph, file, blankTree])).toEqual([
      heading, emptyParagraph, file,
    ]);
    expect(trimTrailingPlaceholderBlocks([blankTree])).toEqual([]);
  });
});
