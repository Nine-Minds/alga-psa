import { describe, expect, it } from 'vitest';
import {
  getSubmissionStatusPresentation,
  type ServiceRequestStatusLabels,
} from '../../app/client-portal/request-services/submissionStatusPresentation';

const LABELS: ServiceRequestStatusLabels = {
  pending: 'Pending',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

describe('service request submission status presentation', () => {
  it('does not give absent status a pending presentation', () => {
    expect(getSubmissionStatusPresentation(undefined, LABELS)).toBeNull();
    expect(getSubmissionStatusPresentation(null, LABELS)).toBeNull();
  });

  it('reads a cancelled request as neutral, not as a failure', () => {
    expect(getSubmissionStatusPresentation('cancelled', LABELS)).toEqual({
      tone: 'default-muted',
      label: 'Cancelled',
    });
  });

  it('keeps the existing tones for the other statuses', () => {
    expect(getSubmissionStatusPresentation('pending', LABELS)).toEqual({ tone: 'warning', label: 'Pending' });
    expect(getSubmissionStatusPresentation('succeeded', LABELS)).toEqual({ tone: 'success', label: 'Succeeded' });
    expect(getSubmissionStatusPresentation('failed', LABELS)).toEqual({ tone: 'error', label: 'Failed' });
  });

  it('falls back to the pending presentation for an unknown status', () => {
    expect(
      getSubmissionStatusPresentation('something_new' as never, LABELS)
    ).toEqual({ tone: 'warning', label: 'Pending' });
  });
});
