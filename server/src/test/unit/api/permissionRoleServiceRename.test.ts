/**
 * alga-2026-0003730 repair round: REST role validation.
 *  - create/update schemas reject whitespace-only role_name (and trim the stored value)
 *  - PermissionRoleService.updateRole's duplicate check is case-insensitive
 *  - rename to a reserved built-in name (including AlgaDesk "agent") is rejected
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
      { role_id: 'r-help', role_name: 'Helpdesk', system_role_key: null },
      { role_id: 'r-other', role_name: 'Other', system_role_key: null },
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

  it('allows a rename to an unused name', async () => {
    const svc = await service();
    await svc.updateRole('r-other', { role_name: 'Fresh' }, context);
    expect(state.updates).toHaveLength(1);
  });
});
