import { beforeEach, describe, expect, it, vi } from 'vitest';

const existingRows: Array<{ contact_name_id: string; added_at: string; added_by: string | null }> = [];
const deleteMock = vi.fn();
const insertMock = vi.fn();

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => ({
      where: () => ({
        select: async () => existingRows,
        delete: async () => deleteMock(),
      }),
      insert: async (rows: unknown) => insertMock(rows),
    }),
  }),
}));

import { replaceContactGroupMembers } from '../contactGroups';

const trx = {} as never;

describe('replaceContactGroupMembers', () => {
  beforeEach(() => {
    existingRows.length = 0;
    deleteMock.mockReset();
    insertMock.mockReset();
  });

  it('writes positions in the requested order and keeps existing members\' join stamps', async () => {
    existingRows.push(
      { contact_name_id: 'a', added_at: '2026-01-01T00:00:00Z', added_by: 'user-old' },
      { contact_name_id: 'b', added_at: '2026-02-01T00:00:00Z', added_by: null },
    );

    await replaceContactGroupMembers(trx, 'tenant-1', 'group-1', ['b', 'c', 'a'], 'user-new');

    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(insertMock).toHaveBeenCalledWith([
      { tenant: 'tenant-1', group_id: 'group-1', contact_name_id: 'b', position: 0, added_by: null, added_at: '2026-02-01T00:00:00Z' },
      { tenant: 'tenant-1', group_id: 'group-1', contact_name_id: 'c', position: 1, added_by: 'user-new' },
      { tenant: 'tenant-1', group_id: 'group-1', contact_name_id: 'a', position: 2, added_by: 'user-old', added_at: '2026-01-01T00:00:00Z' },
    ]);
  });

  it('clears the group without inserting when no members remain', async () => {
    existingRows.push({ contact_name_id: 'a', added_at: '2026-01-01T00:00:00Z', added_by: null });

    await replaceContactGroupMembers(trx, 'tenant-1', 'group-1', [], 'user-new');

    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(insertMock).not.toHaveBeenCalled();
  });
});
