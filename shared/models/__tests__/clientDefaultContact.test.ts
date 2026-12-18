import { beforeEach, describe, expect, it, vi } from 'vitest';

const assertContactGroupBelongsToClientMock = vi.fn();

vi.mock('../contactGroups', () => ({
  assertContactGroupBelongsToClient: (...args: unknown[]) => assertContactGroupBelongsToClientMock(...args),
}));

import { applyClientDefaultContactProperties } from '../clientDefaultContact';

const trx = {} as never;

describe('applyClientDefaultContactProperties', () => {
  beforeEach(() => {
    assertContactGroupBelongsToClientMock.mockReset();
    assertContactGroupBelongsToClientMock.mockResolvedValue(undefined);
  });

  it('clears the default contact when a default group is set and checks the group belongs to the client', async () => {
    const merged = { primary_contact_id: 'contact-1', primary_contact_name: 'Dorothy', primary_contact_group_id: 'group-1' };
    await applyClientDefaultContactProperties(trx, 'tenant-1', 'client-1', { primary_contact_group_id: 'group-1' }, merged);

    expect(merged).toEqual({ primary_contact_id: '', primary_contact_name: '', primary_contact_group_id: 'group-1' });
    expect(assertContactGroupBelongsToClientMock).toHaveBeenCalledWith(trx, 'tenant-1', 'group-1', 'client-1');
  });

  it('clears the default group when a default contact is set', async () => {
    const merged = { primary_contact_id: 'contact-1', primary_contact_group_id: 'group-1' };
    await applyClientDefaultContactProperties(trx, 'tenant-1', 'client-1', { primary_contact_id: 'contact-1' }, merged);

    expect(merged.primary_contact_group_id).toBe('');
    expect(assertContactGroupBelongsToClientMock).not.toHaveBeenCalled();
  });

  it('rejects a write that sets both a default contact and a default group', async () => {
    const incoming = { primary_contact_id: 'contact-1', primary_contact_group_id: 'group-1' };
    await expect(
      applyClientDefaultContactProperties(trx, 'tenant-1', 'client-1', incoming, { ...incoming }),
    ).rejects.toThrow(/mutually exclusive/);
  });

  it("rejects a default group of another client", async () => {
    assertContactGroupBelongsToClientMock.mockRejectedValue(
      new Error('Invalid contact group: Group does not belong to the selected client'),
    );
    await expect(
      applyClientDefaultContactProperties(
        trx, 'tenant-1', 'client-1', { primary_contact_group_id: 'group-x' }, { primary_contact_group_id: 'group-x' },
      ),
    ).rejects.toThrow(/does not belong/);
  });

  it('ignores writes that do not touch the default contact', async () => {
    const merged = { primary_contact_id: 'contact-1', primary_contact_group_id: 'group-1', industry: 'IT' };
    await applyClientDefaultContactProperties(trx, 'tenant-1', 'client-1', { industry: 'IT' }, merged);

    expect(merged.primary_contact_group_id).toBe('group-1');
    expect(assertContactGroupBelongsToClientMock).not.toHaveBeenCalled();
  });
});
