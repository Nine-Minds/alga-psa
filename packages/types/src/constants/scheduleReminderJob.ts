/** Shared by the server job descriptor and the independent Temporal scheduler. */
export const SCHEDULE_REMINDER_SCAN_SCHEDULE = {
  jobName: 'schedule-reminder-scan',
  cron: '* * * * *',
} as const;
