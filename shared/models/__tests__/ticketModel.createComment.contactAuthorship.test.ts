import { describe, expect, it, vi } from 'vitest';
import { TicketModel } from '../ticketModel';

// The model queries through the tenantDb facade now; these fakes dispatch by
// table name, so mock the facade as a passthrough — tenant scoping is the
// real facade's concern, not these tests'. tenantJoin degrades to a plain
// join call on the underlying builder.
const registerAfterCommitMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/db', () => ({
  registerAfterCommit: registerAfterCommitMock,
  tenantDb: (conn: any, _tenant: string) => ({
    table: (name: string) => conn(name),
    tenantJoin: (query: any, table: string, left: string, right: string, opts?: { type?: string }) =>
      opts?.type === 'left' ? query.leftJoin?.(table, left, right) ?? query : query.join?.(table, left, right) ?? query,
  }),
}));


function createTrxHarness(options?: {
  ticketExists?: boolean;
  contactExists?: boolean;
}) {
  const ticketExists = options?.ticketExists ?? true;
  const contactExists = options?.contactExists ?? true;

  const insertedComments: any[] = [];
  const ticketUpdates: any[] = [];

  const commentsInsert = vi.fn(async (data: any) => {
    insertedComments.push(data);
    return [data];
  });

  const ticketsWhere = vi.fn(() => ({
    first: vi.fn().mockResolvedValue(ticketExists ? { ticket_id: '11111111-1111-1111-1111-111111111111' } : null),
    update: vi.fn(async (updateData: any) => {
      ticketUpdates.push(updateData);
      return 1;
    }),
  }));

  const contactsWhere = vi.fn(() => ({
    first: vi.fn().mockResolvedValue(
      contactExists ? { contact_name_id: '22222222-2222-2222-2222-222222222222' } : null
    ),
  }));

  const threadInserts: any[] = [];

  const trx: any = vi.fn((table: string) => {
    if (table === 'ticket_comment_attachments') return { where: () => ({ orderBy: () => ({ forUpdate: async () => [] }) }) };
    if (table === 'tickets') {
      return {
        where: ticketsWhere,
        select: () => ({ where: ticketsWhere }),
      };
    }
    if (table === 'contacts') {
      return { where: contactsWhere };
    }
    if (table === 'comments') {
      return { insert: commentsInsert, where: () => ({ forUpdate: () => ({ first: async () => insertedComments.at(-1) }) }) };
    }
    // Comment threading: root comments insert a thread row; replies bump
    // reply_count via where().update().
    if (table === 'comment_threads') {
      return {
        insert: vi.fn(async (data: any) => {
          threadInserts.push(data);
          return [data];
        }),
        where: vi.fn(() => ({ update: vi.fn(async () => 1) })),
      };
    }
    // Response-state gate: no settings row means tracking defaults to enabled.
    if (table === 'tenant_settings') {
      return { select: vi.fn(() => ({ first: vi.fn(async () => undefined) })) };
    }
    throw new Error(`Unexpected table in TicketModel.createComment unit test: ${table}`);
  });

  trx.isTransaction = true;
  trx.raw = vi.fn((sql: string) => sql);

  return {
    trx,
    insertedComments,
    threadInserts,
    ticketUpdates,
  };
}

describe('TicketModel.createComment contact authorship', () => {
  const tenant = '33333333-3333-3333-3333-333333333333';
  const ticketId = '11111111-1111-1111-1111-111111111111';
  const contactId = '22222222-2222-2222-2222-222222222222';
  const userId = '44444444-4444-4444-4444-444444444444';

  it('T004: accepts author_type=contact with contact_id and no author_id', async () => {
    const { trx } = createTrxHarness();

    const result = await TicketModel.createComment(
      {
        ticket_id: ticketId,
        content: 'Contact-authored comment',
        author_type: 'contact',
        contact_id: contactId,
      },
      tenant,
      trx
    );

    expect(result.comment_id).toBeDefined();
  });

  it('T005: rejects invalid contact_id format', async () => {
    const { trx } = createTrxHarness();

    await expect(
      TicketModel.createComment(
        {
          ticket_id: ticketId,
          content: 'Invalid contact id',
          author_type: 'contact',
          contact_id: 'not-a-uuid',
        },
        tenant,
        trx
      )
    ).rejects.toThrow('Contact ID must be a valid UUID');
  });

  it('T006: rejects contact_id that does not belong to tenant', async () => {
    const { trx } = createTrxHarness({ contactExists: false });

    await expect(
      TicketModel.createComment(
        {
          ticket_id: ticketId,
          content: 'Missing contact',
          author_type: 'contact',
          contact_id: contactId,
        },
        tenant,
        trx
      )
    ).rejects.toThrow('Contact not found or does not belong to tenant');
  });

  it('T007: persists contact_id on inserted comment row', async () => {
    const { trx, insertedComments } = createTrxHarness();

    await TicketModel.createComment(
      {
        ticket_id: ticketId,
        content: 'Persist contact id',
        author_type: 'contact',
        contact_id: contactId,
      },
      tenant,
      trx
    );

    expect(insertedComments).toHaveLength(1);
    expect(insertedComments[0].contact_id).toBe(contactId);
    expect(insertedComments[0].user_id).toBeNull();
  });

  it('T008: persists both user_id and contact_id when both are provided', async () => {
    const { trx, insertedComments } = createTrxHarness();

    await TicketModel.createComment(
      {
        ticket_id: ticketId,
        content: 'Persist both author ids',
        author_type: 'contact',
        author_id: userId,
        contact_id: contactId,
      },
      tenant,
      trx
    );

    expect(insertedComments).toHaveLength(1);
    expect(insertedComments[0].user_id).toBe(userId);
    expect(insertedComments[0].contact_id).toBe(contactId);
  });

  it('T009: contact-authored public comment sets response_state=awaiting_internal', async () => {
    const { trx, ticketUpdates } = createTrxHarness();

    await TicketModel.createComment(
      {
        ticket_id: ticketId,
        content: 'Public contact reply',
        author_type: 'contact',
        contact_id: contactId,
        is_internal: false,
      },
      tenant,
      trx
    );

    expect(ticketUpdates).toContainEqual({ response_state: 'awaiting_internal' });
  });

  it('T010: contact-authored internal comment does not mutate response_state', async () => {
    const { trx, ticketUpdates } = createTrxHarness();

    await TicketModel.createComment(
      {
        ticket_id: ticketId,
        content: 'Internal contact note',
        author_type: 'contact',
        contact_id: contactId,
        is_internal: true,
      },
      tenant,
      trx
    );

    expect(ticketUpdates).toHaveLength(0);
  });

  it('an imported contact comment never mutates response_state, with or without a source date', async () => {
    // Silence belongs to the import, not to the date it managed to keep: an
    // importer whose source carries no comment dates — or whose date the model
    // refused — must not flip the ticket to awaiting-response or publish
    // TICKET_RESPONSE_STATE_CHANGED for historical traffic.
    for (const historical of [undefined, { created_at: '2024-02-10T15:04:05.000Z' }]) {
      const { trx, ticketUpdates } = createTrxHarness();

      await TicketModel.createComment(
        {
          ticket_id: ticketId,
          content: 'Imported client reply',
          author_type: 'contact',
          contact_id: contactId,
          is_internal: false,
          imported: true,
          ...(historical ? { historical } : {}),
        },
        tenant,
        trx
      );

      expect(ticketUpdates).toHaveLength(0);
    }
  });
  it('persists distinct microsecond history on comments and threads without response-state changes', async () => {
    const { trx, insertedComments, threadInserts, ticketUpdates } = createTrxHarness();
    const dates = ['2024-02-10T15:04:05.123100Z', '2024-02-10T15:04:05.123900Z'];
    for (const created_at of dates) {
      const result = await TicketModel.createComment({ ticket_id: ticketId, content: 'History',
        author_type: 'contact', contact_id: contactId, imported: true, historical: { created_at } }, tenant, trx);
      expect(result.created_at).toBe(created_at);
    }
    expect(insertedComments.map(comment => comment.created_at)).toEqual(dates);
    expect(threadInserts.map(thread => thread.created_at)).toEqual(dates);
    expect(threadInserts.map(thread => thread.last_activity_at)).toEqual(dates);
    expect(ticketUpdates).toEqual([]);
  });

});
