import { evaluatePredicate, validatePredicate } from '@alga-psa/predicates';
import type { PredicateGroup } from '@alga-psa/predicates';
import { normalizeRmmAlertConditions, rmmAlertQuerySchema } from './contracts';
import type { NormalizedRmmAlertEvent, RmmAlertRuleRow } from './contracts';
import { compileLegacyMessagePattern, createCompileBudget } from './legacyMessagePattern';

/**
 * Matching work one alert may spend on message patterns, across all rules, in
 * units of compiled instructions times text length. Counted rather than timed,
 * so the outcome does not depend on machine speed.
 */
const MATCH_BUDGET = 5_000_000;
/** Charged per regex rule as well, which caps an alert at 200 of them. */
const MATCH_BASE_COST = 25_000;

const SKIP_REASONS = {
  invalid: 'invalid legacy messagePattern',
  unsupported: 'unsupported legacy messagePattern',
  too_complex: 'legacy messagePattern is too complex',
  over_budget: 'alert exceeded the message pattern compile work budget',
} as const;

export interface RuleEvaluationResult {
  rule: RmmAlertRuleRow | null;
  warnings: string[];
}

/** First matching rule wins; an exclusion therefore vetoes only its own rule. */
export function evaluateAlertRules(rules: RmmAlertRuleRow[], event: NormalizedRmmAlertEvent): RuleEvaluationResult {
  const warnings: string[] = [];
  const record = {
    severity: event.severity,
    alertClass: event.alertClass ?? null,
    activityType: event.activityType ?? null,
    sourceType: event.sourceType ?? null,
    organizationId: event.externalOrganizationId ?? null,
    message: event.message ?? null,
    details: event.details ?? null,
    text: [event.message, event.details].filter(Boolean).join('\n'),
    deviceName: event.deviceName ?? null,
    externalDeviceId: event.externalDeviceId ?? null,
  };

  const compileBudget = createCompileBudget();
  let matchBudget = MATCH_BUDGET;
  const skip = (rule: RmmAlertRuleRow, reason: string) => {
    warnings.push(`Rule ${rule.rule_id} (${rule.name}) skipped: ${reason}`);
  };

  for (const rule of rules) {
    try {
      const conditions = normalizeRmmAlertConditions(typeof rule.conditions === 'string' ? JSON.parse(rule.conditions) : rule.conditions);
      // The legacy regex is persisted in a reserved sidecar property and ANDed
      // with the predicate tree. It cannot enter a nested or user-authored group.
      const predicate = { join: conditions.join, clauses: conditions.clauses };
      const validationErrors = validatePredicate(rmmAlertQuerySchema, predicate);
      if (validationErrors.length) throw new Error(validationErrors.map(issue => issue.message).join('; '));
      if (!evaluatePredicate(predicate, record)) continue;

      const regex = conditions.legacyMessagePattern;
      if (regex === undefined) return { rule, warnings };

      // A pattern that cannot run skips its rule; ignoring it would widen the rule.
      const pattern = compileLegacyMessagePattern(regex, compileBudget);
      if (pattern.ok === false) {
        skip(rule, SKIP_REASONS[pattern.reason]);
        continue;
      }
      const cost = MATCH_BASE_COST + pattern.size * record.text.length;
      if (cost > matchBudget) {
        skip(rule, 'alert exceeded the message pattern work budget');
        continue;
      }
      matchBudget -= cost;
      if (pattern.test(record.text)) return { rule, warnings };
    } catch (error) {
      skip(rule, error instanceof Error ? error.message : String(error));
    }
  }
  return { rule: null, warnings };
}
