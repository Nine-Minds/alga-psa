'use client';

import { useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { toast } from 'react-hot-toast';
import type { IComment, TicketCommentTimeEntryInput } from '@alga-psa/types';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useTicketDataSource } from './TicketDataSourceContext';
import type { CommentEmailRecipientsPayload } from './CommentEmailRecipientsControl';
import type { ComposerAudience } from './CommentAudienceControl';
import type { TicketNotificationSuppressionValue } from './TicketNotificationSuppressionControl';

/**
 * A non-closing status change paired with a comment in one submit (the
 * composer's "status after posting" picker). The server forces
 * `suppressContactNotifications: true` for a customer-visible comment — the
 * comment email carries the notification unless explicitly suppressed. Staff
 * notifications honor the selected internal suppression independently.
 * Internal notes use the checkbox value for the status-change notification.
 */
export interface TicketCommentStatusAfterPosting {
  statusId: string;
  suppressContactNotifications?: boolean;
  suppressInternalNotifications?: boolean;
  propagateToChildren?: boolean;
}

export type OnPreparedDraftPublished = (commentId: string) => void;

/**
 * The composer's publish seam, as the ticket screen sees it. Resolves to `true`
 * only when the server confirmed the write; an unconfirmed publish is reported
 * here and leaves the draft with its caller.
 */
export type AddTicketCommentHandler = (
  content: string,
  isInternal: boolean,
  isResolution: boolean,
  closesTicket?: boolean,
  schedule?: { publishAt: string; timeZone: string } | null,
  emailRecipients?: CommentEmailRecipientsPayload,
  audienceId?: ComposerAudience | null,
  statusAfterPosting?: TicketCommentStatusAfterPosting,
  notificationSuppression?: TicketNotificationSuppressionValue,
  timeEntry?: TicketCommentTimeEntryInput,
  onPreparedDraftPublished?: OnPreparedDraftPublished,
) => Promise<boolean>;

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * The one implementation of "post a comment, optionally with a status after
 * posting and the time it took". Every screen that renders the ticket view goes through this hook —
 * the ticket page via `TicketDetailsContainer`, every drawer host via
 * `TicketDetails`' own default — so the comment and what it carries are
 * always written by the same single server call, on one transaction.
 *
 * Deliberately one call and not two: the comment email renders the ticket's
 * status, so a separate status write would either race the email or show the
 * status the ticket held before the reply.
 */
export function useAddTicketComment({
  ticketId,
  onCommentAdded,
  setSubmitting,
}: {
  ticketId: string;
  /** Host-local comment list to extend on success (the ticket page keeps its own copy). */
  onCommentAdded?: (comment: IComment) => void;
  /** Host-level busy flag, when the host shows one. */
  setSubmitting?: (value: boolean) => void;
}): AddTicketCommentHandler {
  const { t } = useTranslation('features/tickets');
  const { data: session } = useSession();
  const { addTicketCommentWithCacheForCurrentUser } = useTicketDataSource().comments;

  return useCallback(async (
    content,
    isInternal,
    isResolution,
    closesTicket = false,
    schedule,
    emailRecipients,
    audienceId,
    statusAfterPosting,
    notificationSuppression,
    timeEntry,
    onPreparedDraftPublished,
  ) => {
    if (!session?.user) {
      toast.error(t('errors.authRequiredComment', 'You must be logged in to add comments'));
      return false;
    }

    try {
      setSubmitting?.(true);
      const newComment = await addTicketCommentWithCacheForCurrentUser(
        ticketId,
        content,
        isInternal,
        isResolution,
        closesTicket,
        notificationSuppression,
        schedule,
        emailRecipients,
        // LEVERAGE: friction comment-audience-seam — the seam types this param as the native audience, but a shared-ticket source accepts `shared_it` too.
        (audienceId ?? undefined) as Parameters<typeof addTicketCommentWithCacheForCurrentUser>[8],
        statusAfterPosting,
        ...(timeEntry ? [timeEntry] as const : []),
      );
      if (isReturnedActionError(newComment)) {
        throw newComment;
      }

      if (!schedule && newComment.comment_id && newComment.publish_state !== 'scheduled') {
        onPreparedDraftPublished?.(newComment.comment_id);
      }
      onCommentAdded?.(newComment);
      toast.success(t('messages.commentAdded', 'Comment added successfully'));
      return true;
    } catch (error) {
      // The failure is reported here; the composer learns only that the message was not
      // confirmed, so it keeps the draft for the same intent to be retried.
      if (isReturnedActionError(error)) {
        toast.error(getErrorMessage(error));
      } else {
        handleError(error, t('errors.addComment', 'Failed to add comment'));
      }
      return false;
    } finally {
      setSubmitting?.(false);
    }
  }, [addTicketCommentWithCacheForCurrentUser, onCommentAdded, session?.user, setSubmitting, t, ticketId]);
}
