/* @vitest-environment node */

/**
 * T109 — F057 of `ee/plans/2026-11-21-itil-remediation` (`category-filters`).
 *
 * What the lists *do* with the alias map is driven, not pinned:
 * `MspClientTickets.standardCategories.test.tsx` renders the client profile's ticket tab and
 * asserts that its filter offers a standard category once and that a ticket holding another ITIL
 * board's copy still shows the category's name (and reads "Unknown Category" without the map).
 *
 * What is left here is the one thing no render of a list can see: that the map the loader builds
 * reaches those lists at all, through the four layers above them (`ClientDetails` →
 * `ClientCrossFeatureContext` → the two providers). That is a call that must be registered, which
 * is what a structure pin is for.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const PACKAGES = path.resolve(__dirname, '../../..');

function read(relativePath: string): string {
  return fs.readFileSync(path.resolve(PACKAGES, relativePath), 'utf8');
}

describe('client and contact profile ticket lists', () => {
  it('T109: the client detail screen keeps the alias map beside the categories', () => {
    const source = read('clients/src/components/clients/ClientDetails.tsx');

    expect(source).toContain('categoryAliases?: Readonly<Record<string, string>>;');
    expect(source).toContain(
      'categoryAliases: (options as { categoryAliases?: Record<string, string> }).categoryAliases,'
    );
    expect(source).toContain('initialCategoryAliases: ticketFormOptions.categoryAliases,');
  });

  it('T109: both render props carry the alias map', () => {
    const source = read('clients/src/context/ClientCrossFeatureContext.tsx');

    const aliasProp = /initialCategoryAliases\?: Readonly<Record<string, string>>;/g;
    expect(source.match(aliasProp) ?? []).toHaveLength(2);
  });

  it.each([
    'msp-composition/src/clients/MspClientCrossFeatureProvider.tsx',
    'msp-composition/src/clients/AlgaDeskClientCrossFeatureProvider.tsx',
  ])('T109: %s hands the alias map to both lists', (file) => {
    const source = read(file);

    const passed = /initialCategoryAliases=\{props\.initialCategoryAliases\}/g;
    expect(source.match(passed) ?? []).toHaveLength(2);
  });
});
