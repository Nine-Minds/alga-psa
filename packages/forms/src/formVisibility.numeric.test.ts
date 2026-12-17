/**
 * The numeric operators a rating survey needs: "ask why only when the score is
 * at most 2". One table decides what parses, what validates and what evaluates.
 */
import { describe, expect, it } from 'vitest';

import {
  NUMERIC_VISIBILITY_OPERATORS,
  VISIBILITY_RULE_OPERATORS,
  computeVisibleFieldKeys,
  evaluateVisibilityRule,
  isVisibilityRuleOperator,
  parseElementVisibilityRules,
  validateVisibilityRules,
  visibilityOperatorNeedsValue,
} from './formVisibility';

const context = { requesterUserId: null, clientId: 'c', contactId: null };

describe('the operator table', () => {
  it('is the one list every entry point reads', () => {
    expect([...VISIBILITY_RULE_OPERATORS]).toEqual([
      'equals',
      'not-equals',
      'is-true',
      'is-false',
      'has-value',
      'is-empty',
      'at-most',
      'at-least',
    ]);
    for (const operator of VISIBILITY_RULE_OPERATORS) {
      expect(isVisibilityRuleOperator(operator), operator).toBe(true);
    }
    expect(isVisibilityRuleOperator('at-most-ish')).toBe(false);
    expect([...NUMERIC_VISIBILITY_OPERATORS]).toEqual(['at-most', 'at-least']);
    expect(visibilityOperatorNeedsValue('at-most')).toBe(true);
    expect(visibilityOperatorNeedsValue('has-value')).toBe(false);
  });

  it('parses a numeric rule off an element', () => {
    expect(parseElementVisibilityRules([{ source: 'rating', operator: 'at-most', value: 2 }])).toEqual([
      { source: 'rating', operator: 'at-most', value: 2 },
    ]);
  });

  it('insists a numeric rule carries a number', () => {
    expect(
      validateVisibilityRules({
        visibilityRules: [{ fieldKey: 'why', source: 'rating', operator: 'at-least' }],
      }),
    ).toEqual(['visibilityRules[0].value is required for at-least']);
    expect(
      validateVisibilityRules({
        visibilityRules: [{ fieldKey: 'why', source: 'rating', operator: 'at-most', value: 'low' }],
      }),
    ).toEqual(['visibilityRules[0].value must be a number for at-most']);
    expect(
      validateVisibilityRules({
        visibilityRules: [{ fieldKey: 'why', source: 'rating', operator: 'at-most', value: 2 }],
      }),
    ).toEqual([]);
  });
});

describe('numeric evaluation', () => {
  const rule = (operator: 'at-most' | 'at-least', value: unknown) =>
    ({ fieldKey: 'why', source: 'rating', operator, value }) as const;

  it('compares numerically, including a numeric string answer', () => {
    expect(evaluateVisibilityRule(rule('at-most', 2), 1)).toBe(true);
    expect(evaluateVisibilityRule(rule('at-most', 2), 2)).toBe(true);
    expect(evaluateVisibilityRule(rule('at-most', 2), 3)).toBe(false);
    expect(evaluateVisibilityRule(rule('at-most', 2), '2')).toBe(true);
    // Lexical comparison would call "10" at most "9"; numeric does not.
    expect(evaluateVisibilityRule(rule('at-most', 9), '10')).toBe(false);
    expect(evaluateVisibilityRule(rule('at-least', 4), 10)).toBe(true);
    expect(evaluateVisibilityRule(rule('at-least', 4), 3)).toBe(false);
  });

  it('fails the rule rather than hiding the form when either side is not a number', () => {
    expect(evaluateVisibilityRule(rule('at-most', 2), undefined)).toBe(false);
    expect(evaluateVisibilityRule(rule('at-most', 2), 'terrible')).toBe(false);
    expect(evaluateVisibilityRule(rule('at-least', 'two'), 5)).toBe(false);
  });

  it('gates a follow-up question on a low score', () => {
    const fields = [{ key: 'rating', type: 'number' }, { key: 'why', type: 'long-text' }];
    const rules = [rule('at-most', 2)];
    expect(computeVisibleFieldKeys(fields, rules, { rating: 2 }, context)).toEqual(['rating', 'why']);
    expect(computeVisibleFieldKeys(fields, rules, { rating: 5 }, context)).toEqual(['rating']);
  });
});
