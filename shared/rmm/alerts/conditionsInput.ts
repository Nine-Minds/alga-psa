/**
 * Save-time validation of rule conditions. Kept apart from contracts.ts, which
 * the settings UI imports, so the pattern compiler stays out of the browser.
 */
import { z } from 'zod';
import { validatePredicate } from '@alga-psa/predicates';
import {
  normalizeRmmAlertConditions,
  rmmAlertQuerySchema,
  storedRmmAlertConditionsSchema,
  legacyRmmAlertConditionsSchema,
  type RmmAlertPatternIssue,
} from './contracts';
import { compileLegacyMessagePattern } from './legacyMessagePattern';

const PATTERN_ERRORS: Record<RmmAlertPatternIssue, { message: string; messageKey: string }> = {
  invalid: {
    message: 'messagePattern is not a valid regular expression',
    messageKey: 'msp/integrations:errors.rmm.validation.messagePatternInvalid',
  },
  unsupported: {
    message: 'messagePattern uses syntax that is not supported, such as lookarounds or backreferences',
    messageKey: 'msp/integrations:errors.rmm.validation.messagePatternUnsupported',
  },
  too_complex: {
    message: 'messagePattern is too long or too complex',
    messageKey: 'msp/integrations:errors.rmm.validation.messagePatternTooComplex',
  },
};

export const rmmAlertRuleConditionsSchema = z.preprocess((value) => {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return value; }
  }
  const parsed = storedRmmAlertConditionsSchema.safeParse(value);
  if (parsed.success) return parsed.data;

  const legacy = legacyRmmAlertConditionsSchema.safeParse(value);
  return legacy.success ? normalizeRmmAlertConditions(value) : value;
}, storedRmmAlertConditionsSchema).superRefine((group, ctx) => {
  if (group.legacyMessagePattern !== undefined) {
    const compiled = compileLegacyMessagePattern(group.legacyMessagePattern);
    // Without a compile budget the reason is never `over_budget`.
    if (compiled.ok === false && compiled.reason !== 'over_budget') {
      const { message, messageKey } = PATTERN_ERRORS[compiled.reason];
      ctx.addIssue({ code: z.ZodIssueCode.custom, message, params: { messageKey } });
    }
  }
  for (const issue of validatePredicate(rmmAlertQuerySchema, group)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: issue.message });
  }
});
