// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPORT_CATALOG, type ReportId } from './reportCatalog';

const repoRoot = resolve(__dirname, '../../../..');
const read = (relativePath: string) => readFileSync(resolve(repoRoot, relativePath), 'utf8');

/**
 * Where each catalog entry is enforced on the server.
 *
 * The point of the catalog is that permissions are decided once and applied everywhere, so this table
 * is the proof: every report names the module whose data action has to assert against its id. A new report added without wiring its action in fails the completeness check below.
 */
const ENFORCED_IN: Record<ReportId, string> = {
  'client-service-summary': 'packages/reporting/src/actions/clientServiceSummaryActions.ts',
  'ticket-workload': 'packages/reporting/src/actions/helpdeskReportActions.ts',
  'ticket-aging': 'packages/reporting/src/actions/helpdeskReportActions.ts',
  'email-channel-health': 'packages/reporting/src/actions/helpdeskReportActions.ts',
  'time-utilization': 'packages/reporting/src/actions/helpdeskReportActions.ts',
  'team-performance': 'packages/reporting/src/actions/helpdeskReportActions.ts',
  'employee-utilization': 'packages/reporting/src/actions/helpdeskReportActions.ts',
  'project-hours': 'packages/reporting/src/actions/projectReportActions.ts',
  sla: 'packages/sla/src/actions/slaReportingActions.ts',
  'sla-breach': 'packages/sla/src/actions/slaBreachReportActions.ts',
  'csat-dashboard': 'packages/surveys/src/actions/survey-actions/surveyDashboardActions.ts',
  'csat-analytics': 'packages/surveys/src/actions/survey-actions/surveyAnalyticsActions.ts',
  'contract-reports': 'packages/billing/src/actions/contractReportActions.ts',
  profitability: 'packages/billing/src/actions/profitabilityReportActions.ts',
  'spend-by-billing-profile': 'packages/billing/src/actions/billingProfileReportActions.ts',
  'deferred-revenue': 'packages/reporting/src/actions/report-actions/getDeferredRevenueReport.ts',
  'ar-aging': 'packages/billing/src/actions/arAgingReportActions.ts',
  'opportunity-pipeline': 'packages/opportunities/src/actions/reportActions.ts',
  'inventory-margin': 'packages/inventory/src/actions/inventoryReportingActions.ts',
  'inventory-write-offs': 'packages/inventory/src/actions/inventoryReportingActions.ts',
  'inventory-ghost-usage': 'packages/inventory/src/actions/ghostUsageActions.ts',
  'inventory-value': 'packages/inventory/src/actions/inventoryReportingActions.ts',
  'warranty-aging': 'packages/reporting/src/actions/assetReportActions.ts',
};

describe('every catalog report is enforced in its data action', () => {
  it('covers the whole catalog — a new report cannot be added without an enforcement site', () => {
    expect(Object.keys(ENFORCED_IN).sort()).toEqual(REPORT_CATALOG.map((entry) => entry.id).sort());
  });

  it.each(REPORT_CATALOG.map((entry) => [entry.id, ENFORCED_IN[entry.id]] as const))(
    '%s asserts against its catalog entry',
    (reportId, relativePath) => {
      const source = read(relativePath);

      // Either form carries internal-only, every required permission, the tier floor, and the
      // unrestricted-only refusal; `reportAccessRefusal` is the variant for actions that return
      // an error shape rather than throwing.
      expect(
        source.includes(`'${reportId}'`) &&
          (source.includes('assertReportAccess(') || source.includes('reportAccessRefusal(')),
      ).toBe(true);
    },
  );

  it('leaves no report action gating on reports:read alone, which is what the old gate did', () => {
    for (const relativePath of new Set(Object.values(ENFORCED_IN))) {
      const source = read(relativePath);
      expect(source, relativePath).not.toContain('assertCanReadReports');
    }
  });
});

describe('the hosted reports cover the last day of the window they name', () => {
  /**
   * The bounds the hub hands a hosted report are *inclusive* calendar days, and these two paths take
   * them as query parameters instead of going through `rangeConditionSql`. A bare `YYYY-MM-DD` compared
   * `<=` against a timestamptz column is promoted to that day's midnight, so the figures quietly
   * excluded the last day of the window the header named — on the default preset, today.
   */
  const END_BOUND = [
    ['packages/surveys/src/services/SurveyAnalyticsService.ts', 'filters.endDate', 2],
  ] as const;

  it.each(END_BOUND)('%s compares its end bound exclusively', (relativePath, bound, occurrences) => {
    const source = read(relativePath);
    const pattern = new RegExp(`'<', reportMidnight\\(tenant(?:Id)?, exclusiveEndBound\\(${bound.replace('.', '\\.')}\\)`, 'g');
    expect(source.match(pattern) ?? [], relativePath).toHaveLength(occurrences);
    // The form that drops the day: a bare inclusive day on the closed side of the comparison.
    expect(source, relativePath).not.toContain(`'<=', ${bound}`);
  });
});

describe('client-scope narrowing per the catalog declaration', () => {
  const NARROWED_BY = {
    'packages/reporting/src/actions/helpdeskReportActions.ts': 'clientScopedTenantDb',
    'packages/reporting/src/actions/projectReportActions.ts': 'clientScopedTenantDb',
    'packages/sla/src/actions/slaReportingActions.ts': 'resolveTicketPopulationScope',
    'packages/surveys/src/actions/survey-actions/surveyDashboardActions.ts': 'clientScopedTenantDb',
    'packages/surveys/src/actions/survey-actions/surveyAnalyticsActions.ts': 'clientScopedTenantDb',
    'packages/billing/src/actions/contractReportActions.ts': 'clientScopedTenantDb',
    'packages/opportunities/src/actions/reportActions.ts': 'clientScopedTenantDb',
    // Ghost usage pushes the scope predicate onto its ticket root instead of wrapping the handle,
    // because its queries are hand-built rather than started from a tenant handle.
    'packages/inventory/src/actions/ghostUsageActions.ts': 'ghostTicketNarrowing',
    // ...and the inventory dashboard's ghost tile counts the same funnel, so it asks with the same
    // predicate: a tenant-wide count beside the narrowed list it clicks through to would disclose
    // tickets the viewer may not read.
    'packages/inventory/src/lib/dashboardQueries.ts': 'ghostTicketNarrowing',
    'packages/inventory/src/lib/ghostUsageScope.ts': 'resolveTicketPopulationScope',
    // Spend takes one client id, so narrowing it is the per-client scope check.
    'packages/billing/src/actions/billingProfileReportActions.ts': 'clientOutOfScopeError',
    // Warranty aging reads `assets`, which is client-keyed, so it narrows through the scoped handle
    // and refuses an out-of-scope client id rather than answering with an empty fleet.
    'packages/reporting/src/actions/assetReportActions.ts': 'clientScopedTenantDb',
  } as const;

  it.each(Object.entries(NARROWED_BY))('%s narrows reads to the viewer\'s clients', (relativePath, marker) => {
    expect(read(relativePath)).toContain(marker);
  });

  it('keeps every narrowed helpdesk report reading through the scoped handle', () => {
    const source = read('packages/reporting/src/actions/helpdeskReportActions.ts');
    expect(source.match(/clientScopedTenantDb\(knex, tenant, user, \{/g) ?? []).toHaveLength(2);
    expect(source).toContain('openTimeEntryReportPopulation(knex, tenant, user)');
    const timeEntries = read('shared/lib/ticketQuery/ticketTimeEntries.ts');
    expect(timeEntries).toContain('resolveClientReadScope(knex, {');
    expect(timeEntries).toContain('clientRead.apply(builder)');
    expect(source.match(/resolveTicketPopulationScope\(knex, tenant, user,/g) ?? []).toHaveLength(4);
  });

  it('refuses the unnarrowable reports for a restricted viewer rather than narrowing them', () => {
    // Deferred revenue and the three MSP-stock inventory reports are declared unrestricted-only, and the
    // single assertion is what turns that declaration into a refusal.
    expect(read('packages/reporting/src/actions/report-actions/getDeferredRevenueReport.ts')).toContain(
      "assertReportAccess(user, tenant, 'deferred-revenue', knex)",
    );
    const inventory = read('packages/inventory/src/actions/inventoryReportingActions.ts');
    expect(inventory).toContain("'inventory-margin'");
    expect(inventory).toContain("'inventory-write-offs'");
    expect(inventory).toContain("'inventory-value'");
    // And the catalogued refusal reaches the UI as a localised message, not a raw throw.
    expect(inventory).toContain('reportingActionErrorFrom(error)');
  });
});

describe('roster-or-self on the people reports', () => {
  const source = read('packages/reporting/src/actions/helpdeskReportActions.ts');

  it('branches on the timesheet rule, not on reports:read', () => {
    // Seeing someone else's time needs `time_sheet:approve`; `read_all` only widens it from the
    // managed team to the tenant. Reading `read_all` alone would invert the intent, because the
    // default grants give it to Technician and withhold it from Manager.
    const gate = read('shared/lib/ticketQuery/ticketReportRoster.ts');
    expect(gate).toContain("hasPermission(user, 'time_sheet', 'approve', knex)");
    expect(gate).toContain("hasPermission(user, 'time_sheet', 'read_all', knex)");
  });

  it('resolves the roster scope in exactly the three reports that declare it', () => {
    const declared = REPORT_CATALOG.filter((entry) => entry.employeeScope === 'roster-or-self').map(
      (entry) => entry.id,
    );
    expect(declared).toEqual(['time-utilization', 'team-performance', 'employee-utilization']);
    expect(source.match(/resolveRosterScope\(user, knex\)/g) ?? []).toHaveLength(1);
    expect(source).toContain('openTimeEntryReportPopulation(knex, tenant, user)');
    expect(read('shared/lib/ticketQuery/ticketTimeEntries.ts')).toContain('resolveRosterScope(user, knex)');
    expect(source).toContain("resolveTicketPopulationScope(knex, tenant, user, 'roster')");
    expect(read('shared/lib/ticketQuery/ticketPopulationScope.ts')).toContain("scope === 'roster' ? await resolveRosterScope(user, knex)");
  });

  it('echoes whose work the figures cover, so a narrowed pane can say so', () => {
    // Not just "self": a team approver's figures are their team's, which reads as the tenant's
    // unless the payload carries the distinction out to the UI.
    expect(source).toContain('rosterScope: roster.scope');
    expect(source).toContain("rosterScope: scope.roster?.scope ?? 'all'");
    expect(source).toContain('roster.scope);');
  });
});
