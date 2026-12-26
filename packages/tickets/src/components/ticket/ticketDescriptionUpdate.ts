import type { TFunction } from 'i18next';
import {
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

interface PersistTicketDescriptionOptions {
  sessionUser?: unknown;
  ticketId: string;
  currentAttributes?: Record<string, unknown> | null;
  content: string;
  setSubmitting: (isSubmitting: boolean) => void;
  updateTicket: (ticketId: string, data: Record<string, unknown>) => Promise<unknown>;
  toastApi: {
    error: (message: string) => void;
    success: (message: string) => void;
  };
  handleError: (error: unknown, message: string) => void;
  t: TFunction;
}

export async function persistTicketDescriptionUpdate({
  sessionUser,
  ticketId,
  currentAttributes,
  content,
  setSubmitting,
  updateTicket,
  toastApi,
  handleError,
  t,
}: PersistTicketDescriptionOptions): Promise<boolean> {
  if (!sessionUser) {
    toastApi.error(t('messages.updateDescriptionAuthRequired', 'You must be logged in to update the description'));
    return false;
  }

  try {
    setSubmitting(true);

    const updatedAttributes = {
      ...(currentAttributes || {}),
      description: content,
    };
    const result = await updateTicket(ticketId, {
      attributes: updatedAttributes,
    });
    if (isReturnedActionError(result)) {
      handleError(result, t('messages.updateDescriptionFailed', 'Failed to update description'));
      return false;
    }

    toastApi.success(t('messages.descriptionUpdated', 'Description updated successfully'));
    return true;
  } catch (error) {
    handleError(error, t('messages.updateDescriptionFailed', 'Failed to update description'));
    return false;
  } finally {
    setSubmitting(false);
  }
}
