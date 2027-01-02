import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXTERNAL_ENTITY_LINK_ENTITY_TYPES, EXTERNAL_LINK_OWNER_COLUMNS } from '@alga-psa/types';

/**
 * One owner rule, two expressions: EXTERNAL_LINK_OWNER_COLUMNS and the owner CHECK on external_entity_links.
 * This pins each to the other, so a new link type cannot be added to only one.
 */
const { OWNER_RULE } = createRequire(import.meta.url)(
  path.resolve(__dirname, '../../../../server/migrations/20261230100000_external_links_project_task_owners.cjs'),
) as { OWNER_RULE: string };

const OWNER_COLUMNS = ['ticket_id', 'project_id', 'task_id'] as const;

const rules = Object.fromEntries(
  [...OWNER_RULE.matchAll(/WHEN '(\w+)' THEN (.+)/g)].map(([, type, condition]) => [type, condition]),
);

describe('external link owner rule (migration ↔ code)', () => {
  it('covers exactly the link types and refuses any other', () => {
    expect(Object.keys(rules).sort()).toEqual([...EXTERNAL_ENTITY_LINK_ENTITY_TYPES].sort());
    expect(OWNER_RULE).toMatch(/ELSE false\s+END$/);
  });

  it.each([...EXTERNAL_ENTITY_LINK_ENTITY_TYPES])('%s requires its own columns and no other', (type) => {
    const owned: readonly string[] = EXTERNAL_LINK_OWNER_COLUMNS[type];
    const expected = OWNER_COLUMNS.map((column) => `${column} IS ${owned.includes(column) ? 'NOT ' : ''}NULL`).join(' AND ');
    expect(rules[type]).toBe(expected);
  });
});

describe('external link modules', () => {
  const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');

  it('reach every table through the tenant facade', () => {
    for (const source of [read('externalLinkPersistence.ts'), read('externalLinkLifecycle.ts')]) {
      expect(source).not.toMatch(/\b(?:db|trx|knex|conn)\s*(?:<[^>]+>)?\(\s*['"]/);
      expect(source).not.toMatch(/\.andOn\([^)\n]*tenant/);
    }
  });

  it('keep changes without a user out of server action modules', () => {
    const root = path.resolve(__dirname, '../../../..');
    for (const file of [
      'packages/tickets/src/actions/externalLinks/externalLinkActions.ts',
      'packages/projects/src/actions/externalLinks/externalLinkActions.ts',
    ]) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      expect(source).toMatch(/^'use server';/);
      expect(source).not.toMatch(/ExternalLinkAsActor/);
    }
  });
});
