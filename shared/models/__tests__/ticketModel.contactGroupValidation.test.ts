/**
 * Contact-group business rule: a ticket may only carry a contact group that
 * belongs to its own client, on both the create and the update funnel.
 */
import { describe, expect, it, vi } from 'vitest';
import { TicketModel } from '../ticketModel';

// The model queries through the tenantDb facade; mock it as a passthrough that
// answers only the tables these business-rule checks read.
vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, _tenant: string) => ({
    table: (name: string) => conn(name),
    tenantJoin: (query: any) => query,
  }),
}));

const GROUP_ID = '123e4567-e89b-12d3-a456-426614174009';
const CLIENT_ID = '123e4567-e89b-12d3-a456-426614174001';
const OTHER_CLIENT_ID = '123e4567-e89b-12d3-a456-426614174002';

function createTrx(groupRow: Record<string, unknown> | null) {
  const trx: any = vi.fn((table: string) => {
    if (table !== 'contact_groups') {
      throw new Error(`Unexpected table in contact-group validation test: ${table}`);
    }
    const builder: any = {
      where(criteria: Record<string, unknown>) {
        const matches = groupRow
          && Object.entries(criteria).every(([key, value]) => groupRow[key] === value);
        return {
          ...builder,
          first: vi.fn(async () => (matches ? groupRow : null)),
        };
      },
    };
    return builder;
  });
  return trx;
}

describe('TicketModel contact-group business rule', () => {
  it('accepts a group owned by the ticket client on create', async () => {
    const trx = createTrx({ group_id: GROUP_ID, client_id: CLIENT_ID });
    const result = await TicketModel.validateBusinessRules(
      { title: 'T', contact_group_id: GROUP_ID, client_id: CLIENT_ID },
      'tenant-1',
      trx,
    );
    expect(result.valid).toBe(true);
  });

  it('refuses a group owned by another client on create', async () => {
    const trx = createTrx({ group_id: GROUP_ID, client_id: OTHER_CLIENT_ID });
    const result = await TicketModel.validateBusinessRules(
      { title: 'T', contact_group_id: GROUP_ID, client_id: CLIENT_ID },
      'tenant-1',
      trx,
    );
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Invalid contact group: Group does not belong to the selected client');
  });

  it('validateContactGroupBelongsToClient passes only on an exact client match', async () => {
    const ok = await TicketModel.validateContactGroupBelongsToClient(
      GROUP_ID, CLIENT_ID, 'tenant-1', createTrx({ group_id: GROUP_ID, client_id: CLIENT_ID }),
    );
    expect(ok.valid).toBe(true);

    const missing = await TicketModel.validateContactGroupBelongsToClient(
      GROUP_ID, CLIENT_ID, 'tenant-1', createTrx(null),
    );
    expect(missing.valid).toBe(false);
    expect(missing.error).toContain('Invalid contact group');
  });
});
