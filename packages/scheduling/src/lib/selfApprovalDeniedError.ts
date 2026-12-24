/** Message the approval engine has always used for a refused self-approval; kept stable for legacy matchers. */
export const SELF_APPROVAL_DENIED_MESSAGE = 'Permission denied: Cannot approve your own time submissions';

/**
 * Typed refusal thrown by `assertCanApproveSubject` when the approver owns the subject's time.
 * Callers that need to treat self-approval differently from other refusals (bulk approval skips
 * the approver's own sheet) match on this class, never on the message.
 */
export class SelfApprovalDeniedError extends Error {
  readonly reason = 'self_approval' as const;

  constructor() {
    super(SELF_APPROVAL_DENIED_MESSAGE);
    this.name = 'SelfApprovalDeniedError';
  }
}

export function isSelfApprovalDeniedError(error: unknown): error is SelfApprovalDeniedError {
  return error instanceof SelfApprovalDeniedError;
}
