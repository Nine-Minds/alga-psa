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

/** Message prefix for a refused approval of someone else's time (not a self-approval). */
export const APPROVE_SUBJECT_DENIED_MESSAGE = "Permission denied: You are not authorized to approve this user's time";

/**
 * Typed refusal thrown by `assertCanApproveSubject` when the approval policy refuses an approver
 * for another user's time. Distinct from SelfApprovalDeniedError so callers and the UI never
 * show the self-approval text for it; both stay `Permission denied:` errors (HTTP 403).
 */
export class ApproveSubjectDeniedError extends Error {
  readonly policyReason?: string;

  constructor(policyReason?: string) {
    super(policyReason ? `${APPROVE_SUBJECT_DENIED_MESSAGE}: ${policyReason}` : APPROVE_SUBJECT_DENIED_MESSAGE);
    this.name = 'ApproveSubjectDeniedError';
    this.policyReason = policyReason;
  }
}

export function isApproveSubjectDeniedError(error: unknown): error is ApproveSubjectDeniedError {
  return error instanceof ApproveSubjectDeniedError;
}
