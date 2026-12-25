import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { documentEntityTypeLabel } from './entityTypeLabel';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const deCommon = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../server/public/locales/de/common.json'), 'utf8'));

const tDe = (key: string): string => {
  const value = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], deCommon);
  if (typeof value !== 'string') throw new Error(`No German text for ${key}`);
  return value;
};

const migrations = path.resolve(__dirname, '../../../../server/migrations');

describe('documentEntityTypeLabel', () => {
  it('has a label for every type the association table was limited to and every seeded default folder', () => {
    const associationSource = fs.readFileSync(
      path.join(migrations, '20260923120000_add_opportunity_to_document_associations_entity_type.cjs'), 'utf8');
    const [, allowed] = associationSource.match(/CHECK \(entity_type IN \(([^)]+)\)/)!;
    const folderSource = fs.readFileSync(path.join(migrations, '20260303102000_create_document_folder_templates.cjs'), 'utf8');
    const types = new Set([
      ...[...allowed.matchAll(/'([a-z_]+)'/g)].map(([, type]) => type),
      ...[...folderSource.matchAll(/entity_type: '([a-z_]+)'/g)].map(([, type]) => type),
    ]);

    expect([...types]).toEqual(expect.arrayContaining(['client', 'interaction', 'team']));
    expect([...types].filter((type) => !documentEntityTypeLabel(type, (key) => `label:${key}`).startsWith('label:'))).toEqual([]);
  });

  it('shows team avatars, calls and imported types in German', () => {
    expect(['team', 'interaction', 'project', 'schedule_entry', 'kb_article'].map((type) => documentEntityTypeLabel(type, tDe)))
      .toEqual(['Team', 'Interaktion', 'Projekt', 'Zeitplaneintrag', 'Wissensdatenbankartikel']);
  });
});
