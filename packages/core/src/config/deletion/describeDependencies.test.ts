import { describe, expect, it, vi } from 'vitest';
import { BOARD_DEPENDENCY_DESCRIBERS, DELETION_CONFIGS, describeBoardDependencies } from './index';

// Chainable knex stand-in: every builder call returns the builder, and the
// terminal orderBy resolves the rows registered for the table.
function makeTrx(rowsByTable: Record<string, unknown[]>) {
  const builders: Record<string, any> = {};
  const trx = vi.fn((table: string) => {
    const builder: any = {};
    const join = vi.fn((_table: string, callback?: (this: any) => void) => {
      callback?.call({ on: vi.fn().mockReturnThis(), andOn: vi.fn().mockReturnThis() });
      return builder;
    });
    builder.where = vi.fn().mockReturnValue(builder);
    builder.whereIn = vi.fn().mockReturnValue(builder);
    builder.whereNull = vi.fn().mockReturnValue(builder);
    builder.join = join;
    builder.leftJoin = join;
    builder.select = vi.fn().mockReturnValue(builder);
    builder.orderBy = vi.fn().mockResolvedValue(rowsByTable[table] ?? []);
    builder.then = (resolve: (rows: unknown[]) => void) => resolve(rowsByTable[table] ?? []);
    builders[table] = builder;
    return builder;
  }) as any;
  return { trx, builders };
}

function describerFor(entity: string, type: string) {
  const dependency = DELETION_CONFIGS[entity].dependencies.find((d) => d.type === type);
  if (!dependency?.describe) {
    throw new Error(`${entity}.${type} has no describe query`);
  }
  return dependency.describe;
}

const options = { tenant: 't-1', entityId: 'id-1' };

describe('deletion dependency descriptions', () => {
  it('names boards that default to a priority, tenant-scoped', async () => {
    const { trx, builders } = makeTrx({ boards: [{ name: 'Help Desk' }, { name: 'Projects' }] });

    const description = await describerFor('priority', 'board_default')(trx, options);

    expect(builders.boards.where).toHaveBeenCalledWith('boards.tenant', 't-1');
    expect(builders.boards.where).toHaveBeenCalledWith('boards.default_priority_id', 'id-1');
    expect(description).toBe('Boards: Help Desk, Projects');
  });

  it('joins the parent that carries the name', async () => {
    const { trx, builders } = makeTrx({ team_members: [{ name: 'Tier 1' }] });

    const description = await describerFor('user', 'team_member')(trx, options);

    expect(builders.team_members.join.mock.calls[0][0]).toBe('teams');
    expect(builders.team_members.select).toHaveBeenCalledWith('teams.team_name as name');
    expect(description).toBe('Teams: Tier 1');
  });

  it('dedupes names and caps the list at five', async () => {
    const rows = ['A', 'A', 'B', 'C', 'D', 'E', 'F', 'G'].map((name) => ({ name }));
    const { trx } = makeTrx({ service_catalog: rows });

    const description = await describerFor('tax_rate', 'service')(trx, options);

    expect(description).toBe('Services: A, B, C, D, E and 2 more');
  });

  it('returns no description when nothing has a name', async () => {
    const { trx } = makeTrx({ clients: [] });

    expect(await describerFor('invoice_template', 'client')(trx, options)).toBeUndefined();
  });

  it('names the contract template and line that use a service', async () => {
    const { trx } = makeTrx({
      contract_template_line_services: [{ template_line_name: 'Support', template_name: 'Gold Plan' }]
    });

    const description = await describerFor('service', 'contract_template_line_service')(trx, options);

    expect(description).toBe('Contract templates: Gold Plan (line "Support")');
  });

  it('names users holding a role, falling back to email', async () => {
    const { trx } = makeTrx({
      user_roles: [
        { first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com' },
        { first_name: null, last_name: null, email: 'ops@example.com' }
      ]
    });

    expect(await describerFor('role', 'user')(trx, options)).toBe('Users: Ada Lovelace, ops@example.com');
  });

  it('names checklist templates whose apply rule targets the board', async () => {
    const { trx } = makeTrx({
      checklist_template_apply_rules: [
        { template_id: 'tpl-1', where: { path: 'board_id', op: 'eq', value: 'id-1' } },
        { template_id: 'tpl-2', where: { path: 'board_id', op: 'eq', value: 'other' } }
      ],
      checklist_templates: [{ name: 'Onboarding' }]
    });

    const description = await BOARD_DEPENDENCY_DESCRIBERS.checklist_template_apply_rules(trx, options);

    expect(description).toBe('Checklist templates: Onboarding');
  });

  it('describeBoardDependencies skips keys without names or describers', async () => {
    const { trx } = makeTrx({ ticket_templates: [{ name: 'New hire' }] });

    const descriptions = await describeBoardDependencies(trx, options, ['ticket_templates', 'canned_responses', 'tickets']);

    expect(descriptions).toEqual({ ticket_templates: 'Ticket templates: New hire' });
  });
});
