// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The billing material list actions return a ticket's / project's material rows, including the delivered
 * asset's ownership. Holding billing:read is not enough: the caller must also be allowed to read the parent
 * ticket or project record, the same decision the tickets and projects packages' list actions make.
 */

const h = vi.hoisted(() => ({
  user: { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' } as any,
  tenant: 'tenant-1',
  hasPermission: vi.fn(),
  authorizeTicket: vi.fn(),
  projectAuthorize: vi.fn(),
  createProjectReadAuthorizer: vi.fn(),
  listMaterials: vi.fn(),
  projectRow: null as Record<string, unknown> | null,
  projectQueryTenant: undefined as string | undefined,
  projectQueryWhere: undefined as Record<string, unknown> | undefined,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) => action(h.user, { tenant: h.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: (...args: any[]) => h.hasPermission(...args) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { name: 'knex' } }),
  withTransaction: async (_db: unknown, work: (trx: unknown) => unknown) => work({ name: 'trx' }),
  tenantDb: (_trx: unknown, tenant: string) => ({
    table: (table: string) => {
      const builder: any = {
        where: (values: Record<string, unknown>) => {
          h.projectQueryWhere = values;
          return builder;
        },
        first: async () => {
          h.projectQueryTenant = tenant;
          return table === 'projects' ? h.projectRow : undefined;
        },
      };
      return builder;
    },
  }),
}));
vi.mock('@alga-psa/inventory/lib', () => ({
  addMaterial: vi.fn(),
  deleteMaterial: vi.fn(),
  listMaterials: (...args: any[]) => h.listMaterials(...args),
}));
vi.mock('@alga-psa/inventory/lib/consume', () => ({ stockConflictResultFrom: () => null }));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: (...args: any[]) => h.authorizeTicket(...args),
}));
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({
  createProjectReadAuthorizer: (...args: any[]) => h.createProjectReadAuthorizer(...args),
}));

import { listProjectMaterials, listTicketMaterials } from './materialActions';

const materials = [{ ticket_material_id: 'm-1', asset_ownership: 'client_owned' }];

beforeEach(() => {
  vi.clearAllMocks();
  h.hasPermission.mockResolvedValue(true);
  h.listMaterials.mockResolvedValue(materials);
  h.authorizeTicket.mockResolvedValue({ ticket_id: 'ticket-1' });
  h.projectAuthorize.mockResolvedValue(true);
  h.createProjectReadAuthorizer.mockResolvedValue(h.projectAuthorize);
  h.projectRow = { project_id: 'project-1', client_id: 'client-1', assigned_to: 'user-2' };
  h.projectQueryTenant = undefined;
  h.projectQueryWhere = undefined;
});

describe('billing listTicketMaterials read authorization', () => {
  it('returns the rows when the caller may read the ticket', async () => {
    await expect(listTicketMaterials('ticket-1')).resolves.toEqual(materials);
    expect(h.authorizeTicket).toHaveBeenCalledWith(expect.objectContaining({
      tenant: 'tenant-1', ticketId: 'ticket-1', action: 'read', user: h.user,
    }));
    expect(h.listMaterials).toHaveBeenCalledWith({ name: 'trx' }, 'tenant-1', 'ticket', 'ticket-1');
  });

  it('refuses a ticket the caller may not read, without reading its materials', async () => {
    h.authorizeTicket.mockRejectedValue(new Error('Permission denied: Cannot access ticket'));
    const result = await listTicketMaterials('ticket-1');
    expect(result).toEqual(expect.objectContaining({ permissionError: 'Permission denied: Cannot access ticket' }));
    expect(h.listMaterials).not.toHaveBeenCalled();
  });

  it('still requires billing:read before the record decision', async () => {
    h.hasPermission.mockResolvedValue(false);
    const result = await listTicketMaterials('ticket-1');
    expect(result).toEqual(expect.objectContaining({ permissionError: expect.stringContaining('billing read') }));
    expect(h.authorizeTicket).not.toHaveBeenCalled();
    expect(h.listMaterials).not.toHaveBeenCalled();
  });
});

describe('billing listProjectMaterials read authorization', () => {
  it('returns the rows when the caller may read the project', async () => {
    await expect(listProjectMaterials('project-1')).resolves.toEqual(materials);
    expect(h.projectQueryTenant).toBe('tenant-1');
    expect(h.projectQueryWhere).toEqual({ project_id: 'project-1' });
    expect(h.createProjectReadAuthorizer).toHaveBeenCalledWith({ name: 'trx' }, 'tenant-1', h.user, 'read');
    expect(h.projectAuthorize).toHaveBeenCalledWith(h.projectRow);
    expect(h.listMaterials).toHaveBeenCalledWith({ name: 'trx' }, 'tenant-1', 'project', 'project-1');
  });

  it('refuses a project the caller may not read, without reading its materials', async () => {
    h.projectAuthorize.mockResolvedValue(false);
    const result = await listProjectMaterials('project-1');
    expect(result).toEqual(expect.objectContaining({ permissionError: 'Permission denied: Cannot read project' }));
    expect(h.listMaterials).not.toHaveBeenCalled();
  });

  it('refuses a project that does not exist in the tenant, without reading materials', async () => {
    h.projectRow = null;
    const result = await listProjectMaterials('project-1');
    expect(result).toEqual(expect.objectContaining({ permissionError: 'Permission denied: Cannot read project' }));
    expect(h.createProjectReadAuthorizer).not.toHaveBeenCalled();
    expect(h.listMaterials).not.toHaveBeenCalled();
  });
});
