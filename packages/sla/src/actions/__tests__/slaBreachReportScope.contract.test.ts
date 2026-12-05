import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const report = readFileSync(resolve(__dirname, '../slaBreachReportActions.ts'), 'utf8');
const dashboard = readFileSync(resolve(__dirname, '../slaReportingActions.ts'), 'utf8');

/**
 * The SLA reports' access and visibility contract, asserted in source because
 * both properties are easy to lose in a refactor and expensive to notice: a
 * report that stops narrowing shows one client's tickets to another, and a
 * drill narrowed differently from its aggregate lists a ticket whose count the
 * reader cannot reconcile.
 */
describe('SLA breach report access and visibility contract', () => {
  it('gates every read on an internal user holding reports:read and ticket:read, plus the tier floor', () => {
    expect(report).toContain("if (user.user_type !== 'internal')");
    expect(report).toContain("hasPermission(user, 'reports', 'read', knex)");
    expect(report).toContain("hasPermission(user, 'ticket', 'read', knex)");
    expect(report).toContain("tierAtLeast(await resolveTenantTier(tenant), 'pro')");
    // The policy-configuration permission is NOT what governs reading outcomes.
    expect(report).not.toContain("'sla_policy'");
    // Both exported actions run the same guard.
    expect(report.match(/assertCanReadSlaBreachReport\(user, tenant, knex\)/g)).toHaveLength(2);
  });

  it('narrows the aggregate AND the drill through client scope and ticket read scope', () => {
    expect(report.match(/clientScopedTenantDb\(trx, tenant, user, \{/g)).toHaveLength(2);
    expect(report.match(/reportId: 'sla\.breach_rate'/g)).toHaveLength(2);
    expect(report.match(/await narrowTicketQueryToReadable\(trx, readScope, query, 't'\)/g)).toHaveLength(2);
    // Narrowing is applied before the aggregate is shaped, so the count behind a
    // rate and the drill rows are the same set of tickets.
    expect(report.indexOf('narrowTicketQueryToReadable')).toBeLessThan(report.indexOf('COUNT(*) as ticket_count'));
  });

  it('counts response and resolution against their own denominators and never truncates rows', () => {
    expect(report).toContain('SUM(CASE WHEN t.sla_response_met IS NOT NULL THEN 1 ELSE 0 END) as response_total');
    expect(report).toContain('SUM(CASE WHEN t.sla_resolution_met IS NOT NULL THEN 1 ELSE 0 END) as resolution_total');
    // A rate over nothing is "not measured", never 0%.
    expect(report).toContain('breachRate: measured > 0 ? Math.round((failed / measured) * 1000) / 10 : null');
    // No limit(10) on the aggregate: the eleventh technician is still a row.
    expect(report).not.toMatch(/\.limit\(10\)/);
  });

  it('reports the drill cap instead of silently dropping rows', () => {
    // One row past the cap is read so "there are more" is a fact, not a guess.
    expect(report).toContain('.limit(limit + 1)');
    expect(report).toContain('const truncated = rows.length > limit;');
    expect(report).toContain('return { rows: mapped, truncated };');
  });

  it('keeps the per-employee row scope expressible as one predicate', () => {
    expect(report).toContain("if (rowScope === 'own') query.where('t.assigned_to', user.user_id)");
  });

  it('applies the same rule to the SLA settings dashboard actions', () => {
    expect(dashboard).toContain('async function assertCanReadSlaReports(');
    expect(dashboard).toContain("hasPermission(user, 'reports', 'read', knex)");
    expect(dashboard).toContain("hasPermission(user, 'ticket', 'read', knex)");
    // Every exported dashboard read runs it — including the two the overview
    // calls, which a portal user could otherwise invoke directly.
    for (const action of [
      'getSlaComplianceRate',
      'getAverageTimesMetrics',
      'getBreachRateByPriority',
      'getBreachRateByTechnician',
      'getBreachRateByClient',
      'getSlaTrend',
      'getRecentBreaches',
      'getTicketsAtRisk',
      'getSlaOverview',
    ]) {
      const start = dashboard.indexOf(`export const ${action} = withAuth(`);
      expect(start, `${action} is exported`).toBeGreaterThanOrEqual(0);
      const next = dashboard.indexOf('export const ', start + 10);
      const body = dashboard.slice(start, next === -1 ? undefined : next);
      expect(body, `${action} checks the reporting permissions`).toContain('await assertCanReadSlaReports(user, db);');
    }
  });

  /**
   * The dashboard's refusal has to cross the Server Action boundary as data.
   * Next redacts a thrown error's message in production, so a page that reads
   * `error.message` tells a technician without `reports:read` that the
   * dashboard "could not load" — which sends them to support instead of to
   * their administrator.
   */
  it('exposes the dashboard rule as a returned boolean, from the same single rule', () => {
    expect(dashboard).toContain('export const canReadSlaReports = withAuth(');
    expect(dashboard).toContain('return (await slaReportRefusal(user, knex)) === null;');
    // One rule, used by both the assert and the predicate — they cannot drift.
    expect(dashboard).toContain('const refusal = await slaReportRefusal(user, knex);');
    // The predicate must not swallow real failures as refusals.
    expect(dashboard).not.toMatch(/canReadSlaReports[\s\S]{0,400}catch/);
  });
});
