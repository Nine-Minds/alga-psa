import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The three new report pages enforce the same rule their data actions do.
 *
 * The tier on a catalog entry is UI-only, so each page is also gated on the
 * server: without this, a reader who knows the URL opens a report their plan
 * does not include, or one of the two permissions it needs. Each page is
 * checked for every way in: no session, a portal user, either permission
 * missing, and a tenant below the tier floor.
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
  user: null as any,
  granted: new Set<string>(),
  tier: 'pro' as string,
  productBoundary: null as any,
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
  getCurrentUser: async () => hoisted.user,
  hasPermission: async (_user: any, resource: string, action: string) =>
    hoisted.granted.has(`${resource}.${action}`),
}));

vi.mock('@alga-psa/licensing', () => ({
  resolveTenantTier: async () => hoisted.tier,
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? '',
  }),
}));

vi.mock('@/lib/serverProductRouteGuard', () => ({
  enforceServerProductRoute: async () => hoisted.productBoundary,
}));

// The report bodies are client components; the gate is what is under test.
vi.mock('@alga-psa/billing/components/reports/ArAgingReport', () => ({ default: () => null }));
vi.mock('@alga-psa/sla/components/reports/SlaBreachRateReport', () => ({ default: () => null }));
vi.mock('@alga-psa/inventory/components', () => ({ InventoryValueReport: () => null }));

import ArAgingReportPage from '../../../../../app/msp/reports/ar-aging/page';
import SlaBreachReportPage from '../../../../../app/msp/reports/sla-breach/page';
import InventoryValueReportPage from '../../../../../app/msp/inventory/value/page';

const INTERNAL = { user_id: 'u1', tenant: 'tenant-1', user_type: 'internal' };

const PAGES = [
  {
    name: '/msp/reports/ar-aging',
    page: ArAgingReportPage,
    permissions: ['reports.read', 'billing.read'],
    floor: 'pro',
    belowFloor: 'solo',
  },
  {
    name: '/msp/reports/sla-breach',
    page: SlaBreachReportPage,
    permissions: ['reports.read', 'ticket.read'],
    floor: 'pro',
    belowFloor: 'solo',
  },
  {
    name: '/msp/inventory/value',
    page: InventoryValueReportPage,
    permissions: ['reports.read', 'inventory.read'],
    floor: 'solo',
    belowFloor: 'essentials',
  },
] as const;

describe.each(PAGES)('$name server gate', ({ page, permissions, floor, belowFloor }) => {
  beforeEach(() => {
    hoisted.user = { ...INTERNAL };
    hoisted.granted = new Set(permissions);
    hoisted.tier = floor;
    hoisted.productBoundary = null;
  });

  it('renders for an internal user holding both permissions on an in-tier tenant', async () => {
    await expect(page()).resolves.toBeTruthy();
  });

  it.each(permissions)('404s when %s is missing', async (permission) => {
    hoisted.granted = new Set(permissions.filter((entry) => entry !== permission));
    await expect(page()).rejects.toBeInstanceOf(NotFound);
  });

  it(`404s on a tenant below the ${floor} floor`, async () => {
    hoisted.tier = belowFloor;
    await expect(page()).rejects.toBeInstanceOf(NotFound);
  });

  it('404s for a portal user even with both permissions', async () => {
    hoisted.user = { ...INTERNAL, user_type: 'client' };
    await expect(page()).rejects.toBeInstanceOf(NotFound);
  });

  it('refuses an unauthenticated visitor', async () => {
    hoisted.user = null;
    // The reports pages 404; the inventory page redirects to sign-in, like its
    // sibling inventory routes. Either way the report is never rendered.
    await expect(page()).rejects.toSatisfy(
      (error: unknown) => error instanceof NotFound || error instanceof Redirect,
    );
  });
});

describe('/msp/inventory/value product boundary', () => {
  beforeEach(() => {
    hoisted.user = { ...INTERNAL };
    hoisted.granted = new Set(['reports.read', 'inventory.read']);
    hoisted.tier = 'solo';
    hoisted.productBoundary = null;
  });

  it('returns the product boundary before reading permissions at all', async () => {
    const boundary = { boundary: true } as any;
    hoisted.productBoundary = boundary;
    hoisted.granted = new Set();
    await expect(InventoryValueReportPage()).resolves.toBe(boundary);
  });
});
