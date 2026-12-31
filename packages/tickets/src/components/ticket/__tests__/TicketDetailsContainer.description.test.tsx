import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { persistTicketDescriptionUpdate } from '../ticketDescriptionUpdate';

describe('persistTicketDescriptionUpdate', () => {
  const setSubmitting = vi.fn();
  const updateTicket = vi.fn();
  const toastApi = {
    error: vi.fn(),
    success: vi.fn(),
  };
  const handleError = vi.fn();
  const t = ((key: string, english: string) => `${key}: ${english}`) as unknown as TFunction;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns false and shows an auth error when the user is not logged in', async () => {
    const result = await persistTicketDescriptionUpdate({
      sessionUser: null,
      ticketId: 'ticket-1',
      currentAttributes: { existing: 'value' },
      content: '[{"type":"paragraph"}]',
      setSubmitting,
      updateTicket,
      toastApi,
      handleError,
      t,
    });

    expect(result).toBe(false);
    expect(toastApi.error).toHaveBeenCalledWith('messages.updateDescriptionAuthRequired: You must be logged in to update the description');
    expect(updateTicket).not.toHaveBeenCalled();
  });

  it('persists serialized rich-text JSON into ticket.attributes.description for authenticated users', async () => {
    updateTicket.mockResolvedValue(undefined);

    const description = '[{"type":"paragraph","content":[{"type":"text","text":"Hello"}]}]';
    const result = await persistTicketDescriptionUpdate({
      sessionUser: { id: 'user-1' },
      ticketId: 'ticket-1',
      currentAttributes: { existing: 'value' },
      content: description,
      setSubmitting,
      updateTicket,
      toastApi,
      handleError,
      t,
    });

    expect(result).toBe(true);
    expect(updateTicket).toHaveBeenCalledWith(
      'ticket-1',
      expect.objectContaining({
        attributes: {
          existing: 'value',
          description,
        },
      })
    );
    // updated_at/updated_by are server-owned; the browser must not send them.
    expect(updateTicket.mock.calls[0][1]).not.toHaveProperty('updated_at');
    expect(updateTicket.mock.calls[0][1]).not.toHaveProperty('updated_by');
    expect(setSubmitting).toHaveBeenNthCalledWith(1, true);
    expect(setSubmitting).toHaveBeenLastCalledWith(false);
    expect(toastApi.success).toHaveBeenCalledWith('messages.descriptionUpdated: Description updated successfully');
  });

  it('routes description update failures through shared error handling', async () => {
    const error = new Error('nope');
    updateTicket.mockRejectedValue(error);

    const result = await persistTicketDescriptionUpdate({
      sessionUser: { id: 'user-1' },
      ticketId: 'ticket-1',
      currentAttributes: { existing: 'value' },
      content: '[{"type":"paragraph"}]',
      setSubmitting,
      updateTicket,
      toastApi,
      handleError,
      t,
    });

    expect(result).toBe(false);
    expect(handleError).toHaveBeenCalledWith(error, 'messages.updateDescriptionFailed: Failed to update description');
    expect(setSubmitting).toHaveBeenNthCalledWith(1, true);
    expect(setSubmitting).toHaveBeenLastCalledWith(false);
  });
});
