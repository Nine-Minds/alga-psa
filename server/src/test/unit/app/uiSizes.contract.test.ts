import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UI_HEIGHTS, UI_PADDINGS, UI_SPACES, UI_SPACING, UI_WIDTHS } from '@alga-psa/ui/lib/uiSizes';
import tailwindConfig from '../../../../tailwind.config';

const read = (path: string) => readFileSync(resolve(__dirname, '../../../', path), 'utf8');
const css = read('app/globals.css');

/** The `--ui-*` declarations in a piece of CSS, in px. */
const sizes = (part: string): Record<string, number> =>
  Object.fromEntries(
    [...part.matchAll(/(--ui-[\w-]+):\s*([\d.]+)(rem|px);/g)].map(([, name, value, unit]) => [
      name,
      Number(value) * (unit === 'rem' ? 16 : 1),
    ]),
  );

const touchBlock = css.match(/@media \(pointer: coarse\) \{\s*:root \{[^}]*\}\s*\}/)?.[0] ?? '';
const base = sizes(css.replace(touchBlock, ''));
const touch = sizes(touchBlock);

it('compiles the classes of the overlay frame, which stand in a .ts file', () => {
  // Without it Tailwind drops the classes used nowhere else, and the close button of every dialog
  // and drawer lands in the wrong corner.
  expect(tailwindConfig.content).toContain('../packages/ui/src/components/overlayFrame.ts');
});

describe('size variables', () => {
  it('defines every shared name once', () => {
    const names = [
      ...Object.values({ ...UI_HEIGHTS, ...UI_WIDTHS }).map((value) => value.slice(4, -1)),
      ...UI_SPACES.map((name) => `--ui-space-${name}`),
    ];
    expect(Object.keys(base).sort()).toEqual([...names].sort());
    for (const name of names) {
      expect(css.replace(touchBlock, '').split(`${name}:`), name).toHaveLength(2);
    }
  });

  it('gives buttons and fields 34px, and one top bar height', () => {
    expect(base).toMatchObject({
      '--ui-control-height-xs': 24,
      '--ui-control-height-sm': 34,
      '--ui-control-height': 34,
      '--ui-control-height-lg': 40,
      '--ui-topbar-height': 55,
      '--ui-nav-item-height': 36,
    });
  });

  it('gives a finger larger controls', () => {
    expect(touch).toEqual({
      '--ui-control-height-xs': 32,
      '--ui-control-height-sm': 40,
      '--ui-control-height': 40,
      '--ui-control-height-lg': 44,
      '--ui-nav-item-height': 40,
    });
  });

  it('exposes every name to Tailwind', () => {
    const extend = tailwindConfig.theme!.extend as Record<string, Record<string, string>>;
    expect(extend.spacing).toMatchObject(UI_SPACING);
    expect(extend.padding).toMatchObject(UI_PADDINGS);
    for (const key of ['height', 'minHeight', 'width', 'minWidth']) expect(extend[key]).toMatchObject(UI_HEIGHTS);
    expect(extend.width).toMatchObject(UI_WIDTHS);
  });
});

describe('page edge', () => {
  it.each([
    'components/layout/DefaultLayout.tsx',
    'components/layout/AlgaDeskMspShell.tsx',
    'components/co-managed/CoManagedCustomerShell.tsx',
  ])(
    '%s gives it to every page of the main menu',
    (path) => expect(read(path)).toMatch(/<main className=[^\n]*px-page-edge pt-page-top/),
  );
});
