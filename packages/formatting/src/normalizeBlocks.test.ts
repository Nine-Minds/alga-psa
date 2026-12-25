import { describe, expect, it } from 'vitest';
import type { PartialBlock } from '@blocknote/core';
import { splitEmbeddedNewlineBlocks } from './normalizeBlocks';

const props = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;

describe('splitEmbeddedNewlineBlocks', () => {
  it('splits a single paragraph carrying raw newlines into one block per line', () => {
    // Shape observed in production: a whole multi-line comment stored as one
    // text node with embedded "\n" characters.
    const blocks: PartialBlock[] = [
      {
        id: '86af5f90',
        type: 'paragraph',
        props,
        content: [{ type: 'text', text: '\nFirst line\nSecond line\nThird line', styles: {} }],
      } as PartialBlock,
    ];

    const result = splitEmbeddedNewlineBlocks(blocks);

    expect(result).toHaveLength(4);
    expect(result.every((b) => b.type === 'paragraph')).toBe(true);
    const texts = result.map((b) =>
      (b.content as any[]).map((i) => i.text ?? '').join('')
    );
    expect(texts).toEqual(['', 'First line', 'Second line', 'Third line']);
    // Props survive the split; ids do not (BlockNote assigns fresh ones).
    expect((result[1] as any).props).toEqual(props);
    expect((result[1] as any).id).toBeUndefined();
  });

  it('keeps non-text inline items (links, mentions) in their line segment', () => {
    const blocks: PartialBlock[] = [
      {
        type: 'paragraph',
        props,
        content: [
          { type: 'text', text: 'See ', styles: {} },
          { type: 'link', href: 'https://example.com', content: [{ type: 'text', text: 'docs', styles: {} }] },
          { type: 'text', text: '\nnext line', styles: {} },
        ],
      } as PartialBlock,
    ];

    const result = splitEmbeddedNewlineBlocks(blocks);
    expect(result).toHaveLength(2);
    expect((result[0].content as any[]).map((i: any) => i.type)).toEqual(['text', 'link']);
    expect((result[1].content as any[])[0].text).toBe('next line');
  });

  it('retains the default child placement for ordinary multiline blocks', () => {
    const children: PartialBlock[] = [{ id: 'child', type: 'paragraph', content: 'Child' }];
    const result = splitEmbeddedNewlineBlocks([{
      type: 'paragraph', children, content: [{ type: 'text', text: 'First\nSecond\n', styles: {} }],
    }]);

    expect(result).toHaveLength(3);
    for (const line of result) expect(line.children).toBe(children);
  });

  it('keeps one original child subtree after all lines of a split parent', () => {
    const children: PartialBlock[] = [{
      id: 'child', type: 'paragraph', content: 'Child', children: [
        { id: 'grandchild', type: 'paragraph', content: 'Grandchild' },
      ],
    }];
    const following: PartialBlock = { id: 'following', type: 'paragraph', content: 'Following sibling' };
    const blocks: PartialBlock[] = [{
      type: 'paragraph',
      content: [{ type: 'text', text: 'First line\nSecond line', styles: { bold: true } }],
      children,
    }, following];

    const result = splitEmbeddedNewlineBlocks(blocks, { preserveChildSubtrees: true });
    expect(result).toHaveLength(3);
    expect(result[0].children).toEqual([]);
    expect(result[1].children).toBe(children);
    expect(result[2]).toBe(following);
    expect(result.slice(0, 2).map((block) => block.content)).toEqual([
      [{ type: 'text', text: 'First line', styles: { bold: true } }],
      [{ type: 'text', text: 'Second line', styles: { bold: true } }],
    ]);
    expect(splitEmbeddedNewlineBlocks(result, { preserveChildSubtrees: true })).toBe(result);
  });

  it('keeps children on the last meaningful line when placeholder lines follow it', () => {
    const children: PartialBlock[] = [{ id: 'child', type: 'paragraph', content: 'Child' }];
    const result = splitEmbeddedNewlineBlocks([{
      type: 'paragraph', children, content: [{ type: 'text', text: 'First\nSecond\n \n', styles: {} }],
    }], { preserveChildSubtrees: true });

    expect(result.map((block) => block.children)).toEqual([[], children, [], []]);
    expect(result[1].children).toBe(children);
  });

  it('returns the same array untouched when no block needs splitting', () => {
    const blocks: PartialBlock[] = [
      { type: 'paragraph', props, content: [{ type: 'text', text: 'clean', styles: {} }] } as PartialBlock,
      { type: 'image', props: { url: 'x' } } as PartialBlock,
    ];
    expect(splitEmbeddedNewlineBlocks(blocks)).toBe(blocks);
  });

  it('leaves code blocks alone so intentional newlines survive', () => {
    const blocks: PartialBlock[] = [
      { type: 'codeBlock', content: [{ type: 'text', text: 'a\nb', styles: {} }] } as PartialBlock,
    ];
    expect(splitEmbeddedNewlineBlocks(blocks)).toBe(blocks);
  });
});
