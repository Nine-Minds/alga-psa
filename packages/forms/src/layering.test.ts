/**
 * A5: the form engine sits below every feature package.
 *
 * It was carved out of `server/src/lib/service-requests`, and the easiest way
 * to undo that is to import a feature package for one helper — which is why
 * the calendar-date helpers moved down to `@alga-psa/core/calendarDate`
 * instead.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const sourceDirectory = path.resolve(__dirname);

const FORBIDDEN = [
  '@alga-psa/tickets',
  '@alga-psa/surveys',
  '@alga-psa/db',
  '@alga-psa/notifications',
  'server-only',
  'knex',
];

function sourceFiles(): string[] {
  return readdirSync(sourceDirectory)
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .map((name) => path.join(sourceDirectory, name));
}

describe('@alga-psa/forms layering', () => {
  it('imports no feature package and nothing server-only', () => {
    expect(sourceFiles().length).toBeGreaterThan(3);
    for (const file of sourceFiles()) {
      const source = readFileSync(file, 'utf8');
      for (const specifier of FORBIDDEN) {
        expect(source.includes(`'${specifier}`), `${path.basename(file)} -> ${specifier}`).toBe(false);
      }
    }
  });

  it('declares only the two packages it reads', () => {
    const manifest = JSON.parse(
      readFileSync(path.resolve(sourceDirectory, '../package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> };
    expect(Object.keys(manifest.dependencies).sort()).toEqual(['@alga-psa/core', '@alga-psa/ui']);
  });
});
