import { z } from 'zod';
import { CHECKOUT_SOURCES } from '@alga-psa/shared/models/assetCheckoutModel';

/**
 * Zod validation schemas for software licenses and seat operations
 * (plan 2026-11-09-asset-checkout-parity, F045, F051 / S15).
 */

export const LICENSE_NAME_MAX_LENGTH = 255;
export const LICENSE_TEXT_MAX_LENGTH = 255;
export const LICENSE_NOTES_MAX_LENGTH = 5000;
export const LICENSE_PRODUCT_KEY_MAX_LENGTH = 4096;
export const LICENSE_MAX_SEATS = 1_000_000;

export const licenseUuidSchema = z.string().guid('Must be a valid UUID');

const optionalNullableUuid = z.union([licenseUuidSchema, z.null()]).optional();

const optionalNullableText = (max: number) =>
  z
    .union([z.string().max(max), z.null()])
    .optional()
    .transform((value) => {
      if (value === undefined) return undefined;
      if (value === null) return null;
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    });

const optionalNullableEmail = z
  .union([z.string().max(320), z.null()])
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  })
  .refine(
    (value) => value === undefined || value === null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
    'Must be a valid email address',
  );

const optionalNullableCurrency = z
  .union([z.string(), z.null()])
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed.toUpperCase() : null;
  })
  .refine(
    (value) => value === undefined || value === null || /^[A-Z]{3}$/.test(value),
    'Currency must be a 3-letter ISO 4217 code',
  );

const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoTimestamp(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ISO_DATE_ONLY.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    if (
      date.getUTCFullYear() !== y
      || date.getUTCMonth() !== m - 1
      || date.getUTCDate() !== d
    ) {
      return null;
    }
    return date.toISOString();
  }
  const date = new Date(trimmed);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

const optionalNullableTimestamp = z
  .union([z.string(), z.null()])
  .optional()
  .superRefine((value, ctx) => {
    if (value === undefined || value === null) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    if (parseIsoTimestamp(trimmed) === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must be a valid ISO 8601 date or timestamp',
      });
    }
  })
  .transform((value) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return parseIsoTimestamp(trimmed);
  });

const optionalNullableProductKey = z
  .union([z.string().max(LICENSE_PRODUCT_KEY_MAX_LENGTH), z.null()])
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  });

export const createSoftwareLicenseSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'License name is required')
    .max(LICENSE_NAME_MAX_LENGTH, `License name must be at most ${LICENSE_NAME_MAX_LENGTH} characters`),
  client_id: optionalNullableUuid,
  software_id: optionalNullableUuid,
  manufacturer: optionalNullableText(LICENSE_TEXT_MAX_LENGTH),
  vendor_id: optionalNullableUuid,
  seats: z.number().int().min(1, 'Seats must be at least 1').max(LICENSE_MAX_SEATS).default(1),
  product_key: optionalNullableProductKey,
  licensed_to_name: optionalNullableText(LICENSE_TEXT_MAX_LENGTH),
  licensed_to_email: optionalNullableEmail,
  purchase_date: optionalNullableTimestamp,
  purchase_cost: z
    .union([z.number().int().min(0, 'Purchase cost must be non-negative'), z.null()])
    .optional(),
  purchase_cost_currency: optionalNullableCurrency,
  order_number: optionalNullableText(LICENSE_TEXT_MAX_LENGTH),
  expiration_date: optionalNullableTimestamp,
  termination_date: optionalNullableTimestamp,
  notes: optionalNullableText(LICENSE_NOTES_MAX_LENGTH),
  reassignable: z.boolean().default(true),
  requires_acceptance: z.boolean().default(false),
});

export type CreateSoftwareLicenseSchemaInput = z.input<typeof createSoftwareLicenseSchema>;
export type CreateSoftwareLicenseParsed = z.output<typeof createSoftwareLicenseSchema>;

export const updateSoftwareLicenseSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'License name cannot be empty')
      .max(LICENSE_NAME_MAX_LENGTH, `License name must be at most ${LICENSE_NAME_MAX_LENGTH} characters`)
      .optional(),
    client_id: optionalNullableUuid,
    software_id: optionalNullableUuid,
    manufacturer: optionalNullableText(LICENSE_TEXT_MAX_LENGTH),
    vendor_id: optionalNullableUuid,
    seats: z.number().int().min(1, 'Seats must be at least 1').max(LICENSE_MAX_SEATS).optional(),
    product_key: optionalNullableProductKey,
    licensed_to_name: optionalNullableText(LICENSE_TEXT_MAX_LENGTH),
    licensed_to_email: optionalNullableEmail,
    purchase_date: optionalNullableTimestamp,
    purchase_cost: z
      .union([z.number().int().min(0, 'Purchase cost must be non-negative'), z.null()])
      .optional(),
    purchase_cost_currency: optionalNullableCurrency,
    order_number: optionalNullableText(LICENSE_TEXT_MAX_LENGTH),
    expiration_date: optionalNullableTimestamp,
    termination_date: optionalNullableTimestamp,
    notes: optionalNullableText(LICENSE_NOTES_MAX_LENGTH),
    reassignable: z.boolean().optional(),
    requires_acceptance: z.boolean().optional(),
  })
  .refine(
    (payload) => Object.values(payload).some((value) => value !== undefined),
    'At least one field must be provided for update',
  );

export type UpdateSoftwareLicenseSchemaInput = z.input<typeof updateSoftwareLicenseSchema>;
export type UpdateSoftwareLicenseParsed = z.output<typeof updateSoftwareLicenseSchema>;

export const listSoftwareLicensesFiltersSchema = z.object({
  client_id: licenseUuidSchema.optional(),
  software_id: licenseUuidSchema.optional(),
  vendor_id: licenseUuidSchema.optional(),
  search: z
    .string()
    .max(255)
    .optional()
    .transform((value) => {
      const trimmed = value?.trim();
      return trimmed ? trimmed : undefined;
    }),
  reassignable: z.boolean().optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(100).default(25),
});

export type ListSoftwareLicensesFiltersParsed = z.output<typeof listSoftwareLicensesFiltersSchema>;

export const licenseSeatStatusFilterSchema = z.enum(['open', 'closed', 'all']).default('open');

export const checkOutLicenseSeatSchema = z.object({
  holder: z.object({
    kind: z.enum(['contact', 'user', 'asset']),
    id: licenseUuidSchema,
  }),
  expected_checkin_at: optionalNullableTimestamp,
  checkout_note: optionalNullableText(2000),
  requires_acceptance: z.boolean().optional(),
  source: z.enum(CHECKOUT_SOURCES as [string, ...string[]]).optional(),
});

export type CheckOutLicenseSeatParsed = z.output<typeof checkOutLicenseSeatSchema>;

export const checkInLicenseSeatSchema = z.object({
  checkin_note: optionalNullableText(2000),
});

export type CheckInLicenseSeatParsed = z.output<typeof checkInLicenseSeatSchema>;
