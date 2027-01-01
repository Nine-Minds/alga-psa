import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TICKET_1 = '00000000-0000-4000-8000-000000000001';

let currentUser: any;

const hasPermissionMock = vi.fn();
const getConnectionMock = vi.fn();
const withTransactionMock = vi.fn();

// Row the shared Comment model and publication intent read back after insert.
const storedComment = {
  comment_id: 'comment-1',
  ticket_id: TICKET_1,
  thread_id: 'thread-1',
  user_id: 'user-1',
  note: '[]',
  is_internal: false,
  publish_state: 'published',
  created_at: '2026-09-05T00:00:00.000Z',
};

function usersBuilder() {
  const builder: any = {
    select: () => builder,
    where: () => builder,
    first: async () => ({ contact_id: 'contact-1', first_name: 'Client', last_name: 'User', user_type: 'client' }),
  };
  return builder;
}

function commentsBuilder(insert: any) {
  return {
    insert,
    where: () => ({
      first: async () => storedComment,
      forUpdate: () => ({ first: async () => storedComment }),
      update: vi.fn().mockResolvedValue(1),
    }),
  };
}

// No attachment drafts are claimed in these scenarios.
function attachmentRowsBuilder() {
  const builder: any = {};
  for (const method of ['where', 'whereIn', 'orderBy', 'forUpdate', 'select']) builder[method] = () => builder;
  builder.first = async () => undefined;
  builder.then = (resolve: any, reject?: any) => Promise.resolve([]).then(resolve, reject);
  return builder;
}
const convertBlockNoteToMarkdownMock = vi.fn();
const publishEventMock = vi.fn();
const maybeReopenBundleMasterFromChildReplyMock = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  withOptionalAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/db', () => ({
  getConnection: (...args: any[]) => getConnectionMock(...args),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  registerAfterCommit: vi.fn(),
  createTenantKnex: vi.fn(),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (query: any, _table?: string, _left?: string, _right?: string, options: any = {}) => {
      const join = options?.type === 'left' ? query.leftJoin : query.join;
      return typeof join === 'function' ? join.call(query) : query;
    },
  }),
}));

vi.mock('@alga-psa/documents/lib/blocknoteUtils', () => ({
  convertBlockNoteToMarkdown: (...args: any[]) =>
    convertBlockNoteToMarkdownMock(...args),
}));

vi.mock('@alga-psa/formatting/blocknoteUtils', () => ({
  convertBlockNoteToMarkdown: (...args: any[]) =>
    convertBlockNoteToMarkdownMock(...args),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: (...args: any[]) => publishEventMock(...args),
  publishStoredWorkflowEvent: (...args: any[]) => publishEventMock(...args),
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/tickets/actions/ticketBundleUtils', () => ({
  maybeReopenBundleMasterFromChildReply: (...args: any[]) =>
    maybeReopenBundleMasterFromChildReplyMock(...args),
  revertBundlePropagationForChild: vi.fn(),
}));

vi.mock('@alga-psa/tickets/lib/liveUpdates', () => ({
  publishTicketUpdate: vi.fn().mockResolvedValue(undefined),
}));

describe('addClientTicketComment response source metadata', () => {
  // LEVERAGE: pattern warm-cold-import — the first dynamic import is billed to the first test's timeout
  beforeAll(async () => {
    await import('./client-tickets');
  }, 120_000);

  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = {
      user_id: 'user-1',
      user_type: 'client',
      email: 'client@example.com',
      tenant: 'tenant-1',
    };
    getConnectionMock.mockResolvedValue({ db: true });
    hasPermissionMock.mockResolvedValue(true);
    convertBlockNoteToMarkdownMock.mockReturnValue('markdown-content');
    publishEventMock.mockResolvedValue(undefined);
    maybeReopenBundleMasterFromChildReplyMock.mockResolvedValue(undefined);
  });

  it('T001: stores metadata.responseSource=client_portal when inserting a client comment', async () => {
    const commentsInsertMock = vi.fn((payload: any) => ({
      returning: vi.fn().mockResolvedValue([
        {
          comment_id: 'comment-1',
          ...payload,
        },
      ]),
    }));

    withTransactionMock.mockImplementation(
      async (_db: any, callback: (trx: any) => Promise<any>) => {
        const trx = Object.assign(
          (table: string) => {
            if (table === 'users') {
              return usersBuilder();
            }

            if (table === 'boards') {
              return { select: async () => [] };
            }

            // The contact is in no contact group.
            if (table === 'client_portal_visibility_group_contacts as cvgc') {
              const query: any = { join: () => query, where: () => query, select: () => query, orderBy: async () => [] };
              return query;
            }

            if (table === 'contacts') {
              return {
                where: () => ({
                  first: async () => ({
                    contact_name_id: 'contact-1',
                    client_id: 'client-1',
                  }),
                  // Nobody reports to the contact.
                  whereNotNull: () => ({ select: async () => [] }),
                }),
              };
            }

            if (table === 'tickets as t') {
              const builder: any = {
                select: vi.fn(() => builder),
                where: vi.fn(() => builder),
                modify: vi.fn((cb: (query: any) => void) => {
                  cb(builder);
                  return builder;
                }),
                first: vi.fn().mockResolvedValue({
                  ticket_id: TICKET_1,
                  board_id: 'board-1',
                  client_id: 'client-1',
                }),
              };
              return builder;
            }

            if (table === 'comment_threads') {
              return {
                insert: vi.fn().mockResolvedValue(undefined),
              };
            }

            if (table === 'comments') {
              return commentsBuilder(commentsInsertMock);
            }

            if (table === 'tickets') {
              // The shared response-state engine reads the current state, then updates it.
              return {
                select: vi.fn().mockReturnValue({
                  where: vi.fn().mockReturnValue({
                    first: vi.fn().mockResolvedValue({ response_state: null }),
                  }),
                }),
                where: vi.fn().mockReturnValue({
                  update: vi.fn().mockResolvedValue(1),
                }),
              };
            }

            if (table === 'tenant_settings') {
              // No row: response-state tracking defaults to enabled.
              return { select: vi.fn().mockReturnValue({ first: vi.fn().mockResolvedValue(undefined) }) };
            }

            if (table === 'ticket_comment_attachments') {
              return attachmentRowsBuilder();
            }

            throw new Error(`Unexpected table: ${table}`);
          },
          {
            isTransaction: true,
            raw: vi.fn().mockResolvedValue({
              rows: [{ comment_id: 'comment-1', thread_id: 'thread-1' }],
            }),
          }
        );

        return callback(trx);
      }
    );

    const { addClientTicketComment } = await import('./client-tickets');

    const result = await addClientTicketComment(
      TICKET_1,
      '[{"type":"paragraph","content":[{"type":"text","text":"Hello","styles":{}}]}]',
      false,
      false
    );

    const insertedComment = commentsInsertMock.mock.calls[0][0];
    const metadata =
      typeof insertedComment.metadata === 'string'
        ? JSON.parse(insertedComment.metadata)
        : insertedComment.metadata;

    expect(result).toBe(true);
    expect(metadata.responseSource).toBe('client_portal');
  });

  it('T019: forces is_internal=false and is_resolution=false on the comment and thread even when the caller passes true', async () => {
    const commentThreadsInsertMock = vi.fn().mockResolvedValue(undefined);
    const commentsInsertMock = vi.fn((payload: any) => ({
      returning: vi.fn().mockResolvedValue([
        {
          comment_id: 'comment-1',
          ...payload,
        },
      ]),
    }));

    withTransactionMock.mockImplementation(
      async (_db: any, callback: (trx: any) => Promise<any>) => {
        const trx = Object.assign(
          (table: string) => {
            if (table === 'users') {
              return usersBuilder();
            }

            if (table === 'boards') {
              return { select: async () => [] };
            }

            // The contact is in no contact group.
            if (table === 'client_portal_visibility_group_contacts as cvgc') {
              const query: any = { join: () => query, where: () => query, select: () => query, orderBy: async () => [] };
              return query;
            }

            if (table === 'contacts') {
              return {
                where: () => ({
                  first: async () => ({
                    contact_name_id: 'contact-1',
                    client_id: 'client-1',
                  }),
                  // Nobody reports to the contact.
                  whereNotNull: () => ({ select: async () => [] }),
                }),
              };
            }

            if (table === 'tickets as t') {
              const builder: any = {
                select: vi.fn(() => builder),
                where: vi.fn(() => builder),
                modify: vi.fn((cb: (query: any) => void) => {
                  cb(builder);
                  return builder;
                }),
                first: vi.fn().mockResolvedValue({
                  ticket_id: TICKET_1,
                  board_id: 'board-1',
                  client_id: 'client-1',
                }),
              };
              return builder;
            }

            if (table === 'comment_threads') {
              return {
                insert: commentThreadsInsertMock,
              };
            }

            if (table === 'comments') {
              return commentsBuilder(commentsInsertMock);
            }

            if (table === 'tickets') {
              // The shared response-state engine reads the current state, then updates it.
              return {
                select: vi.fn().mockReturnValue({
                  where: vi.fn().mockReturnValue({
                    first: vi.fn().mockResolvedValue({ response_state: null }),
                  }),
                }),
                where: vi.fn().mockReturnValue({
                  update: vi.fn().mockResolvedValue(1),
                }),
              };
            }

            if (table === 'tenant_settings') {
              // No row: response-state tracking defaults to enabled.
              return { select: vi.fn().mockReturnValue({ first: vi.fn().mockResolvedValue(undefined) }) };
            }

            if (table === 'ticket_comment_attachments') {
              return attachmentRowsBuilder();
            }

            throw new Error(`Unexpected table: ${table}`);
          },
          {
            isTransaction: true,
            raw: vi.fn().mockResolvedValue({
              rows: [{ comment_id: 'comment-1', thread_id: 'thread-1' }],
            }),
          }
        );

        return callback(trx);
      }
    );

    const { addClientTicketComment } = await import('./client-tickets');

    const result = await addClientTicketComment(
      TICKET_1,
      '[{"type":"paragraph","content":[{"type":"text","text":"Hello","styles":{}}]}]',
      true,
      true
    );

    expect(result).toBe(true);
    expect(commentThreadsInsertMock.mock.calls[0][0].is_internal).toBe(false);
    expect(commentsInsertMock.mock.calls[0][0].is_internal).toBe(false);
    // Resolution marking is MSP-only: a caller-supplied true is dropped.
    expect(commentsInsertMock.mock.calls[0][0].is_resolution).toBe(false);
  });

  it('T020: updateClientTicketComment only persists the note body, ignoring caller-supplied fields', async () => {
    const commentsUpdateMock = vi.fn().mockResolvedValue(1);
    const commentId = '00000000-0000-4000-8000-000000000011';
    const lockBuilder = (row: unknown) => {
      const builder: any = {};
      for (const method of ['where', 'whereNull', 'whereRaw', 'join', 'leftJoin', 'orderBy', 'forUpdate', 'forNoKeyUpdate', 'forKeyShare', 'noWait', 'modify']) {
        builder[method] = () => builder;
      }
      builder.first = async () => row;
      builder.select = async () => row;
      return builder;
    };

    withTransactionMock.mockImplementation(
      async (_db: any, callback: (trx: any) => Promise<any>) => {
        const trx = Object.assign(
          (table: string) => {
            if (table === 'users') {
              return usersBuilder();
            }

            if (table === 'boards') {
              return { select: async () => [] };
            }

            // The contact is in no contact group.
            if (table === 'client_portal_visibility_group_contacts as cvgc') {
              const query: any = { join: () => query, where: () => query, select: () => query, orderBy: async () => [] };
              return query;
            }

            if (table === 'contacts') {
              return {
                where: () => ({
                  first: async () => ({
                    contact_name_id: 'contact-1',
                    client_id: 'client-1',
                  }),
                  // Nobody reports to the contact.
                  whereNotNull: () => ({ select: async () => [] }),
                }),
              };
            }

            if (table === 'tickets as t') {
              const builder: any = {
                select: vi.fn(() => builder),
                where: vi.fn(() => builder),
                modify: vi.fn((cb: (query: any) => void) => {
                  cb(builder);
                  return builder;
                }),
                first: vi.fn().mockResolvedValue({
                  ticket_id: TICKET_1,
                  board_id: 'board-1',
                  client_id: 'client-1',
                }),
              };
              return builder;
            }

            // The comment gate: thread lookup, thread and comment locks, then the visibility decision.
            if (table === 'tickets') {
              return lockBuilder({ ticket_id: TICKET_1 });
            }

            if (table === 'comment_threads') {
              return lockBuilder({ root_comment_id: 'comment-root' });
            }

            if (table === 'comments as c') {
              return lockBuilder({ comment_id: commentId, ticket_id: TICKET_1, user_id: 'user-1' });
            }

            if (table === 'comments') {
              return {
                whereIn: () => lockBuilder([]),
                where: vi.fn(() => ({
                  first: async () => ({ ticket_id: TICKET_1, thread_id: 'thread-1' }),
                  update: commentsUpdateMock,
                  forUpdate: () => ({ first: async () => storedComment }),
                })),
              };
            }

            if (table === 'ticket_comment_attachments') {
              return attachmentRowsBuilder();
            }

            throw new Error(`Unexpected table: ${table}`);
          },
          {
            isTransaction: true,
            raw: vi.fn().mockResolvedValue({ rows: [] }),
            transaction: async (run: (savepoint: any) => Promise<any>) => run(trx),
          }
        );

        return callback(trx);
      }
    );

    const { updateClientTicketComment } = await import('./client-tickets');

    const result = await updateClientTicketComment(commentId, {
      note: '[{"type":"paragraph","content":[{"type":"text","text":"Edited","styles":{}}]}]',
      ticket_id: 'ticket-evil',
      user_id: 'internal-user-1',
      author_type: 'internal',
      is_internal: true,
      is_resolution: true,
    } as any);

    expect(result).toBeUndefined();
    const persisted = commentsUpdateMock.mock.calls[0][0];
    expect(persisted.note).toContain('Edited');
    expect(persisted.markdown_content).toBe('markdown-content');
    expect(persisted.updated_at).toEqual(expect.any(String));
    expect(persisted).not.toHaveProperty('ticket_id');
    expect(persisted).not.toHaveProperty('user_id');
    expect(persisted).not.toHaveProperty('author_type');
    expect(persisted).not.toHaveProperty('is_internal');
    expect(persisted).not.toHaveProperty('is_resolution');
  });
});
