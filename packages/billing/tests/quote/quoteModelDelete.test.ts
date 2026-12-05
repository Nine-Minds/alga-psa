import { describe, expect, it, vi } from 'vitest';

const { deleteCalls, quoteRow, reinstate } = vi.hoisted(() => ({
  deleteCalls: [] as Array<{ table: string; where: Record<string, unknown> }>,
  quoteRow: { current: undefined as Record<string, unknown> | undefined },
  reinstate: vi.fn(async () => null),
}));

vi.mock('../../src/services/quoteRevisionDiscard', () => ({
  reinstateVersionSupersededBy: reinstate,
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (_conn: unknown, _tenant: string) => ({
    table: (table: string) => ({
      select: () => ({
        where: () => ({ first: async () => quoteRow.current }),
      }),
      where: (where: Record<string, unknown>) => ({
        del: async () => {
          deleteCalls.push({ table, where });
          return 1;
        },
      }),
    }),
  }),
}));

vi.mock('@alga-psa/core/server', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteEntityWithValidation: async (
    _entityType: string,
    _entityId: string,
    _knex: unknown,
    tenant: string,
    performDelete: (trx: unknown, tenant: string) => Promise<void>
  ) => {
    await performDelete({}, tenant);
    return { canDelete: true, dependencies: [], alternatives: [], deleted: true };
  },
}));

import Quote from '../../src/models/quote';

describe('Quote.delete', () => {
  it('deletes quote_activities and quote_access_links explicitly before the quote row', async () => {
    const result = await Quote.delete({} as never, 'tenant-1', 'quote-1');

    expect(result).toMatchObject({ deleted: true });
    expect(deleteCalls).toEqual([
      { table: 'quote_activities', where: { quote_id: 'quote-1' } },
      { table: 'quote_access_links', where: { quote_id: 'quote-1' } },
      { table: 'quotes', where: { quote_id: 'quote-1' } },
    ]);
    expect(reinstate).not.toHaveBeenCalled();
  });

  it('reinstates the superseded version when the deleted draft is a revision', async () => {
    const revision = { quote_id: 'quote-2', version: 2, parent_quote_id: 'quote-1' };
    quoteRow.current = revision;

    await Quote.delete({} as never, 'tenant-1', 'quote-2', 'user-1');

    expect(reinstate).toHaveBeenCalledWith({}, 'tenant-1', revision, 'user-1');
  });
});
