import { expect, it, vi } from 'vitest';
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn({ user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  tenantDb: vi.fn(() => ({ table: () => ({ select: async () => [] }) })),
}));
import { listExternalSystems } from './externalLinkActions';

it('carries the destination capability through the action response to the editor', async () => {
  const systems = await listExternalSystems();
  expect(Array.isArray(systems)).toBe(true);
  if (!Array.isArray(systems)) throw new Error('Expected external system choices');
  expect(systems.find(system => system.key === 'psa_import')).toMatchObject({ allowTextIdentity: true, labelKey: 'externalLinks.previousPsa', realmLabelKey: 'externalLinks.fields.sourceSystem' });
  for (const [key, label] of [['asana', 'workspace'], ['linear', 'workspace'], ['azure_devops', 'organization']]) {
    expect(systems.find(system => system.key === key)?.realmLabelKey).toBe(`externalLinks.fields.${label}`);
  }
  expect(systems.find(system => system.key === 'hudu')?.allowTextIdentity).not.toBe(true);
});
