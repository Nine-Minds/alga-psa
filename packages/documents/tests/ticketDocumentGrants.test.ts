import { describe, expect, it, vi } from 'vitest';
import { resolveTicketDocumentGrants } from '../src/lib/ticketDocumentGrants';

const bools = [false, true];
const cases = bools.flatMap((document) => bools.flatMap((attachment) =>
  bools.map((ticket) => ({ document, attachment, ticket }))));

describe('resolveTicketDocumentGrants', () => {
  it.each(cases)('document=$document attachment=$attachment ticket=$ticket', async ({ document, attachment, ticket }) => {
    await expect(resolveTicketDocumentGrants(async () => [document, attachment, ticket], 'create'))
      .resolves.toEqual({ general: document, scoped: attachment && ticket });
  });

  it.each([
    { action: 'create' as const, ticketAction: 'update' },
    { action: 'read' as const, ticketAction: 'read' },
  ])('$action asks for ticket:$ticketAction', async ({ action, ticketAction }) => {
    const resolve = vi.fn(async () => [false, false, false]);
    await resolveTicketDocumentGrants(resolve, action);
    expect(resolve).toHaveBeenCalledWith([
      { resource: 'document', action },
      { resource: 'ticket_attachment', action },
      { resource: 'ticket', action: ticketAction },
    ]);
  });
});
