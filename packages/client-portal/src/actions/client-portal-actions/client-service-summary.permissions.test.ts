/**
 * Access gates on the client portal service summary.
 *
 * The three things that have to line up before a client sees a number — the
 * portal-only `service_summary_report:read` grant, the per-report tenant switch, and the
 * tier — plus the per-section gates, including the one that keeps a
 * contact-scoped portal user from reading client-wide ticket, SLA and
 * satisfaction figures.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

let currentUser: any;
let granted: Set<string>;
let billingGranted: boolean;
let permittedProfiles: Set<string> | null;
vi.mock('./clientBillingProfileAccess', () => ({
  getPermittedBillingProfileIds: async () => permittedProfiles,
}));
let projectGranted: boolean;
let tierAllowed: boolean;
let featureSettings: Record<string, boolean>;
let visibility: Record<string, unknown>;
let buildCalls: any[];

const BUILD_RESULT = { marker: 'portal-summary' } as any;

let productAllowed = true;
vi.mock('@shared/services/productAccessGuard', () => ({
  assertPsaOnlyTenantAccess: async () => { if (!productAllowed) throw new Error('Product unavailable'); },
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: async (_user: any, resource: string, action: string) =>
    granted.has(`${resource}:${action}`),
}));

/** Told apart so the test can see which connection the report is built on. */
const POOLED_KNEX = { connection: 'pool' } as any;
const TRANSACTION = { connection: 'transaction' } as any;

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: POOLED_KNEX, tenant: currentUser.tenant }),
  resolveEffectiveTimeZone: async () => 'UTC',
  localDateForInstant: () => ({ toString: () => '2026-12-31' }),
  withTransaction: async (_db: any, callback: (trx: any) => Promise<any>) => callback(TRANSACTION),
  tenantDb: () => ({
    table: (table: string) => {
      if (table !== 'contacts') throw new Error(`Unexpected table: ${table}`);
      return {
        where: () => ({ select: () => ({ first: async () => ({ client_id: 'client-a' }) }) }),
      };
    },
  }),
}));

vi.mock('@alga-psa/licensing', () => ({
  assertTenantTierAccess: async () => {
    if (!tierAllowed) {
      const error: any = new Error('This feature requires the Professional plan or higher.');
      error.name = 'TierAccessError';
      throw error;
    }
  },
}));

vi.mock('@alga-psa/reporting/actions/report-actions/clientServiceSummary', () => ({
  buildClientServiceSummary: async (...args: any[]) => {
    buildCalls.push(args);
    return BUILD_RESULT;
  },
}));

vi.mock('./visibilityResolver', () => ({
  getClientContactVisibilityContext: async () => visibility,
}));

vi.mock('./clientBillingPermissions', () => ({
  hasClientBillingReadPermission: async () => billingGranted,
  getClientIdFromPortalUser: vi.fn(),
}));

vi.mock('./clientProjectPermissions', () => ({
  hasClientProjectReadPermission: async () => projectGranted,
}));

vi.mock('../../lib/clientPortalFeatureSettingsDb', () => ({
  getClientPortalFeatureSettingsForTenant: async () => featureSettings,
}));

function lastOptions(): any {
  return buildCalls.at(-1)?.[5];
}

function sectionsOf(): string[] {
  return lastOptions()?.sections ?? [];
}

function omittedOf(): Array<{ section: string; reason: string }> {
  return lastOptions()?.omitted ?? [];
}

function omissionReason(section: string): string | undefined {
  return omittedOf().find((entry) => entry.section === section)?.reason;
}

describe('getClientPortalServiceSummary access gates', () => {
  beforeEach(() => {
    productAllowed = true;
    vi.clearAllMocks();
    vi.resetModules();
    currentUser = {
      user_id: 'portal-user-1',
      user_type: 'client',
      contact_id: 'contact-1',
      tenant: 'tenant-1',
    };
    granted = new Set(['service_summary_report:read', 'ticket:read']);
    billingGranted = true;
    permittedProfiles = null;
    projectGranted = true;
    tierAllowed = true;
    featureSettings = {
      reportsEnabled: true,
      serviceSummaryEnabled: true,
      serviceSummarySlaEnabled: true,
      serviceSummaryHoursEnabled: true,
    };
    visibility = {
      effectiveTicketScope: 'client',
      effectiveProjectScope: 'client',
      contactId: 'contact-1',
      clientId: 'client-a',
      // A visibility group that exposes one board of several.
      visibleBoardIds: ['board-visible'],
    };
    buildCalls = [];
  });

  it('refuses a non-PSA product', async () => {
    productAllowed = false;
    const { getClientPortalServiceSummary } = await import('./client-service-summary');
    const result: any = await getClientPortalServiceSummary(30);
    expect(result.permissionError).toBeTruthy();
    expect(buildCalls).toHaveLength(0);
  });

  it('builds the summary for the signed-in user’s own client only', async () => {
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    const result = await getClientPortalServiceSummary(90);

    expect(result).toBe(BUILD_RESULT);
    // The resolved client is the contact's own; the action takes no client id.
    expect(buildCalls.at(-1)?.[2]).toBe('client-a');
    expect(getClientPortalServiceSummary.length).toBeLessThanOrEqual(1);
    expect(sectionsOf()).toEqual(['tickets', 'sla', 'csat', 'hours', 'buckets', 'projects']);
    // Portal copies never carry the internal detail.
    expect(lastOptions()?.detail).toBe(false);
  });

  it('hands the contact’s visibility context to the builder', async () => {
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    await getClientPortalServiceSummary(90);

    // Client scope is not the whole rule: the boards the visibility group
    // exposes have to reach the ticket, SLA and satisfaction figures, or the
    // report hands a client counts for boards their portal hides.
    expect(lastOptions()?.ticketVisibility).toBe(visibility);
    expect((lastOptions()?.ticketVisibility as any).visibleBoardIds).toEqual(['board-visible']);
  });

  it('builds the report on the pool, not inside the open transaction', async () => {
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    await getClientPortalServiceSummary(90);

    // The access checks are one short transaction; the report's own reads run
    // on the pool rather than holding that connection open behind them.
    expect(buildCalls.at(-1)?.[0]).toBe(POOLED_KNEX);
    expect(buildCalls.at(-1)?.[0]).not.toBe(TRANSACTION);
  });

  it('refuses a portal role without service_summary_report:read', async () => {
    granted.delete('service_summary_report:read');
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    const result: any = await getClientPortalServiceSummary(90);

    expect(result.permissionError).toBe('Unauthorized to view client portal reports');
    expect(result.messageKey).toBe('client-portal:errors.access.reports');
    expect(buildCalls).toHaveLength(0);
  });

  it('refuses when the MSP switch is off, even with the role grant', async () => {
    featureSettings.serviceSummaryEnabled = false;
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    const result: any = await getClientPortalServiceSummary(90);

    expect(result.permissionError).toBe('This report is not available in your portal');
    expect(result.messageKey).toBe('client-portal:errors.access.reportDisabled');
    expect(buildCalls).toHaveLength(0);
  });

  it('is refused while the whole Reports section is switched off', async () => {
    featureSettings.reportsEnabled = false;
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    const result: any = await getClientPortalServiceSummary(90);

    expect(result.permissionError).toBe('This report is not available in your portal');
    expect(result.messageKey).toBe('client-portal:errors.access.reportDisabled');
    expect(buildCalls).toHaveLength(0);
  });

  it('refuses a tenant below the feature tier, without naming the plan', async () => {
    tierAllowed = false;
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    // What the MSP pays for is not the client's business: a tier refusal reads
    // exactly like a report the MSP switched off.
    const result: any = await getClientPortalServiceSummary(90);

    expect(result).toEqual({
      permissionError: 'This report is not available in your portal',
      messageKey: 'client-portal:errors.access.reportDisabled',
    });
    expect(buildCalls).toHaveLength(0);
  });

  it('refuses an internal user', async () => {
    currentUser = { ...currentUser, user_type: 'internal' };
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    const result: any = await getClientPortalServiceSummary(90);

    expect(result.permissionError).toContain('Invalid user type for client portal');
    expect(buildCalls).toHaveLength(0);
  });

  it('drops tickets, SLA and satisfaction for a contact-scoped visibility-group member', async () => {
    visibility = { effectiveTicketScope: 'contact', effectiveProjectScope: 'client' };
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    await getClientPortalServiceSummary(90);

    expect(sectionsOf()).toEqual(['hours', 'buckets', 'projects']);
    // Every rating hangs off a ticket, so CSAT goes exactly when tickets do.
    expect(omissionReason('tickets')).toBe('scope');
    expect(omissionReason('sla')).toBe('scope');
    expect(omissionReason('csat')).toBe('scope');
  });

  it('drops tickets, SLA and satisfaction without ticket:read', async () => {
    granted.delete('ticket:read');
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    await getClientPortalServiceSummary(90);

    expect(sectionsOf()).toEqual(['hours', 'buckets', 'projects']);
    expect(omissionReason('tickets')).toBe('permission');
    expect(omissionReason('sla')).toBe('permission');
    expect(omissionReason('csat')).toBe('permission');
  });

  it('drops SLA alone when the MSP switched that section off', async () => {
    featureSettings.serviceSummarySlaEnabled = false;
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    await getClientPortalServiceSummary(90);

    expect(sectionsOf()).toContain('tickets');
    expect(sectionsOf()).not.toContain('sla');
    expect(omissionReason('sla')).toBe('setting');
  });

  it('drops hours and buckets when the MSP switched that section off', async () => {
    featureSettings.serviceSummaryHoursEnabled = false;
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    await getClientPortalServiceSummary(90);

    expect(sectionsOf()).not.toContain('hours');
    expect(sectionsOf()).not.toContain('buckets');
    expect(omissionReason('hours')).toBe('setting');
    expect(omissionReason('buckets')).toBe('setting');
  });

  it('omits client totals for users restricted to specific billing profiles', async () => {
    permittedProfiles = new Set(['one-site']);
    const { getClientPortalServiceSummary } = await import('./client-service-summary');
    await getClientPortalServiceSummary(30);
    expect(sectionsOf()).toEqual(['tickets', 'sla', 'csat', 'projects']);
    expect(omissionReason('hours')).toBe('scope');
    expect(omissionReason('buckets')).toBe('scope');
  });

  it('drops hours and buckets without portal billing access', async () => {
    billingGranted = false;
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    await getClientPortalServiceSummary(90);

    expect(omissionReason('hours')).toBe('permission');
    expect(omissionReason('buckets')).toBe('permission');
  });

  it('drops projects without portal project access or under contact scope', async () => {
    projectGranted = false;
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    await getClientPortalServiceSummary(90);
    expect(omissionReason('projects')).toBe('permission');

    vi.resetModules();
    projectGranted = true;
    visibility = { effectiveTicketScope: 'client', effectiveProjectScope: 'contact' };
    const reimported = await import('./client-service-summary');
    await reimported.getClientPortalServiceSummary(90);
    expect(omissionReason('projects')).toBe('scope');
  });

  it('refuses a malformed custom window instead of quietly reporting 30 days', async () => {
    const { getClientPortalServiceSummary } = await import('./client-service-summary');

    const result: any = await getClientPortalServiceSummary({ from: 'not-a-date', to: '2026-12-01' } as any);

    expect(result.actionError).toContain('could not be read');
    expect(buildCalls).toHaveLength(0);
  });
});
