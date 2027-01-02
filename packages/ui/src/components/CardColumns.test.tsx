// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import postcss, { type AtRule, type Rule } from 'postcss';
import { cleanup, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { CardColumns } from './CardColumns';

afterEach(cleanup);

const cards = (count: number) => Array.from({ length: count }, (_, i) => <article key={i}><button>{`Card ${i}`}</button></article>);
const css = postcss.parse(readFileSync(resolve(__dirname, '../styles/card-columns.css'), 'utf8'));

/** The declarations for `card` at a window width, in the part of the stylesheet Chromium takes. */
function chromiumStyle(card: Element, width: number): Record<string, string> {
  const style: Record<string, string> = {};
  css.walkRules((rule: Rule) => {
    for (let parent = rule.parent as AtRule | undefined; parent?.type === 'atrule'; parent = parent.parent as AtRule | undefined) {
      if (parent.name === 'supports' && !parent.params.includes('break-before')) return;
      if (parent.name === 'media') {
        const min = Number(parent.params.match(/min-width: ([\d.]+)px/)?.[1] ?? 0);
        const max = Number(parent.params.match(/max-width: ([\d.]+)px/)?.[1] ?? Infinity);
        if (width < min || width > max) return;
      }
    }
    if (card.matches(rule.selector)) rule.walkDecls((decl) => { style[decl.prop] = decl.value; });
  });
  return style;
}

describe('CardColumns', () => {
  it('keeps the cards in list order in the DOM, on the server and in the browser', () => {
    const { container } = render(<CardColumns>{cards(6)}</CardColumns>);
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(
      ['Card 0', 'Card 1', 'Card 2', 'Card 3', 'Card 4', 'Card 5'],
    );
    expect(renderToStaticMarkup(<CardColumns>{cards(6)}</CardColumns>)).toBe(container.innerHTML);
  });

  it('takes its width from its parent in Chromium, however long a card title is', () => {
    const { container } = render(<CardColumns>{cards(2)}</CardColumns>);
    expect(chromiumStyle(container.firstElementChild!, 1440).contain).toBe('inline-size');
    // Firefox and Safari have `minmax(0, 1fr)` columns and need nothing.
    const places: string[] = [];
    css.walkDecls('contain', (decl) => { places.push((decl.parent!.parent as AtRule).params ?? ''); });
    expect(places).toEqual([expect.stringContaining('break-before: column')]);
  });

  it.each([
    [390, 1, false], [767, 1, false], [768, 2, false], [1023, 2, false], [1024, 3, false], [1279, 3, false], [1280, 4, false], [1440, 4, false],
    [390, 1, true], [768, 2, true], [1024, 2, true], [1440, 2, true],
  ])(
    'at %i px puts card i in column i mod %i, right under the card above it (wide: %s)',
    (width, columns, wide) => {
      const { container } = render(<CardColumns wide={wide}>{cards(11)}</CardColumns>);
      expect(chromiumStyle(container.firstElementChild!, width)).toMatchObject({
        '--card-columns': String(columns),
        'column-count': 'var(--card-columns)',
      });
      container.querySelectorAll('article').forEach((card, i) => {
        const style = chromiumStyle(card, width);
        expect(Number(style.order ?? 0), `column of card ${i}`).toBe(i % columns);
        // The first card of every column but the first starts that column; every later card keeps its distance.
        expect(style['break-before'], `card ${i}`).toBe(i > 0 && i < columns ? 'column' : undefined);
        expect(style['margin-top'], `card ${i}`).toBe(i >= columns ? 'var(--ui-space-block)' : undefined);
      });
    },
  );
});
