import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveUiDensity } from '@alga-psa/ui/lib/uiDensity';
import { UI_HEIGHTS, UI_PADDINGS, UI_SPACES, UI_SPACING } from '@alga-psa/ui/lib/uiSizes';
import tailwindConfig from '../../../../tailwind.config';

const read = (path: string) => readFileSync(resolve(__dirname, '../../../', path), 'utf8');
const css = read('app/globals.css');

/** The `--ui-*` declarations of one block, in px. */
function sizes(block: string): Record<string, number> {
  const start = css.indexOf(block);
  expect(start, `${block} in globals.css`).toBeGreaterThan(-1);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  return Object.fromEntries(
    [...body.matchAll(/(--ui-[\w-]+):\s*([\d.]+)(rem|px);/g)].map(([, name, value, unit]) => [
      name,
      Number(value) * (unit === 'rem' ? 16 : 1),
    ]),
  );
}

const comfortable = sizes(':root,\n[data-ui-density="comfortable"]');
const compact = sizes('\n[data-ui-density="compact"]');
const touch = sizes(':root,\n    [data-ui-density]');

describe('size variables', () => {
  it('defines every shared name in both sets', () => {
    const names = [
      ...Object.values(UI_HEIGHTS).map((value) => value.slice(4, -1)),
      ...UI_SPACES.map((name) => `--ui-space-${name}`),
    ];
    for (const name of names) {
      expect(comfortable, name).toHaveProperty(name);
      expect(compact, name).toHaveProperty(name);
    }
    expect(Object.keys(compact).sort()).toEqual(Object.keys(comfortable).sort());
  });

  it('keeps the compact set at or under the comfortable one', () => {
    for (const name of ['--ui-control-height', '--ui-space-card-x', '--ui-space-card-y', '--ui-space-dialog-x', '--ui-space-block']) {
      expect(compact[name], name).toBeLessThan(comfortable[name]);
    }
  });

  it('gives a finger at least 40px, in both sets', () => {
    expect(css).toMatch(/@media \(pointer: coarse\) \{\s*:root,\s*\[data-ui-density\]/);
    for (const name of ['--ui-control-height', '--ui-control-height-sm', '--ui-control-height-lg']) {
      expect(touch[name], name).toBeGreaterThanOrEqual(40);
    }
  });

  it('exposes every name to Tailwind', () => {
    const extend = tailwindConfig.theme!.extend as Record<string, Record<string, string>>;
    expect(extend.spacing).toMatchObject(UI_SPACING);
    expect(extend.padding).toMatchObject(UI_PADDINGS);
    for (const key of ['height', 'minHeight', 'width']) expect(extend[key]).toMatchObject(UI_HEIGHTS);
  });
});

describe('which page gets which set', () => {
  it.each([
    '/msp/tickets',
    '/msp/tickets/ab3c5b86-1465-47ea-b7a9-757c8a8ad161',
    '/msp/clients',
    '/msp/settings/billing',
  ])('%s is compact', (path) => expect(resolveUiDensity(path)).toBe('compact'));

  it.each([
    '/client-portal/tickets',
    '/client-portal/dashboard',
    '/auth/msp/signin',
    '/quote/x',
    '/msp/projects',
    '/msp/tickets/recurring',
    '/msp/settings/users',
    '',
  ])('"%s" is comfortable', (path) => expect(resolveUiDensity(path)).toBe('comfortable'));

  it('keeps the set of the page a dialog route opens over', () => {
    expect(resolveUiDensity('/msp/create-client', 'compact')).toBe('compact');
    expect(resolveUiDensity('/msp/create-client', 'comfortable')).toBe('comfortable');
    expect(resolveUiDensity('/msp/projects', 'compact')).toBe('comfortable');
  });

  it('is on <html> from the first paint', () => {
    expect(read('app/layout.tsx')).toMatch(/<html[\s\S]*?data-ui-density=\{resolveUiDensity\(pathname\)\}/);
  });
});
