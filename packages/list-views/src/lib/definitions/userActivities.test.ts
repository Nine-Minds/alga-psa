import { describe, expect, it } from 'vitest';
import { getListViewDefinition } from '../registry';

const definition = getListViewDefinition('user_activities')!;
const accepts = (filters: unknown) => definition.settingsSchema.safeParse({ filters }).success;
const clients = (count: number) => Array.from({ length: count }, (_, index) => `client-${index}`);

describe('what a User activities view may store', () => {
  it('is for whoever may read schedules', () => {
    expect(definition.readPermission).toEqual({ resource: 'user_schedule', action: 'read' });
  });

  it('takes several clients, up to a hundred', () => {
    expect(accepts({ types: ['ticket'], clientIds: clients(2) })).toBe(true);
    expect(accepts({ clientIds: clients(100) })).toBe(true);
    expect(accepts({ clientIds: clients(101) })).toBe(false);
  });

  it('takes an empty list of types, which means every type', () => {
    expect(accepts({ types: [] })).toBe(true);
  });

  it('takes whole days only', () => {
    expect(accepts({ due: { from: '2026-12-01', to: '' } })).toBe(true);
    expect(accepts({ due: { from: '2026-12-01T10:00:00Z', to: '' } })).toBe(false);
  });

  it('refuses a filter the row does not have', () => {
    expect(accepts({ clientId: 'client-1' })).toBe(false);
    expect(accepts({ search: 'vpn' })).toBe(false);
  });
});
