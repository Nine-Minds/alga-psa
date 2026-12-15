import type { PredicateOperator } from '@alga-psa/predicates';
import { getFieldElementKind, getFieldType } from '@alga-psa/ui/form-fields';
import {
  VISIBILITY_RULE_OPERATORS,
  isVisibilityRuleOperator,
  visibilityOperatorNeedsValue,
  type VisibilityRule,
  type VisibilityRuleOperator,
} from '@alga-psa/forms';

/** The dialect itself lives in `@alga-psa/forms`; this is the editor's view of it. */
export const VISIBILITY_OPERATORS: VisibilityRuleOperator[] = [...VISIBILITY_RULE_OPERATORS];

/**
 * Visibility rules keep their own operator dialect in storage, and the evaluator in
 * `formVisibility.ts` keeps reading it verbatim — moving published definitions to predicate
 * clauses would rewrite every stored rule for no behaviour change. New rule kinds (phase 3's
 * required-when, option filters) use `PredicateClause` directly; this adapter is how the
 * builder's predicate-shaped editor reads and writes today's dialect.
 */
export const VISIBILITY_OPERATOR_AS_PREDICATE: Readonly<
  Record<VisibilityRuleOperator, PredicateOperator>
> = {
  equals: 'equals',
  'not-equals': 'not_equals',
  // "is true"/"is false" are equality against a boolean once the value is typed.
  'is-true': 'equals',
  'is-false': 'not_equals',
  'has-value': 'is_not_empty',
  'is-empty': 'is_empty',
  'at-most': 'lte',
  'at-least': 'gte',
};

/**
 * The operators a source field's type can be compared with, in the visibility dialect.
 *
 * `is-true` / `is-false` are asking whether a box is ticked, so they belong to a checkbox and
 * nowhere else — the predicate adapter alone cannot tell, because it maps them onto `equals` /
 * `not_equals`, which every type supports. An unknown type *name* keeps the whole dialect: a
 * rule stored against a type this build does not know must still round-trip. No type at all is
 * a `context.*` source — a requester, client or contact identifier — which is compared as text.
 */
const CHECKBOX_ONLY_OPERATORS: ReadonlySet<VisibilityRuleOperator> = new Set(['is-true', 'is-false']);

/** What a source with no field type offers: identifiers compare and can be absent, nothing ticks. */
const TYPELESS_SOURCE_OPERATORS: VisibilityRuleOperator[] = [
  'equals',
  'not-equals',
  'has-value',
  'is-empty',
];

/** Comparing scores only makes sense where the answer is a number. */
const NUMERIC_ONLY_OPERATORS: ReadonlySet<VisibilityRuleOperator> = new Set(['at-most', 'at-least']);

export function getVisibilityOperatorsForType(type: unknown): VisibilityRuleOperator[] {
  const definition = getFieldType(type);
  if (!definition) {
    return typeof type === 'string' && type.trim().length > 0
      ? VISIBILITY_OPERATORS
      : TYPELESS_SOURCE_OPERATORS;
  }
  if (definition.key === 'checkbox') {
    // A box always holds an answer, so "has a value" and "is empty" say nothing about it.
    return ['is-true', 'is-false', 'equals', 'not-equals'];
  }
  const supported = new Set<PredicateOperator>(definition.operators);
  return VISIBILITY_OPERATORS.filter(
    (operator) =>
      !CHECKBOX_ONLY_OPERATORS.has(operator) &&
      (!NUMERIC_ONLY_OPERATORS.has(operator) || definition.valueShape === 'number') &&
      supported.has(VISIBILITY_OPERATOR_AS_PREDICATE[operator])
  );
}

export interface VisibilityCandidateField {
  key?: unknown;
  type?: unknown;
}

/**
 * The elements that can be read by a rule: answer-carrying inputs only. A display block can be
 * shown or hidden, but it holds no value, so it is never a rule source.
 */
export function getVisibilitySourceFields<T extends VisibilityCandidateField>(
  fields: readonly T[]
): T[] {
  return fields.filter(
    (field) => typeof field?.key === 'string' && getFieldElementKind(field.type) === 'input'
  );
}

export const VISIBILITY_CONTEXT_SOURCES = [
  'context.requesterUserId',
  'context.clientId',
  'context.contactId',
] as const;

export function operatorNeedsValue(operator: VisibilityRuleOperator): boolean {
  return visibilityOperatorNeedsValue(operator);
}

function isRuleFor(candidate: unknown, fieldKey: string): boolean {
  return (
    !!candidate &&
    typeof candidate === 'object' &&
    !Array.isArray(candidate) &&
    typeof (candidate as Record<string, unknown>).fieldKey === 'string' &&
    ((candidate as Record<string, unknown>).fieldKey as string).trim() === fieldKey
  );
}

/** The valid rules in `config.visibilityRules` that target `fieldKey`. */
export function getFieldVisibilityRules(
  config: Record<string, unknown>,
  fieldKey: string
): VisibilityRule[] {
  if (!Array.isArray(config.visibilityRules)) {
    return [];
  }
  return config.visibilityRules
    .filter((candidate) => isRuleFor(candidate, fieldKey))
    .flatMap((candidate) => {
      const rule = candidate as Record<string, unknown>;
      if (typeof rule.source !== 'string' || !isVisibilityRuleOperator(rule.operator)) {
        return [];
      }
      return [
        {
          fieldKey,
          source: rule.source.trim(),
          operator: rule.operator as VisibilityRuleOperator,
          ...(rule.value !== undefined ? { value: rule.value } : {}),
        },
      ];
    });
}

/**
 * Returns a copy of `config` where only `fieldKey`'s rules are replaced. Everything else
 * (contextDefaults, unknown keys, other fields' rules and their order) is preserved.
 */
export function replaceFieldVisibilityRules(
  config: Record<string, unknown>,
  fieldKey: string,
  rules: VisibilityRule[]
): Record<string, unknown> {
  const existing = Array.isArray(config.visibilityRules) ? config.visibilityRules : [];
  const others = existing.filter((candidate) => !isRuleFor(candidate, fieldKey));
  const next = [...others, ...rules.map((rule) => ({ ...rule, fieldKey }))];
  const { visibilityRules: _previous, ...rest } = config;
  return next.length > 0 ? { ...rest, visibilityRules: next } : rest;
}
