import { z } from 'zod';
import { PAYMENT_TERMS, paymentTermDays, paymentTermOptions } from './paymentPreferences';

export const paymentTermIdSchema = z.union([z.enum(PAYMENT_TERMS), z.string().uuid()]);
export const paymentTermAssignmentSchema = paymentTermIdSchema.or(z.literal('')).nullish();

// Reads and updates may echo legacy descriptions. Updates must still call
// assertPaymentTermAssignment with the stored value in the write transaction.
export const storedPaymentTermSchema = z.string().nullish();

export const paymentTermRuleSchema = z.union([
  z.object({ kind: z.enum(['days', 'after_month_end']), days: z.number().int().min(0).max(3650) }),
  z.object({ kind: z.enum(['month_day', 'next_month_day']), days: z.number().int().min(1).max(31) }),
  z.object({ kind: z.enum(['month_end', 'next_month_end']), days: z.literal(0) }),
]);

export type PaymentTermRule = z.infer<typeof paymentTermRuleSchema>;
export interface PaymentTerm {
  id: string;
  name: string;
  rule: PaymentTermRule;
  active: boolean;
  sortOrder?: number;
}

export const builtInTerms: PaymentTerm[] = paymentTermOptions().map(term => ({
  ...term, active: true, rule: { kind: 'days', days: paymentTermDays(term.id) },
}));

export const paymentTermDefinitionSchema = z.object({
  name: z.string().trim().min(1).max(120).refine(name =>
    !builtInTerms.some(term => term.name.toLowerCase() === name.toLowerCase())),
  rule: paymentTermRuleSchema,
});
