/**
 * BoardService must not let a direct caller mass-assign tenant/board_id, and must hand the board
 * itself to the one lifecycle the settings actions use, so an API board is built the same way
 * (ee/plans/2026-11-21-itil-remediation, F104). Releasing the previous default board moved into
 * that lifecycle with the rest of the create; it is covered by
 * `src/test/integration/itilBoardLifecycle.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const lifecycle = vi.hoisted(() => ({
  createBoardCore: vi.fn(async () => ({ board_id: 'b1' })),
  updateBoardCore: vi.fn(async () => ({ board_id: 'b1' })),
  deleteBoardCore: vi.fn(async () => ({ success: true })),
}));

vi.mock('server/src/lib/eventBus/publishers', () => ({ publishEvent: vi.fn(async () => {}) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(async () => {}) }));
// The refusal test and the service both use the real predicate and the real error class, so the
// status a refusal gets cannot drift from the shape the lifecycle throws.
vi.mock('@alga-psa/tickets/services/boardLifecycle', async () => {
  const { isBoardLifecycleError } = await import('@alga-psa/shared/lib/tickets/boardCreateCore');
  return { ...lifecycle, isBoardLifecycleError };
});

const { BoardLifecycleError, boardNotFoundError } = await import(
  '@alga-psa/shared/lib/tickets/boardCreateCore'
);

const { BoardService } = await import('@/lib/api/services/BoardService');

function harness() {
  const svc: any = new BoardService();
  svc.mutationTransaction = async (_c: unknown, work: any) => work({ trx: true }, 't1');
  svc.getKnex = async () => ({ knex: { root: true }, tenant: 't1' });
  return { svc };
}
const ctx: any = { tenant: 't1', userId: 'u1' };

describe('BoardService writable projection', () => {
  beforeEach(() => {
    lifecycle.createBoardCore.mockClear();
    lifecycle.updateBoardCore.mockClear();
    lifecycle.deleteBoardCore.mockClear();
  });

  it.each([['tenant', { tenant: 'other' }], ['board_id', { board_id: 'x' }], ['made-up', { nope: 1 }]])(
    'rejects %s on create and update before any write',
    async (_l, extra) => {
      const { svc } = harness();
      await expect(svc.create({ board_name: 'X', ...extra }, ctx)).rejects.toThrow('Invalid board input');
      await expect(svc.update('b1', { board_name: 'X', ...extra }, ctx)).rejects.toThrow('Invalid board input');
      expect(lifecycle.createBoardCore).not.toHaveBeenCalled();
      expect(lifecycle.updateBoardCore).not.toHaveBeenCalled();
    }
  );

  it('hands a create to the board lifecycle with the projection and the caller', async () => {
    const { svc } = harness();
    await svc.create({ board_name: 'X', is_default: true }, ctx);
    expect(lifecycle.createBoardCore).toHaveBeenCalledWith(
      { trx: true },
      't1',
      { userId: 'u1' },
      { board_name: 'X', is_default: true }
    );
  });

  it('hands an update and a delete to the board lifecycle', async () => {
    const { svc } = harness();
    await svc.update('b1', { is_default: true }, ctx);
    expect(lifecycle.updateBoardCore).toHaveBeenCalledWith({ trx: true }, 't1', { userId: 'u1' }, 'b1', {
      is_default: true,
    });

    await svc.delete('b1', ctx);
    expect(lifecycle.deleteBoardCore).toHaveBeenCalledWith(
      { db: { root: true }, trx: { trx: true } },
      't1',
      { userId: 'u1' },
      'b1',
      // An API caller cannot answer the last-ITIL-board prompt, so REST confirms it itself and
      // leaves the tenant's ITIL priorities alone (F112).
      { force: true, cleanupItil: false, confirmLastItilBoard: true }
    );
  });

  it('T314: an update carries a stored default priority to the lifecycle unchanged', async () => {
    const { svc } = harness();
    // `PUT /api/v1/boards/{id}` renaming a board whose stored default is of the other family: the
    // projection passes the value through, so the lifecycle sees "unchanged" and does not re-check
    // it (R5/D3). The rule itself is covered by the board lifecycle integration suite.
    await svc.update('b1', { board_name: 'Renamed', default_priority_id: 'priority-own-1' }, ctx);
    expect(lifecycle.updateBoardCore).toHaveBeenCalledWith({ trx: true }, 't1', { userId: 'u1' }, 'b1', {
      board_name: 'Renamed',
      default_priority_id: 'priority-own-1',
    });
  });

  it('answers a refused board shape with a validation error, not a server fault', async () => {
    const { svc } = harness();
    const refusal = Object.assign(new Error('mixed kinds'), { code: 'BOARD_LIFECYCLE_REFUSED' });
    lifecycle.createBoardCore.mockRejectedValueOnce(refusal);
    await expect(svc.create({ board_name: 'X' }, ctx)).rejects.toMatchObject({ statusCode: 400 });
  });

  // A refusal the caller can act on keeps its own status: the board the caller named is not this
  // tenant's (the 404 the published contract promises), or the shape is wrong (400). Neither is a
  // 500 hiding the reason behind "An unexpected error occurred".
  it.each([
    ['a board this tenant does not have', () => boardNotFoundError(), 404, 'NOT_FOUND'],
    [
      'a shape the board rules refuse',
      () => new BoardLifecycleError('A board uses one kind of categories and priorities.'),
      400,
      'VALIDATION_ERROR',
    ],
  ])('answers %s with its own status on create and on update', async (_label, make, statusCode, code) => {
    const { svc } = harness();
    const refusal = make();
    lifecycle.createBoardCore.mockRejectedValueOnce(refusal);
    await expect(svc.create({ board_name: 'X' }, ctx)).rejects.toMatchObject({
      statusCode,
      code,
      message: refusal.message,
    });
    lifecycle.updateBoardCore.mockRejectedValueOnce(refusal);
    await expect(svc.update('b1', { board_name: 'X' }, ctx)).rejects.toMatchObject({
      statusCode,
      code,
      message: refusal.message,
    });
  });

  it('leaves a fault alone, and answers a bad payload with a 400', async () => {
    const { svc } = harness();
    const fault = new Error('connection terminated unexpectedly');
    lifecycle.updateBoardCore.mockRejectedValueOnce(fault);
    await expect(svc.update('b1', { board_name: 'X' }, ctx)).rejects.toBe(fault);
    await expect(svc.update('b1', { nope: 1 }, ctx)).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  });
});
