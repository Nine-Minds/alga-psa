import { describe, expect, it } from 'vitest';
import {
  accessibleReports,
  catalogPermissions,
  permissionKey,
  reportRefusalFor,
  type ReportAccessSubject,
} from './reportAccess';
import {
  findReport,
  INVENTORY_HAS_NO_PLAN_FLOOR,
  isUnrestrictedOnly,
  REPORT_CATALOG,
  reportScopeResources,
  type ReportId,
  type ReportScopeResource,
} from './reportCatalog';

/** An internal user holding every permission the catalog asks for, on the top tier. */
function subject(overrides: Partial<ReportAccessSubject> = {}): ReportAccessSubject {
  return {
    userType: 'internal',
    product: 'psa',
    tier: 'pro',
    grantedPermissions: new Set(catalogPermissions().map(permissionKey)),
    narrowedResources: new Set<ReportScopeResource>(),
    ...overrides,
  };
}

function withoutPermission(resource: string, action = 'read'): Set<string> {
  const keys = new Set(catalogPermissions().map(permissionKey));
  keys.delete(`${resource}:${action}`);
  return keys;
}

const idsOf = (entries: ReturnType<typeof accessibleReports>) => entries.map((entry) => entry.id);

describe('accessibleReports', () => {
  it('gives a fully-permissioned internal pro user the whole catalog, in catalog order', () => {
    const visible = accessibleReports(REPORT_CATALOG, subject());
    expect(idsOf(visible)).toEqual(REPORT_CATALOG.map((entry) => entry.id));
  });

  it('hides every inventory report from a role without inventory access', () => {
    const visible = accessibleReports(
      REPORT_CATALOG,
      subject({ grantedPermissions: withoutPermission('inventory') }),
    );

    // The ticket's own example: the Margin Report must not be listed, nor its two siblings.
    expect(idsOf(visible)).not.toContain('inventory-margin');
    expect(idsOf(visible)).not.toContain('inventory-write-offs');
    expect(idsOf(visible)).not.toContain('inventory-ghost-usage');
    // And nothing else is collateral damage.
    expect(idsOf(visible)).toContain('ticket-workload');
  });

  it('hides every billing report from a role without billing access', () => {
    const visible = accessibleReports(
      REPORT_CATALOG,
      subject({ grantedPermissions: withoutPermission('billing') }),
    );

    expect(idsOf(visible)).not.toContain('contract-reports');
    expect(idsOf(visible)).not.toContain('profitability');
    expect(idsOf(visible)).not.toContain('deferred-revenue');
  });

  it('hides the SLA and CSAT reports from a role that cannot read tickets', () => {
    const visible = accessibleReports(
      REPORT_CATALOG,
      subject({ grantedPermissions: withoutPermission('ticket') }),
    );

    expect(idsOf(visible)).not.toContain('sla');
    expect(idsOf(visible)).not.toContain('csat-dashboard');
    expect(idsOf(visible)).not.toContain('csat-analytics');
  });

  it('hides the pipeline from a role without opportunities access', () => {
    const visible = accessibleReports(
      REPORT_CATALOG,
      subject({ grantedPermissions: withoutPermission('opportunities') }),
    );

    expect(idsOf(visible)).not.toContain('opportunity-pipeline');
  });

  it('drops PSA-only reports on AlgaDesk and keeps the shared help-desk ones', () => {
    const visible = accessibleReports(REPORT_CATALOG, subject({ product: 'algadesk' }));

    expect(idsOf(visible)).toContain('ticket-workload');
    expect(idsOf(visible)).toContain('ticket-aging');
    expect(idsOf(visible)).not.toContain('project-hours');
    expect(idsOf(visible)).not.toContain('contract-reports');
    expect(idsOf(visible)).not.toContain('inventory-margin');
  });

  it('drops every pro-tier report below the paid floor, keeping the solo ones', () => {
    const visible = accessibleReports(REPORT_CATALOG, subject({ tier: 'solo' }));

    expect(idsOf(visible)).toContain('ticket-workload');
    expect(idsOf(visible)).toContain('inventory-margin');
    expect(idsOf(visible)).not.toContain('team-performance');
    expect(idsOf(visible)).not.toContain('profitability');
    expect(idsOf(visible)).not.toContain('sla');
  });

  it('gives a non-internal user an empty catalog however many permissions they hold', () => {
    expect(accessibleReports(REPORT_CATALOG, subject({ userType: 'client' }))).toHaveLength(0);
    expect(accessibleReports(REPORT_CATALOG, subject({ userType: null }))).toHaveLength(0);
  });

  it('never offers an unrestricted-only report to a client-restricted viewer', () => {
    const narrowed = accessibleReports(REPORT_CATALOG, subject({ narrowedResources: new Set(['client']) }));
    const unrestrictedOnly = REPORT_CATALOG.filter(isUnrestrictedOnly).map((entry) => entry.id);

    expect(unrestrictedOnly.length).toBeGreaterThan(0);
    for (const id of unrestrictedOnly) {
      expect(idsOf(narrowed)).not.toContain(id);
    }
    // The narrowable ones stay: a restricted viewer still gets their own clients' numbers.
    expect(idsOf(narrowed)).toContain('ticket-workload');
    expect(idsOf(narrowed)).toContain('contract-reports');
  });

  it('refuses for the most specific reason, internal-user first', () => {
    const entry = findReport('profitability')!;

    expect(reportRefusalFor(entry, subject({ userType: 'client' }))).toBe('not_internal');
    expect(reportRefusalFor(entry, subject({ product: 'algadesk' }))).toBe('product');
    expect(reportRefusalFor(entry, subject({ tier: 'solo' }))).toBe('tier');
    expect(reportRefusalFor(entry, subject({ grantedPermissions: withoutPermission('billing') }))).toBe(
      'permission',
    );
    expect(reportRefusalFor(entry, subject({ narrowedResources: new Set(['client']) }))).toBe('client_scope');
    expect(reportRefusalFor(entry, subject())).toBeNull();
  });

  it('is the search corpus too: a hidden report cannot be found by searching for it', () => {
    const subjectWithoutInventory = subject({ grantedPermissions: withoutPermission('inventory') });
    const visible = accessibleReports(REPORT_CATALOG, subjectWithoutInventory);

    // The hub searches titles and descriptions of exactly this set, so "margin" turns up nothing.
    const matches = visible.filter((entry) =>
      `${entry.titleDefault} ${entry.descriptionDefault}`.toLowerCase().includes('margin'),
    );
    expect(matches.map((entry) => entry.id)).not.toContain('inventory-margin');
  });
});

/**
 * AR aging, SLA breach rate, inventory value and Profitability each require a pair of permissions, so each has two
 * ways to be hidden. Both have to work: a report listed to someone its data action will refuse is the
 * failure the catalog exists to prevent.
 */
describe('paired-permission reports are hidden when either half is missing', () => {
  const PAIRS: ReadonlyArray<[ReportId, string, string]> = [
    ['ar-aging', 'reports', 'billing'],
    ['sla-breach', 'reports', 'ticket'],
    ['inventory-value', 'reports', 'inventory'],
    ['profitability', 'billing', 'ticket'],
  ];

  it.each(PAIRS)('%s is hidden without %s:read', (reportId, missing) => {
    const visible = accessibleReports(REPORT_CATALOG, subject({ grantedPermissions: withoutPermission(missing) }));
    expect(idsOf(visible)).not.toContain(reportId);
    expect(reportRefusalFor(findReport(reportId)!, subject({ grantedPermissions: withoutPermission(missing) }))).toBe(
      'permission',
    );
  });

  it.each(PAIRS)('%s is hidden without its domain permission', (reportId, _first, domain) => {
    const narrowed = subject({ grantedPermissions: withoutPermission(domain) });
    expect(idsOf(accessibleReports(REPORT_CATALOG, narrowed))).not.toContain(reportId);
    expect(reportRefusalFor(findReport(reportId)!, narrowed)).toBe('permission');
  });

  it.each(PAIRS)('%s is listed when both halves are held', (reportId) => {
    expect(idsOf(accessibleReports(REPORT_CATALOG, subject()))).toContain(reportId);
  });

  it('refuses all three for a portal user holding every permission', () => {
    for (const [reportId] of PAIRS) {
      expect(reportRefusalFor(findReport(reportId)!, subject({ userType: 'client' })), reportId).toBe('not_internal');
    }
  });

  it('keeps all three reports off Essentials', () => {
    const belowFloor = subject({ tier: 'essentials' });
    expect(reportRefusalFor(findReport('ar-aging')!, belowFloor)).toBe('tier');
    expect(reportRefusalFor(findReport('sla-breach')!, belowFloor)).toBe('tier');
    expect(reportRefusalFor(findReport('inventory-value')!, belowFloor)).toBe('tier');
    expect(reportRefusalFor(findReport('inventory-value')!, subject({ tier: 'solo' }))).toBeNull();
  });

  it('refuses inventory value for a client-restricted viewer, and narrows the other two instead', () => {
    const restricted = subject({ narrowedResources: new Set(['client']) });
    // MSP-owned stock has no client to attribute a shelf to, so a partial valuation is not offered.
    expect(reportRefusalFor(findReport('inventory-value')!, restricted)).toBe('client_scope');
    // Invoices and tickets are client-owned, so these two narrow to the viewer's clients and stay listed.
    expect(reportRefusalFor(findReport('ar-aging')!, restricted)).toBeNull();
    expect(reportRefusalFor(findReport('sla-breach')!, restricted)).toBeNull();
  });
});

describe('a billing-restricted viewer', () => {
  const restricted = () => subject({ narrowedResources: new Set<ReportScopeResource>(['billing']) });

  it('loses the unrestricted-only billing reports and keeps every other one', () => {
    const hidden = REPORT_CATALOG.filter((entry) => reportRefusalFor(entry, restricted()) !== null);
    expect(idsOf(hidden)).toEqual(['profitability']);
    expect(reportRefusalFor(findReport('inventory-margin')!, restricted())).toBeNull();
  });
});

describe('reportScopeResources', () => {
  const BILLING: ReportId[] = [
    'contract-reports',
    'profitability',
    'spend-by-billing-profile',
    'deferred-revenue',
    'ar-aging',
  ];

  it.each(REPORT_CATALOG.map((entry) => [entry.id, entry] as const))('scopes %s', (id, entry) => {
    expect(reportScopeResources(entry)).toEqual(BILLING.includes(id) ? ['client', 'billing'] : ['client']);
  });
});

describe('report catalog shape', () => {
  it('declares a client-scope rule and an employee-scope rule on every entry', () => {
    for (const entry of REPORT_CATALOG) {
      expect(entry.clientScope, entry.id).toBeDefined();
      expect(['none', 'roster-or-self'], entry.id).toContain(entry.employeeScope);
      // An entry with no required permission would be readable by any internal user, which none are.
      expect(entry.requiredPermissions.length, entry.id).toBeGreaterThan(0);
    }
  });

  it('has no duplicate ids, and says which window a fixed-window report covers', () => {
    const ids = REPORT_CATALOG.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const entry of REPORT_CATALOG) {
      // No range control means the header has to explain the window instead of leaving a gap.
      if (entry.rangeMode === 'none') {
        expect(entry.fixedWindowKey, entry.id).toBeTruthy();
        expect(entry.fixedWindowDefault, entry.id).toBeTruthy();
      } else {
        expect(entry.fixedWindowKey, entry.id).toBeUndefined();
      }
    }
  });

  it('floors any newly added tier gate at the paid tier', () => {
    // Existing reports keep the tier they shipped with; these are the ones this card introduced.
    const addedHere: ReportId[] = [
      'sla',
      'csat-dashboard',
      'csat-analytics',
      'profitability',
      'spend-by-billing-profile',
      'opportunity-pipeline',
    ];
    for (const id of addedHere) {
      expect(findReport(id)!.minimumTier, id).toBe('pro');
    }
  });

  it('leaves the pre-existing inventory reports without a plan floor, so the list, the route and the action agree', () => {
    // These three have had pages of their own in the Inventory sidebar since before the hub, and nothing
    // in the app gates inventory on the plan. A floor would therefore contradict itself now that one entry
    // drives all three enforcement points: `/msp/inventory/margin` would load and its action refuse, or
    // the page would 404 where it answered the day before.
    const lowestTenantTier = 'essentials';
    for (const id of INVENTORY_HAS_NO_PLAN_FLOOR) {
      expect(findReport(id)!.minimumTier, id).toBe(lowestTenantTier);
    }

    // ...which is exactly what the shared filter does with it: an unlicensed Enterprise tenant still sees
    // them listed, and is still refused everything the entry does gate on.
    const onTheFloor = subject({ tier: lowestTenantTier });
    for (const id of INVENTORY_HAS_NO_PLAN_FLOOR) {
      expect(reportRefusalFor(findReport(id)!, onTheFloor), id).toBeNull();
    }
    expect(
      reportRefusalFor(findReport('inventory-margin')!, subject({ grantedPermissions: withoutPermission('inventory') })),
    ).toBe('permission');
  });
});
