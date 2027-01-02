import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  evaluateAlertRules,
  normalizeRmmAlertConditions,
  rmmAlertRuleConditionsSchema,
} from '@alga-psa/shared/rmm/alerts';
import type { NormalizedRmmAlertEvent, RmmAlertRuleRow } from '@alga-psa/shared/rmm/alerts';

const TENANT = '00000000-0000-0000-0000-000000000001';
const INTEGRATION = '00000000-0000-0000-0000-000000000002';
const HOSTILE = '^(a+)+$';
/** 366 characters, ~56,000 instructions: linear under RE2 but still seconds per alert. */
const OVERSIZED = Array(28).fill('[ab]{0,1000}').join('|');

function event(message: string): NormalizedRmmAlertEvent {
  return {
    tenantId: TENANT,
    integrationId: INTEGRATION,
    provider: 'ninjaone',
    kind: 'triggered',
    externalAlertId: 'a-1',
    severity: 'major',
    message,
    occurredAt: '2026-06-12T10:00:00.000Z',
    raw: {},
  };
}

let counter = 0;
/** A row as stored: bypasses the save schema, like rows written before it existed. */
function storedRule(legacyMessagePattern?: string, clauses: RmmAlertRuleRow['conditions']['clauses'] = []): RmmAlertRuleRow {
  counter += 1;
  return {
    tenant: TENANT,
    rule_id: `rule-id-${counter}`,
    integration_id: INTEGRATION,
    name: `rule-${counter}`,
    is_active: true,
    priority_order: counter,
    conditions: { join: 'and', clauses, ...(legacyMessagePattern !== undefined ? { legacyMessagePattern } : {}) },
    actions: { createTicket: true, autoResolveTicket: false, resetAlertOnTicketClose: true },
  };
}

function timed<T>(work: () => T): { result: T; ms: number } {
  const start = performance.now();
  const result = work();
  return { result, ms: performance.now() - start };
}

describe('backtracking patterns', () => {
  it('evaluates a stored ^(a+)+$ against 26 characters without backtracking', () => {
    const { result, ms } = timed(() => evaluateAlertRules([storedRule(HOSTILE)], event(`${'a'.repeat(26)}!`)));
    console.info(`[redos] ^(a+)+$ on 27 characters: ${ms.toFixed(1)} ms`);
    expect(result.rule).toBeNull();
    expect(ms).toBeLessThan(500);
  });

  it('stays linear on a 100,000 character alert', () => {
    const { result, ms } = timed(() => evaluateAlertRules([storedRule(HOSTILE)], event(`${'a'.repeat(100_000)}!`)));
    expect(result.rule).toBeNull();
    expect(ms).toBeLessThan(500);
  });
});

describe('program size', () => {
  it('rejects an oversized pattern on save', () => {
    const parsed = rmmAlertRuleConditionsSchema.safeParse({ messagePattern: OVERSIZED });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]).toEqual(expect.objectContaining({
      params: { messageKey: 'msp/integrations:errors.rmm.validation.messagePatternTooComplex' },
    }));
  });

  it('skips a stored oversized pattern with a warning', () => {
    const next = storedRule();
    const { result, ms } = timed(() => evaluateAlertRules([storedRule(OVERSIZED), next], event('ab'.repeat(2048))));
    expect(result.rule).toBe(next);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('too complex');
    expect(ms).toBeLessThan(500);
  });

  it.each(['.{0,255}offline', 'a{590}', 'disk\\s+[C-Z]:.*(9\\d|100)%'])(
    'accepts %s',
    (pattern) => {
      expect(rmmAlertRuleConditionsSchema.safeParse({ messagePattern: pattern }).success).toBe(true);
    },
  );
});

describe('save validation', () => {
  const cases: Array<[string, string, string]> = [
    ['lookahead', '(?=x)', 'messagePatternUnsupported'],
    ['backreference', '(a)\\1', 'messagePatternUnsupported'],
    ['backspace class', '[\\b]', 'messagePatternUnsupported'],
    ['RE2-only syntax', '(?i)x', 'messagePatternInvalid'],
    ['513 characters', 'a'.repeat(513), 'messagePatternTooComplex'],
    ['repeat above 1000', 'a{1001}', 'messagePatternUnsupported'],
  ];

  it.each(cases)('rejects %s through both keys', (_label, pattern, key) => {
    for (const input of [
      { messagePattern: pattern },
      { join: 'and', clauses: [], legacyMessagePattern: pattern },
    ]) {
      const parsed = rmmAlertRuleConditionsSchema.safeParse(input);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues).toEqual([expect.objectContaining({
        params: { messageKey: `msp/integrations:errors.rmm.validation.${key}` },
      })]);
    }
  });

  it('accepts a 512 character pattern and the now-safe ^(a+)+$', () => {
    expect(rmmAlertRuleConditionsSchema.safeParse({ messagePattern: 'a'.repeat(512) }).success).toBe(true);
    expect(rmmAlertRuleConditionsSchema.safeParse({ messagePattern: HOSTILE }).success).toBe(true);
  });
});

describe('stored unsupported patterns', () => {
  it('skips only that rule, with one warning, and keeps the row readable', () => {
    const unsupported = storedRule('(?=disk)');
    const next = storedRule('disk');
    expect(normalizeRmmAlertConditions(unsupported.conditions).legacyMessagePattern).toBe('(?=disk)');
    expect(normalizeRmmAlertConditions({ messagePattern: '([invalid' }).legacyMessagePattern).toBe('([invalid');

    const result = evaluateAlertRules([unsupported, next], event('disk full'));
    expect(result.rule).toBe(next);
    expect(result.warnings).toEqual([expect.stringContaining(unsupported.rule_id)]);
    expect(result.warnings[0]).toContain('unsupported');
  });
});

describe('leading-zero repeats', () => {
  // Native RegExp repeats on these; RE2 would look for the braces as text.
  it.each(['a{05}', 'a{0,05}', 'a{00}', 'a{01,}', '(?:ab){02}', '[0-9]{03}', '\\d{002,4}?'])(
    'rejects %s on save and skips it at evaluation',
    (pattern) => {
      const parsed = rmmAlertRuleConditionsSchema.safeParse({ messagePattern: pattern });
      expect(parsed.error?.issues).toEqual([expect.objectContaining({
        params: { messageKey: 'msp/integrations:errors.rmm.validation.messagePatternUnsupported' },
      })]);

      const stored = storedRule(pattern);
      const next = storedRule();
      const result = evaluateAlertRules([stored, next], event('aaaaa 12345 ababab'));
      expect(result.rule).toBe(next);
      expect(result.warnings).toEqual([expect.stringContaining('unsupported')]);
      expect(result.warnings[0]).toContain(stored.rule_id);
    },
  );

  // Each means the same in both engines, so it must keep running.
  it.each<[string, string]>([
    ['a{5}', 'aaaaa'],
    ['a{0}b', 'b'],
    ['a{0,5}b', 'aab'],
    ['a{10,}', 'aaaaaaaaaa'],
    ['a\\{05}', 'a{05}'],
    ['a{05\\}', 'a{05}'],
    ['[{05}]', '0'],
    ['[a{05}]x', '{x'],
    ['a{05', 'a{05'],
    ['x{,5}', 'x{,5}'],
    ['x{,05}', 'x{,05}'],
  ])('accepts %s on save and matches it at evaluation', (pattern, message) => {
    expect(new RegExp(pattern).test(message)).toBe(true);
    expect(rmmAlertRuleConditionsSchema.safeParse({ messagePattern: pattern }).success).toBe(true);
    const stored = storedRule(pattern);
    const result = evaluateAlertRules([stored], event(message));
    expect(result.rule).toBe(stored);
    expect(result.warnings).toEqual([]);
  });
});

describe('per-alert work budget', () => {
  it('stops regex rules at the budget while rules without a regex still run', () => {
    const regexRules = Array.from({ length: 300 }, () => storedRule('never-present'));
    const plain = storedRule();
    const result = evaluateAlertRules([...regexRules, plain], event('x'.repeat(2_000)));
    expect(result.rule).toBe(plain);
    // Each rule costs 25,000 fixed units plus program size x 2,000 characters.
    expect(result.warnings.length).toBeGreaterThan(100);
    expect(result.warnings.length).toBeLessThan(300);
    expect(result.warnings.every((warning) => warning.includes('work budget'))).toBe(true);
  });

  it('caps an alert at 200 regex rules even when the text is empty', () => {
    const rules = Array.from({ length: 201 }, () => storedRule('^$'));
    rules.forEach((rule, index) => { rule.conditions.legacyMessagePattern = index < 200 ? 'z' : '^$'; });
    const result = evaluateAlertRules(rules, event(''));
    expect(result.rule).toBeNull();
    expect(result.warnings).toEqual([expect.stringContaining(rules[200].rule_id)]);
  });
});

describe('compile work', () => {
  // Far more distinct patterns than the result cache holds, so every one is a cold compile.
  const distinct = (count: number, make: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => storedRule(make(index)));

  it.each<[string, (index: number) => string]>([
    ['oversized', (index) => `${OVERSIZED}|${index}`],
    ['just over the limit', (index) => `(?:[ab]{0,999})|${index}`],
    ['nested repeats', (index) => `(?:(?:a{30}){30}){30}${index}`],
    ['many Unicode classes', (index) => `${index}|${Array(80).fill('\\p{L}').join('|')}`],
    ['near the size limit', (index) => `${index}.{0,280}x`],
  ])('is bounded per alert for 1,000 distinct %s patterns', (label, make) => {
    const next = storedRule();
    // No letters, so no pattern that does run can match and end the evaluation early.
    const { result, ms } = timed(() => evaluateAlertRules([...distinct(1_000, make), next], event('!!')));
    console.info(`[redos] 1,000 distinct ${label} patterns: ${ms.toFixed(0)} ms`);
    expect(result.rule).toBe(next);
    expect(ms).toBeLessThan(3_000);
  });

  it('does not depend on the cache for which rules run', () => {
    const rules = distinct(400, (index) => `${index}.{0,280}x`);
    const first = evaluateAlertRules(rules, event('offline')).warnings;
    const second = evaluateAlertRules(rules, event('offline')).warnings;
    expect(second).toEqual(first);
    expect(first.length).toBeGreaterThan(0);
  });
});

describe('browser bundle boundary', () => {
  it('keeps re2js out of the contracts import graph', () => {
    const entry = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../shared/rmm/alerts/contracts.ts');
    const seen = new Set<string>();
    const imports: string[] = [];
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, specifier] of readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)) {
        imports.push(specifier);
        if (specifier.startsWith('.')) visit(resolve(dirname(file), `${specifier}.ts`));
      }
    };
    visit(entry);
    expect(imports).not.toContain('re2js');
    expect(imports.some((specifier) => specifier.includes('legacyMessagePattern'))).toBe(false);
  });
});
