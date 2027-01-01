import { z } from 'zod';
import { CurrencyCodeSchema, PositiveMinorUnitAmountSchema } from './schemas';

/**
 * Pure, dependency-free AlgaPay payer autopay scheduling, approval-cap, and
 * policy helpers shared across `@alga-psa/billing`, `@alga-psa/clients`, and
 * `@alga-psa/client-portal` (plan pl-9b55ce36, slice S13, feature F009).
 */

export const AlgaPayAutopayScheduleTimingSchema = z.enum(['due_date', 'finalization']);
export type AlgaPayAutopayScheduleTiming = z.infer<typeof AlgaPayAutopayScheduleTimingSchema>;

export const AlgaPayConsentStatusSchema = z.enum(['pending', 'active', 'revoked']);
export type AlgaPayConsentStatus = z.infer<typeof AlgaPayConsentStatusSchema>;

export const ALGAPAY_DEFAULT_SCHEDULE_TIMING: AlgaPayAutopayScheduleTiming = 'due_date';
export const ALGAPAY_DEFAULT_ADVANCE_NOTICE_DAYS = 3;
export const ALGAPAY_MAX_ADVANCE_NOTICE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export const UpdateAlgaPayAutopayPolicyInputSchema = z
  .object({
    maxAmountMinor: PositiveMinorUnitAmountSchema.nullable(),
    scheduleTiming: AlgaPayAutopayScheduleTimingSchema,
    advanceNoticeDays: z.number().int().min(0).max(ALGAPAY_MAX_ADVANCE_NOTICE_DAYS),
  })
  .strict();
export type UpdateAlgaPayAutopayPolicyInput = z.infer<typeof UpdateAlgaPayAutopayPolicyInputSchema>;

function parseDateSafe(raw: Date | string | null | undefined): Date | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? raw : null;
  }
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = new Date(`${trimmed}T00:00:00.000Z`);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }
  const parsed = new Date(trimmed);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/**
 * Computes the earliest eligible automatic-debit attempt timestamp for an invoice
 * under the billing profile's schedule timing and advance-notice policy.
 *
 * - `finalization`: `finalizedAt + advanceNoticeDays`
 * - `due_date`: `max(dueDate, finalizedAt + advanceNoticeDays)` so an invoice
 *   finalized close to (or past) its due date still honors advance notice.
 */
export function computeAlgaPayScheduledAttemptAt(input: {
  scheduleTiming: AlgaPayAutopayScheduleTiming;
  advanceNoticeDays: number;
  finalizedAt: Date | string;
  dueDate?: Date | string | null;
}): Date {
  const noticeDays = Math.max(
    0,
    Math.min(ALGAPAY_MAX_ADVANCE_NOTICE_DAYS, Math.trunc(input.advanceNoticeDays)),
  );
  const finalized = parseDateSafe(input.finalizedAt) ?? new Date();
  const earliestAfterNoticeMs = finalized.getTime() + noticeDays * DAY_MS;

  if (input.scheduleTiming === 'finalization') {
    return new Date(earliestAfterNoticeMs);
  }

  const due = parseDateSafe(input.dueDate);
  if (!due) {
    return new Date(earliestAfterNoticeMs);
  }
  return new Date(Math.max(due.getTime(), earliestAfterNoticeMs));
}

export interface AlgaPayCapApprovalSnapshot {
  approved_revision: number;
  approved_amount_minor: number | string;
  currency_code: string;
  status: string;
}

export type AlgaPayApprovalCapEvaluation =
  | {
      exceedsCap: boolean;
      approved: true;
      reason: null;
    }
  | {
      exceedsCap: true;
      approved: false;
      reason: 'approval_cap_exceeded' | 'authorization_currency_mismatch';
    };

/**
 * Evaluates whether an invoice balance is within the billing profile's approval cap,
 * or covered by an active payer approval matching the exact invoice revision, amount,
 * and currency.
 */
export function evaluateAlgaPayApprovalCap(input: {
  amountMinor: number;
  currency: string;
  revision: number;
  maxAmountMinor: number | string | null | undefined;
  authorizationCurrency: string | null | undefined;
  activeApproval?: AlgaPayCapApprovalSnapshot | null;
}): AlgaPayApprovalCapEvaluation {
  const requestedCurrency = input.currency.trim().toUpperCase();
  const parsedCurrency = CurrencyCodeSchema.safeParse(requestedCurrency);
  if (!parsedCurrency.success) {
    return {
      exceedsCap: true,
      approved: false,
      reason: 'authorization_currency_mismatch',
    };
  }

  const authzCurrency =
    typeof input.authorizationCurrency === 'string' && input.authorizationCurrency.trim().length > 0
      ? input.authorizationCurrency.trim().toUpperCase()
      : null;
  if (authzCurrency && authzCurrency !== requestedCurrency) {
    return {
      exceedsCap: true,
      approved: false,
      reason: 'authorization_currency_mismatch',
    };
  }

  const rawMax = input.maxAmountMinor;
  if (rawMax === null || rawMax === undefined || rawMax === '') {
    return { exceedsCap: false, approved: true, reason: null };
  }
  const maxAmount = Number(rawMax);
  if (!Number.isFinite(maxAmount) || maxAmount <= 0) {
    return { exceedsCap: false, approved: true, reason: null };
  }

  if (input.amountMinor <= maxAmount) {
    return { exceedsCap: false, approved: true, reason: null };
  }

  const approval = input.activeApproval;
  if (
    approval &&
    approval.status === 'active' &&
    Number(approval.approved_revision) === input.revision &&
    Number(approval.approved_amount_minor) === input.amountMinor &&
    approval.currency_code.trim().toUpperCase() === requestedCurrency
  ) {
    return { exceedsCap: true, approved: true, reason: null };
  }

  return {
    exceedsCap: true,
    approved: false,
    reason: 'approval_cap_exceeded',
  };
}
