import {
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { EXTERNAL_LINK_ERROR_MESSAGES } from '@alga-psa/shared/services/externalLinks/externalLinkErrorMessages';
import { ExternalLinkValidationError, type ExternalLinkErrorCode } from './externalLinkPersistence';

export type ExternalLinkActionError = ActionMessageError | ActionPermissionError;

export function externalLinkActionError(
  code: ExternalLinkErrorCode,
  overrides?: { messageKey?: string; messageParams?: Record<string, unknown> },
): ExternalLinkActionError {
  const entry = EXTERNAL_LINK_ERROR_MESSAGES[code];
  return {
    actionError: entry.message,
    messageKey: overrides?.messageKey ?? entry.key,
    ...(overrides?.messageParams ? { messageParams: overrides.messageParams } : {}),
    // Extra field for callers that want the machine code; ignored by bridges that
    // only read actionError/messageKey.
    code,
  } as unknown as ExternalLinkActionError;
}

export function externalLinkActionErrorFrom(error: unknown): ExternalLinkActionError | null {
  if (error instanceof ExternalLinkValidationError) {
    return externalLinkActionError(error.code);
  }

  if (error instanceof Error && error.message.includes('Permission denied')) {
    return permissionError(error.message, 'features/tickets:externalLinks.errors.permissionDenied');
  }

  return null;
}
