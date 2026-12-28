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
  /**
   * One gate, the catalog's `sla-breach` entry: internal-only, the product, the plan floor and
   * `reports:read` + `ticket:read`. Asserted in source because both exported actions must run it —
   * the drill is as much a read of other clients' tickets as the aggregate is.
   */
  it('gates both reads on its catalog entry rather than a guard of its own', () => {
    expect(report.match(/assertReportAccess\(user as IUserWithRoles, tenant, SLA_BREACH_REPORT_ID, knex\)/g))
      .toHaveLength(2);
    expect(report).not.toContain('assertCanReadSlaBreachReport');
    expect(report).not.toContain('resolveTenantTier');
    // The policy-configuration permission is NOT what governs reading outcomes.
    expect(report).not.toContain("'sla_policy'");
  });

  it('narrows the aggregate AND the drill through client scope and ticket read scope', () => {
    expect(report.match(/clientScopedTenantDb\(trx, tenant, user, \{/g)).toHaveLength(2);
    expect(report.match(/reportId: 'sla\.breach_rate'/g)).toHaveLength(2);
    expect(report.match(/await restrictVisibleTickets\(trx, tenant, user, query\)/g)).toHaveLength(1);
    expect(report).toContain('await projectReadableTicketRows(trx, tenant, user, rows.slice(0, limit), requestCache)');
    expect(report).toContain("await narrowTicketQueryToReadable(trx, readScope, query, 't')");
    expect(report).not.toContain('rowScope: z.');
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

  /**
   * The settings dashboard's own actions answer for the sibling `sla` entry, which carries the same
   * permission pair. Before this pair of cards those actions checked `withAuth` alone, so any
   * authenticated user — a portal user invoking the server action directly included — could read
   * tenant-wide SLA statistics. Every exported read now runs the gate, including the ones the overview
   * composes, which were the directly-invokable hole.
   */
  it('applies the same catalog rule to the SLA settings dashboard actions', () => {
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
      expect(body, `${action} asserts against its catalog entry`).toContain(
        "await reportAccessRefusal(user, tenant, 'sla', db)",
      );
    }
  });

  /**
   * The dashboard's refusal has to cross the Server Action boundary as data: Next redacts a thrown
   * error's message in production, so a dashboard that read `error.message` would tell a technician
   * without `reports:read` that it "could not load" — sending them to support rather than to their
   * administrator. `reportAccessRefusal` is the returned-value half of the same gate.
   */
  it('returns the dashboard refusal rather than throwing it', () => {
    expect(dashboard).toContain('const refused = await reportAccessRefusal(user, tenant, ');
    expect(dashboard).toContain('if (refused) return refused;');
  });
});
