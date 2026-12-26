import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ validate: vi.fn() }));

vi.mock('@alga-psa/jobs/lib/migrations/apply/ticketBoardConfiguration', () => ({
  validateTicketBoardConfiguration: mocks.validate,
}));

import { ApplierContext } from '@/lib/migrations/appliers/context';

/**
 * The ticket applier re-checks the board values each record resolved to, so a
 * stale configuration can never write a cross-board ticket. Preflight already
 * validated the operator's selections and every record in a run resolves to
 * one of a few combinations, so the check is per combination, not per ticket:
 * a 20k-ticket import must not issue 80k board queries.
 */
describe('ApplierContext.boardSelectionErrors', () => {
  const trx = {} as never;
  const selection = {
    boardId: 'board-1', defaultRequesterClientId: 'client-1', statusMapping: {}, priorityMapping: {},
    defaultStatusId: 'status-1', defaultPriorityId: 'priority-1', defaultCategoryId: null, defaultSubcategoryId: null,
  };
  const context = () => new ApplierContext('tenant-mc5', 'job-1', 1, 'user-1', {} as never, {} as never);

  beforeEach(() => {
    mocks.validate.mockReset();
    mocks.validate.mockResolvedValue([]);
  });

  it('validates each distinct combination once per run', async () => {
    const ctx = context();
    for (let record = 0; record < 5; record += 1) {
      expect(await ctx.boardSelectionErrors(trx, selection)).toEqual([]);
    }
    expect(mocks.validate).toHaveBeenCalledTimes(1);
    expect(mocks.validate).toHaveBeenCalledWith(trx, 'tenant-mc5', selection);

    await ctx.boardSelectionErrors(trx, { ...selection, defaultStatusId: 'status-2' });
    await ctx.boardSelectionErrors(trx, { ...selection, defaultCategoryId: 'category-1' });
    await ctx.boardSelectionErrors(trx, { ...selection, defaultStatusId: 'status-2' });
    expect(mocks.validate).toHaveBeenCalledTimes(3);
  });

  it('keeps refusing an invalid combination, and never caches it across runs', async () => {
    mocks.validate.mockResolvedValue(['BOARD_STATUS_INVALID']);
    const ctx = context();
    expect(await ctx.boardSelectionErrors(trx, selection)).toEqual(['BOARD_STATUS_INVALID']);
    expect(await ctx.boardSelectionErrors(trx, selection)).toEqual(['BOARD_STATUS_INVALID']);
    expect(mocks.validate).toHaveBeenCalledTimes(1);

    expect(await context().boardSelectionErrors(trx, selection)).toEqual(['BOARD_STATUS_INVALID']);
    expect(mocks.validate).toHaveBeenCalledTimes(2);
  });
});
