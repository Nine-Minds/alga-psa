import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_LINK_IDENTITY_RELATIONSHIPS,
  EXTERNAL_LINK_RELATIONSHIPS,
} from '@alga-psa/types';

/**
 * One uniqueness rule, two expressions: the partial unique indexes on external_entity_links and the
 * application pre-check (`assertNoLinkConflict`, driven by EXTERNAL_LINK_IDENTITY_RELATIONSHIPS). This
 * pins the migration's index predicates to the constant, and its keys to the fields the pre-check
 * compares, so the two cannot drift.
 */
const MIGRATIONS_DIR = path.resolve(__dirname, '../../../../server/migrations');
const RULE_MIGRATION = '20261229150000_external_link_identity_includes_realm.cjs';
const INDEXES = ['external_entity_links_external_unique', 'external_entity_links_reference_unique'];

const { INDEXES: SPECS } = createRequire(import.meta.url)(path.join(MIGRATIONS_DIR, RULE_MIGRATION)) as {
  INDEXES: Record<string, { key: string; predicate: string }>;
};

const quotedValues = (predicate: string) => [...predicate.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);

describe('external link uniqueness rule (migration ↔ code)', () => {
  it('the identity index covers exactly the identity relationships', () => {
    const { predicate } = SPECS.external_entity_links_external_unique;
    expect(predicate).toMatch(/^relationship IN \(/);
    expect(new Set(quotedValues(predicate))).toEqual(new Set(EXTERNAL_LINK_IDENTITY_RELATIONSHIPS));
  });

  it('the per-entity index covers exactly the remaining (citation) relationships', () => {
    const { predicate } = SPECS.external_entity_links_reference_unique;
    const citations = EXTERNAL_LINK_RELATIONSHIPS.filter(
      (r) => !(EXTERNAL_LINK_IDENTITY_RELATIONSHIPS as readonly string[]).includes(r)
    );
    expect(new Set(quotedValues(predicate))).toEqual(new Set(citations));
  });

  it.each(INDEXES)('%s and the pre-check identify a record by the same nullable fields', (name) => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../externalLinks/externalLinkPersistence.ts'), 'utf8');
    for (const field of ['realm', 'external_parent_id']) {
      expect(SPECS[name].key).toContain(`COALESCE(${field}, '')`);
    }
    expect(source).toContain(`"COALESCE(external_parent_id, '') = ?", [candidate.external_parent_id ?? '']`);
    // The site is compared in code, where a link stored without one also counts as on the site its URL names.
    expect(source).toContain("(row.realm ?? '') === (candidate.realm ?? '')");
  });

  it('no later migration redefines these indexes without updating this contract', () => {
    const later = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith('.cjs') && file > RULE_MIGRATION)
      .filter((file) => INDEXES.some((name) => fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8').includes(name)));
    expect(later).toEqual([]);
  });
});
