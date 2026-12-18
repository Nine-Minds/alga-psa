import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import { describe, expect, it, vi } from 'vitest';

const hasPermission = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (name: string) => ({
      whereIn: (column: string, ids: string[]) => ({
        select: async () => {
          const rows: Record<string, Array<Record<string, string>>> = {
            contact_groups: [{ group_id: 'group-1', client_id: 'client-group' }],
            opportunities: [{ opportunity_id: 'opportunity-1', client_id: 'client-opportunity' }],
            assets: [{ asset_id: 'asset-1', client_id: 'client-asset' }],
          };
          if (!rows[name]) throw new Error(`Unexpected association table: ${name}`);
          return rows[name].filter((row) => ids.includes(row[column]));
        },
      }),
    }),
  }),
}));

import { authorizedAssociationEntityTypes, resolveAssociationTargetClientIds } from '@shared/lib/documentAssociationTargetAuthorization';

describe('document association target clients', () => {
  it('keeps group, opportunity, and asset results aligned with their entity types', async () => {
    const result = await resolveAssociationTargetClientIds({} as Knex.Transaction, 'tenant-1', [
      { entity_type: 'contact_group', entity_id: 'group-1' },
      { entity_type: 'opportunity', entity_id: 'opportunity-1' },
      { entity_type: 'asset', entity_id: 'asset-1' },
    ]);

    expect(result).toEqual(new Map([
      ['contact_group:group-1', ['client-group']],
      ['opportunity:opportunity-1', ['client-opportunity']],
      ['asset:asset-1', ['client-asset']],
    ]));
  });

  it('offers contact groups in document pickers only with the corresponding contact permission', async () => {
    const user = { user_id: 'user-1', user_type: 'internal' } as IUser;
    const trx = {} as Knex.Transaction;
    hasPermission.mockImplementation(async (_user: IUser, resource: string, action: string) =>
      resource === 'contact' && action === 'read');

    expect(await authorizedAssociationEntityTypes(trx, 'tenant-1', user, 'read')).toContain('contact_group');
    expect(await authorizedAssociationEntityTypes(trx, 'tenant-1', user, 'create')).not.toContain('contact_group');

    hasPermission.mockImplementation(async (_user: IUser, resource: string, action: string) =>
      resource === 'contact' && action === 'update');
    expect(await authorizedAssociationEntityTypes(trx, 'tenant-1', user, 'create')).toContain('contact_group');
  });
});
