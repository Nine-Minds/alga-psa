export type ServiceRequestExecutionStatus = 'pending' | 'succeeded' | 'failed' | 'cancelled';

/** Each tone is a Badge variant, so the caller renders it without a second mapping. */
export type ServiceRequestStatusTone = 'success' | 'error' | 'warning' | 'default-muted';

export interface ServiceRequestStatusLabels {
  pending: string;
  succeeded: string;
  failed: string;
  cancelled: string;
}

/**
 * Single status -> Badge tone + translated label mapping shared by the
 * My Requests list and the submission detail page, so the two always agree.
 * Unknown values fall back to the pending presentation.
 */
export function getSubmissionStatusPresentation(
  status: ServiceRequestExecutionStatus | null | undefined,
  labels: ServiceRequestStatusLabels
): { tone: ServiceRequestStatusTone; label: string } | null {
  if (status == null) return null;
  switch (status) {
    case 'succeeded':
      return { tone: 'success', label: labels.succeeded };
    case 'failed':
      return { tone: 'error', label: labels.failed };
    // A request that was retired, not one that went wrong: neutral, never alarming.
    case 'cancelled':
      return { tone: 'default-muted', label: labels.cancelled };
    default:
      return { tone: 'warning', label: labels.pending };
  }
}
