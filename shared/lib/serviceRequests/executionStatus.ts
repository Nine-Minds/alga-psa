/** Every value service_request_submissions_execution_status_check admits. */
export const SERVICE_REQUEST_EXECUTION_STATUSES = [
  'pending',
  'awaiting_payment',
  'succeeded',
  'failed',
  'unpaid',
  'cancelled',
] as const;

export type ServiceRequestSubmissionExecutionStatus =
  (typeof SERVICE_REQUEST_EXECUTION_STATUSES)[number];
