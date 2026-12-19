import { describe, expect, it, vi } from 'vitest';

import { TicketService } from '../../../lib/api/services/TicketService';

function createDocumentsBuilder(rows: unknown[]) {
  const builder = {
    join: vi.fn(() => builder),
    leftJoin: vi.fn(() => builder),
    where: vi.fn(() => builder),
    whereNotExists: vi.fn(() => builder),
    select: vi.fn(() => builder),
    orderBy: vi.fn().mockResolvedValue(rows),
  };

  return builder;
}

// No client has been merged into another.
function createMergedClientsBuilder() {
  const builder = {
    where: vi.fn(() => builder),
    whereNotNull: vi.fn(() => builder),
    select: vi.fn().mockResolvedValue([]),
  };
  return builder;
}

function createDocumentLookup<T>(find: (documentId: string | undefined) => T) {
  let documentId: string | undefined;
  const builder = {
    where: vi.fn((criteria: string | { document_id: string }) => {
      if (typeof criteria === 'object') documentId = criteria.document_id;
      return builder;
    }),
    first: vi.fn(async () => find(documentId)),
  };
  return builder;
}

describe('TicketService.getTicketDocuments', () => {
  const ticketId = '123e4567-e89b-12d3-a456-426614174000';
  const context = {
    tenant: 'tenant-1',
    userId: 'user-1',
    user: { user_type: 'internal' },
  } as any;

  it.each([
    { scenario: 'returns standalone ticket documents', includeRemovedDraft: false },
    { scenario: 'excludes removed project task comment drafts from the ticket document list', includeRemovedDraft: true },
  ])('T010: $scenario', async ({ includeRemovedDraft }) => {
    const service = new TicketService();
    const rows = [
      {
        document_id: 'doc-1',
        document_name: 'report.pdf',
        file_id: 'file-1',
        type_name: 'PDF',
        type_icon: 'file-text',
      },
    ];
    const removedDraft = { document_id: 'removed-draft', document_name: 'removed.png' };

    const knex = Object.assign(vi.fn((table: string) => {
      if (table === 'documents as d') {
        return createDocumentsBuilder(includeRemovedDraft ? [...rows, removedDraft] : rows);
      }

      if (table === 'comment_attachment_drafts') {
        return createDocumentLookup(documentId => documentId === removedDraft.document_id
          ? { entity_type: 'project_task', state: 'removed' }
          : undefined);
      }

      if (table === 'ticket_comment_attachments') {
        // Standalone ticket documents have no lifecycle row and keep their original policy.
        return createDocumentLookup(() => undefined);
      }

      if (table === 'users') {
        // An MSP staff reader: no comment that owns the document is hidden from them.
        return createDocumentLookup(() => ({ document_visible: true }));
      }

      if (table === 'clients') return createMergedClientsBuilder();

      throw new Error(`Unexpected table ${table}`);
    }), {
      raw: vi.fn((value: string) => value),
    }) as any;

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });

    await expect(service.getTicketDocuments(ticketId, context)).resolves.toEqual(rows);
  });

  it('T011: returns an empty array when a ticket has no documents', async () => {
    const service = new TicketService();
    const knex = Object.assign(vi.fn((table: string) => {
      if (table === 'documents as d') {
        return createDocumentsBuilder([]);
      }

      if (table === 'clients') return createMergedClientsBuilder();

      throw new Error(`Unexpected table ${table}`);
    }), {
      raw: vi.fn((value: string) => value),
    }) as any;

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });

    await expect(service.getTicketDocuments(ticketId, context)).resolves.toEqual([]);
  });
});
