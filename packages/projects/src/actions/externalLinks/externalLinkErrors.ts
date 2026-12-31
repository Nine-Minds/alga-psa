import {
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { EXTERNAL_LINK_ERROR_MESSAGES } from '@alga-psa/shared/services/externalLinks/externalLinkErrorMessages';
import {
  ExternalLinkValidationError,
  type ExternalLinkErrorCode,
} from '@alga-psa/shared/services/externalLinks/externalLinkPersistence';

export type ProjectExternalLinkActionError = ActionMessageError | ActionPermissionError;

const TASK_COMMENT_NOT_FOUND = {
  message: 'Comment not found on this task',
  key: 'features/tickets:externalLinks.errors.taskCommentNotFound',
};

function linkActionError(code: ExternalLinkErrorCode): ProjectExternalLinkActionError {
  const entry = code === 'comment_not_found' ? TASK_COMMENT_NOT_FOUND : EXTERNAL_LINK_ERROR_MESSAGES[code];
  // `code` is for the REST layer; callers that show the error read actionError and messageKey.
  return { actionError: entry.message, messageKey: entry.key, code } as unknown as ProjectExternalLinkActionError;
}

export function projectExternalLinkErrorFrom(error: unknown): ProjectExternalLinkActionError | null {
  if (error instanceof ExternalLinkValidationError) return linkActionError(error.code);
  if (error instanceof Error && error.message.includes('Permission denied')) {
    return permissionError(error.message, 'features/tickets:externalLinks.errors.permissionDenied');
  }
  return null;
}
