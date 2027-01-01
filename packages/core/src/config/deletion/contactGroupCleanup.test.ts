import type { Knex } from 'knex';
import { describe, expect, it } from 'vitest';
import { isContactGroupInUse, removeContactGroup, type ContactGroupUsage } from './contactGroupCleanup';

type Row = Record<string, any>;

/** Records every write in order; reads answer from `rows`. */
function recordingTrx(rows: Record<string, Row[]>) {
  const writes: Array<[verb: string, table: string, payload?: Row]> = [];
  const trx = ((table: string) => {
    const builder: any = {
      where: () => builder, whereNotIn: () => builder, orderBy: () => builder, forUpdate: () => builder,
      select: () => builder,
      first: async () => rows[table]?.[0],
      update: (payload: Row) => {
        writes.push(['update', table, payload]);
        return table === 'tickets' ? Promise.resolve(rows.tickets?.length ?? 0) : builder;
      },
      delete: () => { writes.push(['delete', table]); return builder; },
      returning: () => builder,
      then: (resolve: (value: Row[]) => unknown) => Promise.resolve(rows[table] ?? []).then(resolve),
    };
    return builder;
  }) as unknown as Knex.Transaction;
  return { trx, writes };
}

const audience = { join: 'or', clauses: [{ path: 'contact.group.id', operator: 'in', value: ['g1'] }] };

describe('removeContactGroup', () => {
  it('clears members, audiences and tickets before the boards and the group, and reports what it touched', async () => {
    const { trx, writes } = recordingTrx({
      client_portal_visibility_groups: [{ group_id: 'g1', is_client_default: true }],
      client_portal_visibility_group_contacts: [{ contact_name_id: 'c1' }, { contact_name_id: 'c2' }],
      service_request_definitions: [{ definition_id: 'd1', name: 'Laptop', audience }],
      tickets: [{ ticket_id: 'open' }, { ticket_id: 'closed' }],
    });

    await expect(removeContactGroup(trx, { tenant: 't', groupId: 'g1' })).resolves.toEqual({
      contactIds: ['c1', 'c2'],
      serviceRequestDefinitionIds: ['d1'],
      clearedTicketCount: 2,
      wasClientDefault: true,
    });

    expect(writes.map(([verb, table]) => `${verb} ${table}`)).toEqual([
      'delete client_portal_visibility_group_contacts',
      'update service_request_definitions',
      'delete tag_references',
      'update tickets',
      'delete client_portal_visibility_group_boards',
      'delete client_portal_visibility_groups',
    ]);
    expect(writes[3][2]).toEqual({ contact_group_id: null });
    expect(JSON.parse(writes[1][2]!.audience)).toEqual({ join: 'or', clauses: [] });
  });

  it('does nothing for a group that is already gone', async () => {
    const { trx, writes } = recordingTrx({});
    await expect(removeContactGroup(trx, { tenant: 't', groupId: 'g1' })).resolves.toBeNull();
    expect(writes).toEqual([]);
  });
});

describe('isContactGroupInUse', () => {
  const unused: ContactGroupUsage = {
    limitsPortalVisibility: false, serviceRequestScope: 'contact', members: [], hiddenMemberCount: 0,
    serviceRequests: [], ticketCount: 0, isClientDefault: false,
  };

  it('asks before deleting a default group that nothing else uses', () => {
    expect(isContactGroupInUse(unused)).toBe(false);
    expect(isContactGroupInUse({ ...unused, isClientDefault: true })).toBe(true);
    expect(isContactGroupInUse({ ...unused, ticketCount: 1 })).toBe(true);
  });
});
