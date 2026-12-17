import { describe, expect, it, vi, beforeEach } from 'vitest';

const resolveActiveContactGroupRecipients = vi.fn();

vi.mock('@shared/models/contactGroups', () => ({
  resolveActiveContactGroupRecipients: (...args: unknown[]) => resolveActiveContactGroupRecipients(...args),
}));

vi.mock('../../../lib/notifications/sendEventEmail', () => ({
  sendEventEmail: vi.fn(),
  resolveEventEmailLocale: vi.fn(),
}));

import { ticketEmailSubscriberTestHarness } from '../../../lib/eventBus/subscribers/ticketEmailSubscriber';

const { sendContactGroupEmailCopies } = ticketEmailSubscriberTestHarness;

const GROUP_ID = '9b0dd87e-2f1d-4c6a-9a3e-5d1f2a3b3c01';
const CLIENT_ID = 'f1a2b3c4-d4e5-4f60-8a7b-8c8d9e0f1a2b';

function baseParams(): any {
  return {
    tenantId: 'tenant-1',
    entityType: 'ticket' as const,
    entityId: 'ticket-1',
    subject: 'Ticket Closed: Printer offline',
    template: 'ticket-closed',
    context: { ticket: { title: 'Printer offline' } },
    recipientClientId: CLIENT_ID,
  };
}

describe('ticket email contact-group fanout', () => {
  beforeEach(() => {
    resolveActiveContactGroupRecipients.mockReset();
  });

  it('sends one client-addressed copy per active member with the contact id and client locale anchor', async () => {
    resolveActiveContactGroupRecipients.mockResolvedValue([
      { contact_name_id: 'contact-a', full_name: 'Ada', email: 'ada@example.com' },
      { contact_name_id: 'contact-b', full_name: 'Ben', email: 'ben@example.com' },
    ]);
    const sendIfUnique = vi.fn(async () => undefined);

    await sendContactGroupEmailCopies(sendIfUnique, {} as any, 'tenant-1',
      { contact_group_id: GROUP_ID, ticket_id: 'ticket-1' }, 'Ticket Closed', baseParams() as any);

    expect(resolveActiveContactGroupRecipients).toHaveBeenCalledWith({}, 'tenant-1', GROUP_ID);
    expect(sendIfUnique).toHaveBeenCalledTimes(2);
    const [first, second] = sendIfUnique.mock.calls.map((call) => call[0]);
    expect(first).toMatchObject({
      to: 'ada@example.com',
      contactId: 'contact-a',
      addressedAs: 'client',
      template: 'ticket-closed',
      recipientClientId: CLIENT_ID,
    });
    expect(second).toMatchObject({ to: 'ben@example.com', contactId: 'contact-b' });
    expect(sendIfUnique.mock.calls.map((call) => call[1])).toEqual(['Ticket Closed', 'Ticket Closed']);
  });

  it('sends nothing when the ticket carries no contact group', async () => {
    const sendIfUnique = vi.fn(async () => undefined);

    await sendContactGroupEmailCopies(sendIfUnique, {} as any, 'tenant-1',
      { contact_group_id: null }, 'Ticket Closed', baseParams());

    expect(resolveActiveContactGroupRecipients).not.toHaveBeenCalled();
    expect(sendIfUnique).not.toHaveBeenCalled();
  });

  it('keeps the base notification safe when group resolution fails', async () => {
    resolveActiveContactGroupRecipients.mockRejectedValue(new Error('db down'));
    const sendIfUnique = vi.fn(async () => undefined);

    await expect(
      sendContactGroupEmailCopies(sendIfUnique, {} as any, 'tenant-1',
        { contact_group_id: GROUP_ID, ticket_id: 'ticket-1' }, 'Ticket Closed', baseParams()),
    ).resolves.toBeUndefined();

    expect(sendIfUnique).not.toHaveBeenCalled();
  });

  it('defers dedupe to sendIfUnique so the requester in the group is dropped there', async () => {
    resolveActiveContactGroupRecipients.mockResolvedValue([
      { contact_name_id: 'contact-primary', full_name: 'Ada', email: 'ada@example.com' },
    ]);
    // Mirror the handler: the primary send already claimed ada@example.com.
    const sent = new Set<string>(['ada@example.com']);
    const sendIfUnique = vi.fn(async (params: { to: string }) => {
      if (sent.has(params.to.toLowerCase())) return false;
      sent.add(params.to.toLowerCase());
      return true;
    });

    await sendContactGroupEmailCopies(sendIfUnique, {} as any, 'tenant-1',
      { contact_group_id: GROUP_ID, ticket_id: 'ticket-1' }, 'Ticket Closed', baseParams());

    expect(sendIfUnique).toHaveBeenCalledTimes(1);
  });
});
