/**
 * alga-2026-0003730 repair round: REST role validation.
 *  - create/update schemas reject whitespace-only role_name (and trim the stored value)
 *  - PermissionRoleService.updateRole's duplicate check is case-insensitive
 *  - rename to a reserved built-in name (including AlgaDesk "agent") is rejected for MSP roles
 *  - client-portal roles stay renameable (the client "Admin" rename converges contact flags),
 *    duplicates are per portal, and managed identities are left to the write-admission guard
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;
const state = vi.hoisted(() => ({ rows: [] as any[], updates: [] as any[] }));

class BaseServiceStub {
  constructor(_options: unknown) {}
  async getKnex() {
    return { knex: {} };
  }
}

function buildRoles() {
  const preds: Array<(r: Row) => boolean> = [];
  const b: any = {
    where: (col: string, val: unknown) => { preds.push((r) => r[col] === val); return b; },
    whereNot: (col: string, val: unknown) => { preds.push((r) => r[col] !== val); return b; },
    whereNull: (col: string) => { preds.push((r) => r[col] == null); return b; },
    andWhere: (group: (q: any) => void) => {
      const any: Array<(r: Row) => boolean> = [];
      const q: any = { orWhere: (col: string, val: unknown) => { any.push((r) => r[col] === val); return q; } };
      group(q);
      preds.push((r) => any.some((p) => p(r)));
      return b;
    },
    whereRaw: (sql: string, [val]: [string]) => {
      if (sql !== 'LOWER(role_name) = ?') throw new Error(`unexpected whereRaw: ${sql}`);
      preds.push((r) => String(r.role_name).toLowerCase() === val);
      return b;
    },
    first: async () => state.rows.find((r) => preds.every((p) => p(r))),
    update: (values: Row) => ({
      returning: async () => { state.updates.push(values); return [{ ...state.rows[0], ...values }]; },
    }),
  };
  return b;
}

vi.mock('@alga-psa/db', () => ({
  BaseService: BaseServiceStub,
  withTransaction: async (_k: unknown, cb: (trx: any) => Promise<unknown>) => cb({}),
  tenantDb: () => ({ table: () => buildRoles() }),
  lockClientPortalMutations: async () => undefined,
  syncContactClientAdminFlagsForRole: async () => undefined,
}));
vi.mock('@alga-psa/db/models/user', () => ({ default: {} }));
vi.mock('@alga-psa/auth/lib/permissionCapabilities', () => ({ unservedPermissionResources: () => [] }));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: vi.fn(async () => true), checkMultiplePermissions: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const context = { tenant: 'tenant-1', userId: 'actor-1' } as any;

describe('role schemas', () => {
  it('reject a whitespace-only role_name on create and update, and trim valid names', async () => {
    const { createRoleSchema, updateRoleSchema } = await import('@/lib/api/schemas/permissionRoleSchemas');
    expect(createRoleSchema.safeParse({ role_name: '   ' }).success).toBe(false);
    expect(updateRoleSchema.safeParse({ role_name: '   ' }).success).toBe(false);
    expect(updateRoleSchema.safeParse({ description: 'only' }).success).toBe(true);
    const parsed = createRoleSchema.parse({ role_name: '  Helpers ' });
    expect(parsed.role_name).toBe('Helpers');
    expect(updateRoleSchema.parse({ role_name: ' Helpers ' }).role_name).toBe('Helpers');
  });
});

describe('PermissionRoleService.updateRole rename', () => {
  beforeEach(() => {
    state.updates = [];
    state.rows = [
      { role_id: 'r-help', role_name: 'Helpdesk', msp: true, client: false, system_role_key: null, managed_by: null },
      { role_id: 'r-other', role_name: 'Other', msp: true, client: false, system_role_key: null, managed_by: null },
      { role_id: 'r-msp-admin', role_name: 'Admin', msp: true, client: false, system_role_key: 'msp_admin', managed_by: null },
      { role_id: 'r-msp-tech', role_name: 'Technician', msp: true, client: false, system_role_key: null, managed_by: null },
      { role_id: 'r-client-admin', role_name: 'Admin', msp: false, client: true, system_role_key: null, managed_by: null },
      { role_id: 'r-client-custom', role_name: 'Portal Helpers', msp: false, client: true, system_role_key: null, managed_by: null },
      { role_id: 'r-seat', role_name: 'Seat Technician', msp: true, client: false, system_role_key: null, managed_by: 'co-managed-seat' },
    ];
  });

  async function service() {
    const { PermissionRoleService } = await import('@/lib/api/services/PermissionRoleService');
    const svc: any = new PermissionRoleService();
    svc.logAuditEvent = vi.fn();
    svc.addUpdateAuditFields = async (_t: unknown, d: any) => d;
    svc.addRoleHateoas = (r: any) => r;
    return svc;
  }

  it('rejects a rename to a different-case duplicate with ConflictError', async () => {
    const svc = await service();
    await expect(svc.updateRole('r-other', { role_name: 'HELPDESK' }, context)).rejects.toMatchObject({
      name: 'ConflictError',
    });
    expect(state.updates).toEqual([]);
  });

  it.each(['Dispatcher', 'agent', 'AGENT'])('rejects a rename to reserved name %s', async (name) => {
    const svc = await service();
    await expect(svc.updateRole('r-other', { role_name: name }, context)).rejects.toMatchObject({
      name: 'ConflictError',
    });
    expect(state.updates).toEqual([]);
  });

  it('refuses to rename the keyed MSP Admin role and MSP built-in roles', async () => {
    const svc = await service();
    await expect(svc.updateRole('r-msp-admin', { role_name: 'Former Admin' }, context)).rejects.toMatchObject({ name: 'ConflictError' });
    await expect(svc.updateRole('r-msp-tech', { role_name: 'Field Crew' }, context)).rejects.toMatchObject({ name: 'ConflictError' });
    expect(state.updates).toEqual([]);
  });

  it('keeps client-portal roles renameable, including the client "Admin" role and back to "ADMIN"', async () => {
    const svc = await service();
    await svc.updateRole('r-client-admin', { role_name: 'Former Admin' }, context);
    state.rows.find((r) => r.role_id === 'r-client-admin').role_name = 'Former Admin';
    await svc.updateRole('r-client-admin', { role_name: 'ADMIN' }, context);
    await svc.updateRole('r-client-custom', { role_name: 'Technician' }, context);
    expect(state.updates.map((u) => u.role_name)).toEqual(['Former Admin', 'ADMIN', 'Technician']);
  });

  it('leaves a managed role\'s identity to the write-admission guard instead of a name ConflictError', async () => {
    const svc = await service();
    await svc.updateRole('r-other', { role_name: 'seat technician' }, context);
    expect(state.updates).toEqual([{ role_name: 'seat technician' }]);
  });

  it('allows a rename to an unused name', async () => {
    const svc = await service();
    await svc.updateRole('r-other', { role_name: 'Fresh' }, context);
    expect(state.updates).toHaveLength(1);
  });
});
