import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `/msp/inventory/value` enforces the same catalog entry its data action does.
 *
 * The inventory value report is mounted in the hub *and* keeps a page of its own in the Inventory
 * sidebar, like its three sibling inventory reports — so that page is the one way in that the hub's
 * `/msp/reports/[reportId]` guard does not cover, and it has to refuse exactly what the hub hides.
 * AR aging and SLA breach rate have no page of their own: their route is the hub's, covered by
 * `reportsHubRoute.refusal.test.tsx`.
 */

class NotFound extends Error {
  constructor() {
    super('NEXT_NOT_FOUND');
  }
}
class Redirect extends Error {
  constructor(readonly target: string) {
    super('NEXT_REDIRECT');
  }
}

const hoisted = vi.hoisted(() => ({
  session: null as any,
  canOpen: true,
  productBoundary: null as any,
  /** Calls the page makes, so each test asserts it asked about its own report and nothing else. */
  calls: [] as string[],
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new NotFound();
  },
  redirect: (target: string) => {
    throw new Redirect(target);
  },
}));

vi.mock('@alga-psa/auth', () => ({
  getSession: async () => hoisted.session,
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? '',
  }),
}));

vi.mock('@/lib/serverProductRouteGuard', () => ({
  enforceServerProductRoute: async () => hoisted.productBoundary,
}));

vi.mock('@/lib/reportsHubAccess', () => ({
  canOpenReportOutsideHub: async (reportId: string) => {
    hoisted.calls.push(reportId);
    return hoisted.canOpen;
  },
}));

// The report body is a client component; the gate is what is under test.
vi.mock('@alga-psa/inventory/components', () => ({ InventoryValueReport: () => null }));

import InventoryValueReportPage from '../../../../../app/msp/inventory/value/page';

describe('/msp/inventory/value server gate', () => {
  beforeEach(() => {
    hoisted.calls = [];
    hoisted.session = { user: { user_id: 'u1', tenant: 'tenant-1', user_type: 'internal' } };
    hoisted.canOpen = true;
    hoisted.productBoundary = null;
  });

  it('renders for a viewer the hub would list the report to', async () => {
    await expect(InventoryValueReportPage()).resolves.toBeTruthy();
    // Asked about this report and no other, so the page cannot drift from the entry it mounts.
    expect(hoisted.calls).toEqual(['inventory-value']);
  });

  it('404s a viewer the hub hides it from — the permission, plan and client-scope rules in one answer', async () => {
    hoisted.canOpen = false;
    await expect(InventoryValueReportPage()).rejects.toBeInstanceOf(NotFound);
  });

  it('sends an unauthenticated visitor to sign-in rather than answering', async () => {
    hoisted.session = null;
    await expect(InventoryValueReportPage()).rejects.toBeInstanceOf(Redirect);
    expect(hoisted.calls).toEqual([]);
  });

  it('returns the product boundary before any access question is asked', async () => {
    const boundary = { boundary: true } as any;
    hoisted.productBoundary = boundary;
    hoisted.canOpen = false;

    await expect(InventoryValueReportPage()).resolves.toBe(boundary);
    expect(hoisted.calls).toEqual([]);
  });
});
