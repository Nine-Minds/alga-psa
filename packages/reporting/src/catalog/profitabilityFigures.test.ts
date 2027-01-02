import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerBuiltinRuleResolver,
  resetBuiltinRuleResolversForTests,
} from '@alga-psa/authorization/kernel';
import { resolveProfitabilityFigures } from './profitabilityFigures';

const readScope = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/authorization/readScope', () => ({ resolveNarrowedReadScope: readScope }));

const rule = (redactedFields: unknown[], extra: Record<string, unknown> = {}) => ({
  id: 'rule', resource: 'billing', action: 'read', templateKey: 'own', redactedFields, ...extra,
});
const sensitive = { constraintKey: 'hide_sensitive_fields' };

const resolve = () =>
  resolveProfitabilityFigures({} as never, { tenant: 'tenant', user: { user_id: 'user' } });
const resolveRules = (...bundleRules: unknown[]) => {
  readScope.mockResolvedValue({ subject: { userId: 'user' }, bundleRules });
  return resolve();
};

beforeEach(() => { readScope.mockReset(); });
afterEach(() => resetBuiltinRuleResolversForTests());

describe('resolveProfitabilityFigures', () => {
  it('is full when nothing narrows the subject', async () => {
    readScope.mockResolvedValue(null);
    expect(await resolve()).toBe('full');
    expect(readScope).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resourceType: 'billing' }));
  });

  it.each([
    'margin', 'internal_cost', 'cost', 'cost_rate', 'laborCost', 'material_cost', 'cogs', 'marginPct',
    'margin_percentage', 'gross_margin', 'profit', 'billing.margin', 'values.margin', 'fields.margin',
    'billing.internalCost', '*.margin', 'uncosted_minutes', 'costRatesConfigured',
  ])('hides cost for %s', async (field) => {
    expect(await resolveRules(rule([field]))).toBe('cost-hidden');
  });

  it.each([
    '*', 'fields', 'billing', 'billing.*', 'values.billing', 'values.*', 'revenue', 'billing.revenue',
    'net_amount', 'total_price', 'totalAmount', 'hours', 'total_minutes', 'billableMinutes',
    'effectiveHourlyRate', 'client_id', 'clientName',
  ])('refuses for %s', async (field) => {
    expect(await resolveRules(rule([field]))).toBe('refused');
  });

  it.each(['internal_notes', 'title', 'billing.title', 'quote.margin'])('is full for %s', async (field) => {
    expect(await resolveRules(rule([field], sensitive))).toBe('full');
  });

  it('hides cost for a sensitive-field rule that lists nothing', async () => {
    expect(await resolveRules(rule([], sensitive))).toBe('cost-hidden');
  });

  it('is full for a rule with neither a list nor the constraint', async () => {
    expect(await resolveRules(rule([]))).toBe('full');
  });

  it('combines several rules, the strictest winning', async () => {
    expect(await resolveRules(rule(['internal_notes']), rule(['margin']))).toBe('cost-hidden');
    expect(await resolveRules(rule(['margin']), rule(['revenue']))).toBe('refused');
  });

  it('reads only billing:read rules', async () => {
    expect(await resolveRules(
      rule(['revenue'], { resource: 'ticket' }),
      rule(['margin'], { action: 'approve' }),
    )).toBe('full');
  });

  it('includes fields a built-in resolver closes', async () => {
    registerBuiltinRuleResolver({
      id: 'test-closed-billing-field',
      appliesTo: () => true,
      resolveRules: () => [],
      closedFields: (input) => (input.resource.type === 'billing' ? ['cost_rate'] : []),
    });
    expect(await resolveRules()).toBe('cost-hidden');
  });

  it('throws on a malformed entry rather than answering', async () => {
    await expect(resolveRules(rule(['internal_notes', 7]))).rejects.toThrow('could not be evaluated');
  });

  it('propagates a load fault', async () => {
    readScope.mockRejectedValue(new Error('rules unavailable'));
    await expect(resolve()).rejects.toThrow('rules unavailable');
  });
});
