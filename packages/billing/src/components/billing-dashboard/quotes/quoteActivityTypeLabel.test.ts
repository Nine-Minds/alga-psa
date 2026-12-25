import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { QUOTE_ACTIVITY_TYPES } from '../../../lib/quoteActivityTypes';
import { quoteActivityTypeLabel } from './quoteActivityTypeLabel';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const deQuotes = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../../../server/public/locales/de/msp/quotes.json'), 'utf8'));

const repoRoot = path.resolve(__dirname, '../../../../../..');

const tDe = (key: string): string => {
  const value = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], deQuotes);
  if (typeof value !== 'string') throw new Error(`No German text for ${key}`);
  return value;
};

function sourceFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return ['node_modules', 'dist', '__tests__', 'test', 'tests'].includes(entry.name) ? [] : sourceFiles(entryPath);
    }
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec|d)\.tsx?$/.test(entry.name) ? [entryPath] : [];
  });
}

/** Every activity type written as a literal by a file that writes quote activities. */
function writtenActivityTypes(): string[] {
  const packageRoots = ['packages', 'ee/packages'].flatMap((group) =>
    fs.readdirSync(path.join(repoRoot, group)).map((name) => path.join(repoRoot, group, name, 'src')));
  const roots = [...packageRoots, ...['shared', 'server/src', 'ee/server/src'].map((root) => path.join(repoRoot, root))];
  const types = new Set<string>(Object.values(QUOTE_ACTIVITY_TYPES));
  for (const file of roots.flatMap(sourceFiles)) {
    const source = fs.readFileSync(file, 'utf8');
    if (!/QuoteActivity\.create|quote_activities|recordQuoteLifecycleTransition|transitionQuote/.test(source)) continue;
    for (const [, expression] of source.matchAll(/\bactivity_type:\s*([^,;\n]+)/g)) {
      for (const [, literal] of expression.replace(/[!=]==?\s*'[^']*'/g, '').matchAll(/'([a-z_]+)'/g)) types.add(literal);
    }
  }
  return [...types].sort();
}

describe('quoteActivityTypeLabel', () => {
  it('has a translated label for every activity type the code writes', () => {
    const written = writtenActivityTypes();

    expect(written).toEqual(expect.arrayContaining(['viewed', 'contract_deleted', 'accepted', 'rejected', 'status_changed']));
    const unlabelled = written.filter((type) => quoteActivityTypeLabel(type, (key) => `label:${key}`).startsWith('label:') === false);
    expect(unlabelled).toEqual([]);
  });

  it('shows the portal view and the deleted contract in German', () => {
    expect(quoteActivityTypeLabel('viewed', tDe)).toBe('Angesehen');
    expect(quoteActivityTypeLabel('contract_deleted', tDe)).toBe('Umgewandelter Vertrag gelöscht');
  });

  it('shows an unknown type in words', () => {
    expect(quoteActivityTypeLabel('some_new_type', tDe)).toBe('some new type');
  });
});
