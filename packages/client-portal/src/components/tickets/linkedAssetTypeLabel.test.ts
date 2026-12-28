import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { linkedAssetTypeLabel } from './linkedAssetTypeLabel';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const deTickets = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../../server/public/locales/de/features/tickets.json'), 'utf8'));

const tDe = (key: string): string => {
  const value = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], deTickets);
  if (typeof value !== 'string') throw new Error(`No German text for ${key}`);
  return value;
};

describe('linkedAssetTypeLabel', () => {
  it('has a label for every built-in asset type', () => {
    const registry = fs.readFileSync(path.resolve(__dirname, '../../../../assets/src/lib/assetTypeRegistry.ts'), 'utf8');
    const builtinTypes = [...registry.matchAll(/\{ slug: '([a-z_]+)', name: /g)].map(([, slug]) => slug);

    expect(builtinTypes).toEqual(expect.arrayContaining(['workstation', 'unknown']));
    expect(builtinTypes.filter((slug) => !linkedAssetTypeLabel(slug, (key) => `label:${key}`).startsWith('label:'))).toEqual([]);
  });

  it('names an unrecognised device like the device list does, and keeps a tenant type as stored', () => {
    expect(linkedAssetTypeLabel('unknown', tDe)).toBe('Sonstiges');
    expect(linkedAssetTypeLabel('Coffee machine', tDe)).toBe('Coffee machine');
  });
});
