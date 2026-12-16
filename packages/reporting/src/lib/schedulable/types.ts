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

const recipientIds = z.array(z.string().uuid()).default([]).transform(ids => [...new Set(ids.map(id => id.toLowerCase()))]);

export const scheduleRecipientsSchema = z
  .object({
    userIds: recipientIds,
    contactIds: recipientIds,
    contactEmails: z.record(z.string().uuid(), z.string()).optional(),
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
  'report_missing',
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

/**
 * Why someone may not see a report. Declared here rather than beside the access
 * rule so the dialog and the list — which may not import the rule itself, it
 * reads the database — can still name the refusal in the viewer's language.
 */
export const REPORT_ACCESS_REFUSAL_REASONS = [
  'not_internal',
  'inactive',
  'missing_permission',
  'product_not_included',
  'tier_not_included',
  'client_not_in_scope',
  'profiles_required',
  'client_narrowed_user',
] as const;

export type ReportAccessRefusalReason = (typeof REPORT_ACCESS_REFUSAL_REASONS)[number];

/** Localization catalogue for an access refusal, in the msp/reports namespace. */
export const REPORT_ACCESS_REFUSAL_LABELS: Record<
  ReportAccessRefusalReason,
  { key: string; defaultValue: string }
> = {
  not_internal: {
    key: 'scheduledReports.accessRefusal.notInternal',
    defaultValue: 'Scheduled reports are for internal users only.',
  },
  inactive: {
    key: 'scheduledReports.accessRefusal.inactive',
    defaultValue: 'That user is deactivated.',
  },
  missing_permission: {
    key: 'scheduledReports.accessRefusal.missingPermission',
    defaultValue: 'That user is not allowed to read this report.',
  },
  product_not_included: {
    key: 'scheduledReports.accessRefusal.productNotIncluded',
    defaultValue: 'This report is not part of the workspace product.',
  },
  tier_not_included: {
    key: 'scheduledReports.accessRefusal.tierNotIncluded',
    defaultValue: 'This report is not included in the workspace plan.',
  },
  profiles_required: {
    key: 'scheduledReports.accessRefusal.profilesRequired',
    defaultValue: 'This report requires two active billing profiles.',
  },
  client_not_in_scope: {
    key: 'scheduledReports.accessRefusal.clientNotInScope',
    defaultValue: 'That client is outside their client scope.',
  },
  client_narrowed_user: {
    key: 'scheduledReports.accessRefusal.clientNarrowedUser',
    defaultValue: 'This report covers the whole workspace, which their client scope does not.',
  },
};

/** Why a requested recipient was refused at save, or skipped at send. */
export const RECIPIENT_REFUSAL_CODES = [
  ...REPORT_ACCESS_REFUSAL_REASONS,
  'user_missing',
  'user_no_email',
  'contact_missing',
  'contact_inactive',
  'contact_no_email',
  'contact_email_changed',
  'contact_other_client',
  'not_shareable',
  'financial_report',
  'notification_disabled',
  'notification_opted_out',
  'send_failed',
] as const;

export type RecipientRefusalCode = (typeof RECIPIENT_REFUSAL_CODES)[number];

export const RECIPIENT_REFUSAL_LABELS: Record<
  RecipientRefusalCode,
  { key: string; defaultValue: string }
> = {
  ...REPORT_ACCESS_REFUSAL_LABELS,
  user_missing: {
    key: 'scheduledReports.recipientRefusal.userMissing',
    defaultValue: 'That user no longer exists.',
  },
  user_no_email: {
    key: 'scheduledReports.recipientRefusal.userNoEmail',
    defaultValue: 'That user has no email address.',
  },
  contact_missing: {
    key: 'scheduledReports.recipientRefusal.contactMissing',
    defaultValue: 'That contact no longer exists.',
  },
  contact_inactive: {
    key: 'scheduledReports.recipientRefusal.contactInactive',
    defaultValue: 'That contact is inactive.',
  },
  contact_no_email: {
    key: 'scheduledReports.recipientRefusal.contactNoEmail',
    defaultValue: 'That contact has no email address.',
  },
  contact_email_changed: {
    key: 'scheduledReports.recipientRefusal.contactEmailChanged',
    defaultValue: 'The contact’s email address has changed. Select the contact again.',
  },
  contact_other_client: {
    key: 'scheduledReports.recipientRefusal.contactOtherClient',
    defaultValue: 'That contact belongs to a different client than the report.',
  },
  not_shareable: {
    key: 'scheduledReports.recipientRefusal.notShareable',
    defaultValue: 'This report is not shareable with client contacts.',
  },
  financial_report: {
    key: 'scheduledReports.recipientRefusal.financialReport',
    defaultValue: 'A financial report is never emailed to client contacts.',
  },
  notification_disabled: {
    key: 'scheduledReports.recipientRefusal.notificationDisabled',
    defaultValue: 'Scheduled report emails are switched off for this workspace.',
  },
  notification_opted_out: {
    key: 'scheduledReports.recipientRefusal.notificationOptedOut',
    defaultValue: 'That recipient turned scheduled report emails off on their profile.',
  },
  send_failed: {
    key: 'scheduledReports.recipientRefusal.sendFailed',
    defaultValue: 'The message could not be delivered.',
  },
};

/** One recipient's outcome in a run, kept so the list can explain a thin send. */
export interface RecipientResult {
  kind: 'user' | 'contact';
  id: string;
  email: string | null;
  status: 'sent' | 'skipped' | 'failed';
  /** Access-refusal or delivery reason in English, for the run log; null when sent. */
  reason: string | null;
  /** The same refusal as a code, so the list names it in the viewer's language. */
  reasonCode?: RecipientRefusalCode;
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
  /** Delete also needs reports:delete. */
  canDelete?: boolean;
  /** Recipients the latest run could not deliver to, so the list can say so. */
  lastRunWarnings: RecipientResult[];
}

/** What a rejected schedule payload got wrong, as a code the UI can localize. */
export type ScheduleInputProblem =
  | 'invalid_payload'
  | 'unknown_report'
  | 'range_not_offered'
  | 'range_not_accepted'
  | 'client_required'
  | 'client_not_allowed';

export const SCHEDULE_INPUT_PROBLEM_LABELS: Record<
  ScheduleInputProblem,
  { key: string; defaultValue: string }
> = {
  invalid_payload: {
    key: 'scheduledReports.errors.invalidFields',
    defaultValue: 'Check the schedule fields and try again.',
  },
  unknown_report: {
    key: 'scheduledReports.errors.unknownReport',
    defaultValue: 'That report cannot be scheduled.',
  },
  range_not_offered: {
    key: 'scheduledReports.errors.rangeNotOffered',
    defaultValue: 'This report takes no date range.',
  },
  range_not_accepted: {
    key: 'scheduledReports.errors.rangeNotAccepted',
    defaultValue: 'This report does not offer that period.',
  },
  client_required: {
    key: 'scheduledReports.errors.clientRequired',
    defaultValue: 'This report is about one client, so a client has to be chosen.',
  },
  client_not_allowed: {
    key: 'scheduledReports.errors.clientNotAllowed',
    defaultValue: 'This report covers the whole workspace and takes no client.',
  },
};

export interface ScheduleInputRefusal {
  ok: false;
  problem: ScheduleInputProblem;
  /** English detail for the log; the boundary localizes from `problem`. */
  reason: string;
  params?: Record<string, string | number>;
}

/**
 * Report-aware parameter check: the window token must be one the report offers,
 * and a client id is required exactly when the report is per-client.
 */
export function validateScheduleParameters(
  report: SchedulableReportMeta,
  parameters: ScheduleParameters,
): { ok: true } | ScheduleInputRefusal {
  if (report.rangeTokens.length === 0) {
    if (parameters.rangeToken) {
      return {
        ok: false,
        problem: 'range_not_offered',
        reason: `${report.reportId} takes no date range`,
      };
    }
  } else if (!parameters.rangeToken || !report.rangeTokens.includes(parameters.rangeToken)) {
    return {
      ok: false,
      problem: 'range_not_accepted',
      reason: `${report.reportId} accepts only these windows: ${report.rangeTokens.join(', ')}`,
    };
  }

  if (report.perClient && !parameters.clientId) {
    return {
      ok: false,
      problem: 'client_required',
      reason: `${report.reportId} is a per-client report and needs a client`,
    };
  }
  if (!report.perClient && parameters.clientId) {
    return {
      ok: false,
      problem: 'client_not_allowed',
      reason: `${report.reportId} is tenant-wide and takes no client`,
    };
  }
  if (!report.parameterSchema.safeParse(parameters).success) {
    return { ok: false, problem: 'invalid_payload', reason: 'Invalid report parameters' };
  }
  return { ok: true };
}

/** Parse and report-check a schedule payload in one step. */
export function parseScheduleInput(
  input: unknown,
): { ok: true; value: ReportScheduleInput; report: SchedulableReportMeta } | ScheduleInputRefusal {
  const parsed = reportScheduleInputSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => issue.message).join('; ');
    return { ok: false, problem: 'invalid_payload', reason: detail };
  }
  const report = findSchedulableReport(parsed.data.reportId);
  if (!report) {
    return {
      ok: false,
      problem: 'unknown_report',
      reason: `Unknown report "${parsed.data.reportId}"`,
    };
  }
  const parameters = validateScheduleParameters(report, parsed.data.parameters);
  if (!parameters.ok) return parameters;
  return { ok: true, value: parsed.data, report };
}
