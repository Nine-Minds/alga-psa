import { readFileSync } from 'node:fs';
import path from 'node:path';
import { getDeletionConfig } from '@alga-psa/core/config/deletion';
import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import { clientDependencyLabel } from './clientDependencyLabel';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const deClients = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../../server/public/locales/de/msp/clients.json'), 'utf8'));

const tDe = ((key: string) => {
  const text = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], deClients);
  if (typeof text !== 'string') throw new Error(`No German text for ${key}`);
  return text;
}) as unknown as TFunction;

describe('clientDependencyLabel', () => {
  it('has a translated label for everything that can block deleting a client', () => {
    const types = getDeletionConfig('client')?.dependencies.map((dependency) => dependency.type) ?? [];

    expect(types).toEqual(expect.arrayContaining(['ticket', 'ticket_material', 'co_managed_seat_arrangement']));
    const untranslated = types.filter((type) =>
      [1, 2].some((count) => clientDependencyLabel(type, count, 'server label', tDe) === 'server label'));
    expect(untranslated).toEqual([]);
  });

  it('uses the singular for one record and the plural otherwise', () => {
    expect(clientDependencyLabel('ticket_material', 1, 'ticket material', tDe)).toBe('Ticket-Material');
    expect(clientDependencyLabel('ticket_material', 2, 'ticket materials', tDe)).toBe('Ticket-Materialien');
  });

  it('keeps the text of the server for a type it does not know', () => {
    expect(clientDependencyLabel('something_new', 2, 'something new', tDe)).toBe('something new');
  });
});
