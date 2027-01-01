import { describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';

const mocks = vi.hoisted(() => ({ withTransaction: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn(), withTransaction: mocks.withTransaction }));
vi.mock('../models/priority', () => ({ default: { getAll: vi.fn() } }));

import { loadBoards, loadBoardsOrThrow } from './referenceListQueries';

const db = {} as Knex;

describe('board list body', () => {
  it('getAllBoards keeps its behaviour: a failed query is an empty list', async () => {
    mocks.withTransaction.mockRejectedValueOnce(new Error('db down'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(loadBoards(db, 't1', true)).resolves.toEqual([]);
    quiet.mockRestore();
  });

  it('the batch body throws instead, so the loader can report an error for the key', async () => {
    mocks.withTransaction.mockRejectedValueOnce(new Error('db down'));
    await expect(loadBoardsOrThrow(db, 't1', true)).rejects.toThrow('db down');
  });
});
