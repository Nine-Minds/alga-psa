import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRmmAlertRule,
  listRmmAlertRules,
  updateRmmAlertRule,
} from './rmmAlertRuleActions';

const db = vi.hoisted(() => ({
  rows: [] as unknown[],
  insert: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@alga-psa/db', () => {
  const query = () => {
    const builder = {
      where: () => builder,
      orderBy: async () => db.rows,
      max: () => builder,
      first: async () => ({ integration_id: 'integration', max_order: 0 }),
      insert: (values: object) => {
        db.insert(values);
        return { returning: async () => [values] };
      },
      update: (values: object) => {
        db.update(values);
        return { returning: async () => [values] };
      },
    };
    return builder;
  };
  return {
    createTenantKnex: async () => ({ knex: {}, tenant: 'tenant-123' }),
    tenantDb: () => ({ table: query }),
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => async (...args: any[]) => fn({ id: 'user-1' }, { tenant: 'tenant-123' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));

const INTEGRATION = '00000000-0000-4000-8000-000000000002';
const ERRORS = 'msp/integrations:errors.rmm.validation';

const storedRow = (rule_id: string, legacyMessagePattern?: string) => ({
  rule_id,
  conditions: { join: 'and', clauses: [], ...(legacyMessagePattern !== undefined ? { legacyMessagePattern } : {}) },
});

beforeEach(() => {
  db.rows = [];
  db.insert.mockClear();
  db.update.mockClear();
});

describe('saving a rule with a rejected message pattern', () => {
  const rejected: Array<[string, string, string]> = [
    ['lookahead', '(?=x)', 'messagePatternUnsupported'],
    ['backreference', '(a)\\1', 'messagePatternUnsupported'],
    ['513 characters', 'a'.repeat(513), 'messagePatternTooComplex'],
  ];
  const shapes: Array<[string, (pattern: string) => any]> = [
    ['messagePattern', (messagePattern) => ({ messagePattern })],
    ['legacyMessagePattern', (legacyMessagePattern) => ({ join: 'and', clauses: [], legacyMessagePattern })],
  ];
  const cases = rejected.flatMap(([label, pattern, key]) =>
    shapes.map(([shape, conditions]) => ({ label, shape, conditions: conditions(pattern), key })));

  it.each(cases)('create rejects a $label through $shape without writing', async ({ conditions, key }) => {
    const result = await createRmmAlertRule({
      integrationId: INTEGRATION,
      name: 'Rule',
      conditions,
      actions: {},
    });

    expect(result).toMatchObject({ success: false, messageKey: `${ERRORS}.${key}` });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each(cases)('update rejects a $label through $shape without writing', async ({ conditions, key }) => {
    const result = await updateRmmAlertRule({ ruleId: 'rule', conditions });

    expect(result).toMatchObject({ success: false, messageKey: `${ERRORS}.${key}` });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('still toggles a rule whose stored pattern is rejected', async () => {
    db.rows = [storedRow('rule', '(?=x)')];

    const result = await updateRmmAlertRule({ ruleId: 'rule', isActive: false });

    expect(result.success).toBe(true);
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(db.update.mock.calls[0][0]).toMatchObject({ is_active: false });
    expect(db.update.mock.calls[0][0]).not.toHaveProperty('conditions');
  });
});

describe('listRmmAlertRules patternIssue', () => {
  it('flags rejected stored patterns and returns every row', async () => {
    db.rows = [
      storedRow('invalid', '([invalid'),
      storedRow('unsupported', '(?=x)'),
      storedRow('too-complex', 'a'.repeat(513)),
      storedRow('valid', 'disk.*full'),
      storedRow('no-pattern'),
      { rule_id: 'unreadable', conditions: { nonsense: true } },
    ];

    const result = await listRmmAlertRules({ integrationId: INTEGRATION });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.map((rule) => [rule.rule_id, rule.patternIssue])).toEqual([
      ['invalid', 'invalid'],
      ['unsupported', 'unsupported'],
      ['too-complex', 'too_complex'],
      ['valid', undefined],
      ['no-pattern', undefined],
      ['unreadable', undefined],
    ]);
  });

  it('bounds compile work for 1,000 distinct patterns with a cold cache', async () => {
    // Each passes the size estimate and really compiles, unlike an oversized one.
    // Costs more compile budget than any row before it can leave over.
    const sentinel = storedRow('past-budget', '(?=x)a{900}');
    db.rows = [sentinel];
    const alone = await listRmmAlertRules({ integrationId: INTEGRATION });
    expect(alone).toMatchObject({ success: true, data: [{ patternIssue: 'unsupported' }] });

    db.rows = [
      ...Array.from({ length: 1_000 }, (_, index) => storedRow(`rule-${index}`, `${index}.{0,280}x`)),
      // Flagged on its own above; unflagged here only because the budget ran out.
      sentinel,
    ];

    const start = performance.now();
    const result = await listRmmAlertRules({ integrationId: INTEGRATION });
    const ms = performance.now() - start;
    console.info(`[redos] listing 1,000 distinct patterns: ${ms.toFixed(0)} ms`);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toHaveLength(1_001);
    expect(result.data[1_000].patternIssue).toBeUndefined();
    expect(ms).toBeLessThan(3_000);
  });
});
