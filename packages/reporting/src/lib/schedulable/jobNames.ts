/**
 * Job names the scheduled-report pipeline uses. Kept out of the 'use server'
 * action module, which may only export async functions, and free of handler
 * imports so the schedule/registry parity test can read them.
 */
/** Tenant fan-out tick: claims the schedules that are due and enqueues their sends. */
export const REPORT_SCHEDULE_DISPATCH_JOB = 'report-schedule-dispatch';
/** One send of one schedule, run as its owner. */
export const REPORT_SCHEDULE_SEND_JOB = 'report-schedule-send';
