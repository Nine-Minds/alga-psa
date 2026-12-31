import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AMP_AUXILIARY_ROW_SCHEMAS, AMP_EXCLUSION_REASONS } from '@alga-psa/migration-spec';

const root = resolve(__dirname, '../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const CANONICAL = ['msp_private', 'commercial', 'secret', 'deferred', 'attachment_unreadable'];

// Every reason code that appears as a backticked snake_case token in `text`.
const codesIn = (text: string) => [...text.matchAll(/`([a-z]+(?:_[a-z]+)*)`/g)].map((m) => m[1]);
const reasonsFrom = (text: string) => [...new Set(codesIn(text).filter((code) => CANONICAL.includes(code) || code === 'unreadable'))];

describe('AMP exclusion reason codes are one list everywhere', () => {
  it('the TypeScript constant is the canonical list', () => {
    expect([...AMP_EXCLUSION_REASONS]).toEqual(CANONICAL);
  });

  it('the JSON schema enum equals it', () => {
    const properties = (AMP_AUXILIARY_ROW_SCHEMAS.exclusions as { properties: { reason: { enum: string[] } } }).properties;
    expect(properties.reason.enum).toEqual(CANONICAL);
  });

  it('the type declaration in types.ts and the SDK validator do not restate a divergent list', () => {
    const types = read('packages/migration-spec/src/types.ts');
    expect(types).toContain('AMP_EXCLUSION_REASONS');
    expect(types).toMatch(/reason: AmpExclusionReason;/);
    // content.ts only names the amp://exclusions/ URI scheme; it holds no reason codes that could drift.
    expect(reasonsFrom(read('packages/migration-spec/src/content.ts'))).toEqual([]);
  });

  it('the data dictionary reason column lists exactly the canonical codes', () => {
    const row = read('docs/reference/amp/data-dictionary.md').split('\n').find((line) => /^\| `reason` \|/.test(line) && line.includes('msp_private'));
    expect(row, 'exclusions reason row').toBeTruthy();
    expect(reasonsFrom(row!)).toEqual(CANONICAL);
  });

  it('spec.md lists exactly the canonical codes for exclusions', () => {
    const paragraph = read('docs/reference/amp/spec.md').split('\n\n').find((block) => block.includes('`exclusions` is independent'));
    expect(paragraph, 'exclusions paragraph').toBeTruthy();
    expect(reasonsFrom(paragraph!.replace(/\n/g, ' '))).toEqual(CANONICAL);
  });

  it('the decision record names the same codes and no stale spelling', () => {
    const record = read('docs/architecture/amp-decision-record.md').replace(/\n/g, ' ');
    for (const code of CANONICAL) expect(record).toContain(`\`${code}\``);
    expect(record).not.toContain('`unreadable`');
  });
});
