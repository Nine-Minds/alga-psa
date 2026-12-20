/**
 * Shared, dependency-free evaluator for service-request conditional field visibility.
 *
 * This module is imported by the client portal form (a Next client component), the EE
 * advanced form-behavior provider, and the submission service. It therefore must not import
 * knex, `@alga-psa/db`, the provider registry, `server-only`, or anything from `contracts.ts`.
 *
 * Evaluation order: `computeVisibleFieldKeys` walks the fields ONCE, top to bottom in form
 * order. A field that has been decided hidden counts as empty (`undefined`) when later rules
 * read it, so "controller hidden => dependent hidden" holds automatically. Because a rule can
 * only observe fields decided before it (plus raw values of non-field keys), cycles are
 * structurally impossible and the browser and the server always agree.
 * Do NOT replace this with a repeat-until-stable loop unless both sides change together.
 *
 * Rules reach the evaluator from two places and are simply concatenated:
 * - the form schema itself, where an element carries its own `visibleWhen` list. This is where
 *   the builder writes, so conditional elements work on every definition and in every edition.
 * - the EE advanced form-behavior provider's `visibilityRules` config, which published
 *   definitions still carry and which keeps evaluating exactly as before.
 */

/**
 * The whole operator dialect, in one table. Parsing, validation, the evaluator
 * and the builder's rules editor all read it, so an operator is added once.
 *
 * `at-most` / `at-least` compare numerically, which is what a rating survey
 * needs: "show the follow-up question when the score is at most 2".
 */
export const VISIBILITY_RULE_OPERATORS = [
  'equals',
  'not-equals',
  'is-true',
  'is-false',
  'has-value',
  'is-empty',
  'at-most',
  'at-least',
] as const;

export type VisibilityRuleOperator = (typeof VISIBILITY_RULE_OPERATORS)[number];

/** Operators that are meaningless without a `value`. */
export const VISIBILITY_OPERATORS_NEEDING_VALUE: ReadonlySet<VisibilityRuleOperator> = new Set([
  'equals',
  'not-equals',
  'at-most',
  'at-least',
]);

/** Operators that read their value as a number. */
export const NUMERIC_VISIBILITY_OPERATORS: ReadonlySet<VisibilityRuleOperator> = new Set([
  'at-most',
  'at-least',
]);

export function visibilityOperatorNeedsValue(operator: VisibilityRuleOperator): boolean {
  return VISIBILITY_OPERATORS_NEEDING_VALUE.has(operator);
}

export interface VisibilityRule {
  fieldKey: string;
  source: string;
  operator: VisibilityRuleOperator;
  value?: unknown;
}

/** A rule stored on the element it governs; the element's own key is the target. */
export type ElementVisibilityRule = Omit<VisibilityRule, 'fieldKey'>;

export function isVisibilityRuleOperator(candidate: unknown): candidate is VisibilityRuleOperator {
  return (VISIBILITY_RULE_OPERATORS as readonly unknown[]).includes(candidate);
}

/** The `visibleWhen` list of one schema element, with anything malformed dropped. */
export function parseElementVisibilityRules(raw: unknown): ElementVisibilityRule[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.flatMap((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return [];
    }
    const rule = candidate as Record<string, unknown>;
    if (typeof rule.source !== 'string' || !isVisibilityRuleOperator(rule.operator)) {
      return [];
    }
    const source = rule.source.trim();
    if (!source) {
      return [];
    }
    return [
      {
        source,
        operator: rule.operator,
        ...(rule.value !== undefined ? { value: rule.value } : {}),
      } satisfies ElementVisibilityRule,
    ];
  });
}

/** Every element's own `visibleWhen` rules, flattened into evaluator form. */
export function collectElementVisibilityRules(
  fields: ReadonlyArray<{ key?: unknown; visibleWhen?: unknown }>
): VisibilityRule[] {
  const rules: VisibilityRule[] = [];
  for (const field of fields) {
    if (typeof field?.key !== 'string' || !field.key) {
      continue;
    }
    for (const rule of parseElementVisibilityRules(field.visibleWhen)) {
      rules.push({ ...rule, fieldKey: field.key });
    }
  }
  return rules;
}

export interface VisibilityContext {
  requesterUserId: string | null;
  clientId: string;
  contactId?: string | null;
}

export function parseVisibilityRules(config: Record<string, unknown>): VisibilityRule[] | undefined {
  return Array.isArray(config.visibilityRules)
    ? config.visibilityRules
        .map((candidate) => {
          if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
            return null;
          }

          const rule = candidate as Record<string, unknown>;
          if (
            typeof rule.fieldKey !== 'string' ||
            typeof rule.source !== 'string' ||
            !isVisibilityRuleOperator(rule.operator)
          ) {
            return null;
          }

          return {
            fieldKey: rule.fieldKey.trim(),
            source: rule.source.trim(),
            operator: rule.operator,
            value: rule.value,
          } as VisibilityRule;
        })
        .filter((rule): rule is VisibilityRule => !!rule)
    : undefined;
}

export function validateVisibilityRules(config: Record<string, unknown>): string[] {
  const errors: string[] = [];

  if ('visibilityRules' in config) {
    if (!Array.isArray(config.visibilityRules)) {
      errors.push('visibilityRules must be an array');
    } else {
      for (const [index, rule] of config.visibilityRules.entries()) {
        if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
          errors.push(`visibilityRules[${index}] must be an object`);
          continue;
        }

        const candidate = rule as Record<string, unknown>;
        if (typeof candidate.fieldKey !== 'string' || candidate.fieldKey.trim().length === 0) {
          errors.push(`visibilityRules[${index}].fieldKey is required`);
        }
        if (typeof candidate.source !== 'string' || candidate.source.trim().length === 0) {
          errors.push(`visibilityRules[${index}].source is required`);
        }

        const operator = candidate.operator;
        if (!isVisibilityRuleOperator(operator)) {
          errors.push(
            `visibilityRules[${index}].operator must be one of ${VISIBILITY_RULE_OPERATORS.join(', ')}`
          );
        } else if (visibilityOperatorNeedsValue(operator) && candidate.value === undefined) {
          errors.push(`visibilityRules[${index}].value is required for ${operator}`);
        } else if (
          NUMERIC_VISIBILITY_OPERATORS.has(operator) &&
          !Number.isFinite(Number(candidate.value))
        ) {
          errors.push(`visibilityRules[${index}].value must be a number for ${operator}`);
        }
      }
    }
  }

  return errors;
}

export function resolveVisibilitySourceValue(
  source: string,
  values: Record<string, unknown>,
  context: VisibilityContext
): unknown {
  if (source === 'context.requesterUserId') {
    return context.requesterUserId;
  }
  if (source === 'context.clientId') {
    return context.clientId;
  }
  if (source === 'context.contactId') {
    return context.contactId ?? null;
  }
  if (source.startsWith('payload.')) {
    return values[source.slice('payload.'.length)];
  }
  return values[source];
}

export function evaluateVisibilityRule(rule: VisibilityRule, sourceValue: unknown): boolean {
  switch (rule.operator) {
    case 'equals':
      return sourceValue === rule.value;
    case 'not-equals':
      return sourceValue !== rule.value;
    case 'is-true':
      return sourceValue === true || sourceValue === 'true' || sourceValue === 'on' || sourceValue === '1';
    case 'is-false':
      return (
        sourceValue === false ||
        sourceValue === 'false' ||
        sourceValue === 'off' ||
        sourceValue === '0' ||
        sourceValue === null ||
        sourceValue === undefined ||
        sourceValue === ''
      );
    case 'has-value':
      return sourceValue !== null && sourceValue !== undefined && String(sourceValue).trim().length > 0;
    case 'is-empty':
      return sourceValue === null || sourceValue === undefined || String(sourceValue).trim().length === 0;
    case 'at-most':
    case 'at-least': {
      // Numeric both sides, and an answer that is not a number simply fails the
      // rule rather than hiding everything downstream.
      const left = Number(sourceValue);
      const right = Number(rule.value);
      if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
      return rule.operator === 'at-most' ? left <= right : left >= right;
    }
    default:
      return true;
  }
}

/**
 * Returns the keys of visible fields, in form order. See the module header for the
 * single-pass, top-down semantics.
 *
 * A `section` block owns everything after it until the next section, so hiding a section hides
 * its questions too — the same grouping `groupFormElementsBySection` draws.
 */
export function computeVisibleFieldKeys(
  fields: ReadonlyArray<{ key?: unknown; type?: unknown }>,
  rules: ReadonlyArray<VisibilityRule>,
  values: Record<string, unknown>,
  context: VisibilityContext
): string[] {
  const entries = fields
    .map((field) =>
      typeof field?.key === 'string' && field.key
        ? { key: field.key, isSection: field.type === 'section' }
        : null
    )
    .filter((entry): entry is { key: string; isSection: boolean } => entry !== null);

  if (rules.length === 0) {
    return entries.map((entry) => entry.key);
  }

  const rulesByField = new Map<string, VisibilityRule[]>();
  for (const rule of rules) {
    const existing = rulesByField.get(rule.fieldKey) ?? [];
    existing.push(rule);
    rulesByField.set(rule.fieldKey, existing);
  }

  const effectiveValues: Record<string, unknown> = { ...values };
  const visible: string[] = [];
  let insideHiddenSection = false;

  for (const entry of entries) {
    const fieldRules = rulesByField.get(entry.key);
    const passesOwnRules =
      !fieldRules ||
      fieldRules.every((rule) =>
        evaluateVisibilityRule(rule, resolveVisibilitySourceValue(rule.source, effectiveValues, context))
      );

    if (entry.isSection) {
      insideHiddenSection = !passesOwnRules;
    }

    if (passesOwnRules && (entry.isSection || !insideHiddenSection)) {
      visible.push(entry.key);
    } else {
      // A hidden field counts as empty for every rule evaluated after it.
      delete effectiveValues[entry.key];
    }
  }
  return visible;
}
