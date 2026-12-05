/**
 * Shapes a report schedule is stored and read in. Pure: the dialog, the CRUD
 * actions and the send handler share them.
 */
import { z } from 'zod';
import { RELATIVE_RANGE_TOKENS } from '../../actions/relativeRange';
import { findSchedulableReport, type SchedulableReportMeta } from './catalog';

/** Weekly on days, or monthly on a day of the month; nothing finer is offered. */
export const scheduleRecurrenceSchema = z.discriminatedUnion('frequency', [
  z.object({
    frequency: z.literal('weekly'),
    /** ISO weekday, 1 = Monday … 7 = Sunday. */
    weekday: z.number().int().min(1).max(7),
  }),
  z.object({
    frequency: z.literal('monthly'),
    /** Day of the month; 29–31 clamp to the month's last day, never skip a month. */
    day: z.union([z.number().int().min(1).max(31), z.literal('last')]),
  }),
]);

export type ScheduleRecurrence = z.infer<typeof scheduleRecurrenceSchema>;

export const sendTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Send time must be HH:MM (24-hour)');

export const scheduleFormatsSchema = z
  .object({ pdf: z.boolean().default(true), csv: z.boolean().default(false) })
  .refine((formats) => formats.pdf || formats.csv, {
    message: 'Pick at least one attachment format',
  });

export type ScheduleFormats = z.infer<typeof scheduleFormatsSchema>;

export const scheduleRecipientsSchema = z
  .object({
    userIds: z.array(z.string().uuid()).default([]),
    contactIds: z.array(z.string().uuid()).default([]),
  })
  .refine((recipients) => recipients.userIds.length + recipients.contactIds.length > 0, {
    message: 'A schedule needs at least one recipient',
  });

export type ScheduleRecipients = z.infer<typeof scheduleRecipientsSchema>;

export const scheduleParametersSchema = z.object({
  /** Absent for a report that takes no window (project hours). */
  rangeToken: z.enum(RELATIVE_RANGE_TOKENS).optional(),
  /** Required exactly when the report is per-client. */
  clientId: z.string().uuid().optional(),
  /** Report-specific filters; each report validates its own keys. */
  filters: z.record(z.string(), z.unknown()).default({}),
});

export type ScheduleParameters = z.infer<typeof scheduleParametersSchema>;

/**
 * Why a schedule is paused. Every value but `manual` is set by the system and
 * is shown to the owner verbatim, so each says what to fix.
 */
export const PAUSED_REASONS = [
  'manual',
  'owner_missing',
  'owner_inactive',
  'owner_lost_permission',
  'owner_lost_client_access',
  'tier_not_included',
  'product_not_included',
  'owner_refused_mid_run',
  'too_many_failures',
] as const;

export type PausedReason = (typeof PAUSED_REASONS)[number];

/** Consecutive failures a schedule is allowed before it pauses itself. */
export const MAX_CONSECUTIVE_FAILURES = 5;

export interface ReportScheduleInput {
  reportId: string;
  name: string;
  parameters: ScheduleParameters;
  recurrence: ScheduleRecurrence;
  sendTime: string;
  formats: ScheduleFormats;
  includeLink: boolean;
  recipients: ScheduleRecipients;
}

export const reportScheduleInputSchema = z.object({
  reportId: z.string().min(1),
  name: z.string().trim().min(1).max(200),
  parameters: scheduleParametersSchema,
  recurrence: scheduleRecurrenceSchema,
  sendTime: sendTimeSchema,
  formats: scheduleFormatsSchema,
  includeLink: z.boolean().default(true),
  recipients: scheduleRecipientsSchema,
});

/** One recipient's outcome in a run, kept so the list can explain a thin send. */
export interface RecipientResult {
  kind: 'user' | 'contact';
  id: string;
  email: string | null;
  status: 'sent' | 'skipped' | 'failed';
  /** Access-refusal or delivery reason; null when sent. */
  reason: string | null;
}

export interface ReportScheduleRun {
  runId: string;
  scheduleId: string;
  startedAt: string;
  finishedAt: string | null;
  status: 'succeeded' | 'failed';
  error: string | null;
  recipientResults: RecipientResult[];
  formats: ScheduleFormats;
}

export interface ReportSchedule extends ReportScheduleInput {
  scheduleId: string;
  ownerUserId: string;
  ownerName: string | null;
  createdBy: string;
  isPaused: boolean;
  pausedReason: PausedReason | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  /** The caller may pause, edit, delete or send this one now. */
  canManage: boolean;
  /** Recipients the latest run could not deliver to, so the list can say so. */
  lastRunWarnings: RecipientResult[];
}

/**
 * Report-aware parameter check: the window token must be one the report offers,
 * and a client id is required exactly when the report is per-client.
 */
export function validateScheduleParameters(
  report: SchedulableReportMeta,
  parameters: ScheduleParameters,
): { ok: true } | { ok: false; reason: string } {
  if (report.rangeTokens.length === 0) {
    if (parameters.rangeToken) {
      return { ok: false, reason: `${report.reportId} takes no date range` };
    }
  } else if (!parameters.rangeToken || !report.rangeTokens.includes(parameters.rangeToken)) {
    return {
      ok: false,
      reason: `${report.reportId} accepts only these windows: ${report.rangeTokens.join(', ')}`,
    };
  }

  if (report.perClient && !parameters.clientId) {
    return { ok: false, reason: `${report.reportId} is a per-client report and needs a client` };
  }
  if (!report.perClient && parameters.clientId) {
    return { ok: false, reason: `${report.reportId} is tenant-wide and takes no client` };
  }
  return { ok: true };
}

/** Parse and report-check a schedule payload in one step. */
export function parseScheduleInput(
  input: unknown,
): { ok: true; value: ReportScheduleInput; report: SchedulableReportMeta } | { ok: false; reason: string } {
  const parsed = reportScheduleInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, reason: parsed.error.issues.map((issue) => issue.message).join('; ') };
  }
  const report = findSchedulableReport(parsed.data.reportId);
  if (!report) return { ok: false, reason: `Unknown report "${parsed.data.reportId}"` };
  const parameters = validateScheduleParameters(report, parsed.data.parameters);
  if (!parameters.ok) return parameters;
  return { ok: true, value: parsed.data, report };
}
