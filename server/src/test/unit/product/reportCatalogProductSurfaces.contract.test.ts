import { describe, expect, it } from 'vitest';
import { PRODUCT_CODES, productHasCapability, type ProductCapability, type ProductCode } from '@alga-psa/types';
import { REPORT_CATALOG, type ReportId } from '@alga-psa/reporting/catalog';
import { resolveProductRouteBehavior } from '../../../lib/productSurfaceRegistry';

/**
 * The catalog's `products` field is what hides a report, so it has to agree with the product surfaces.
 *
 * A report listed for a product whose screen is an upgrade boundary (or does not exist) is worse than not
 * listing it: the viewer picks it out of the side list and lands on an upgrade wall. The CSAT entries did
 * exactly that for AlgaDesk, so this pins both directions — the screen a report links to, and the product
 * capability the report's feature belongs to.
 */
describe('report catalog product declarations', () => {
  it('only offers a report on a product whose own screen is reachable', () => {
    for (const entry of REPORT_CATALOG) {
      if (!entry.href) continue;
      const pathname = entry.href.split('?')[0];
      for (const product of entry.products) {
        expect(resolveProductRouteBehavior(product, pathname), `${entry.id} on ${product}`).toBe('allowed');
      }
    }
  });

  // The capability each report's feature belongs to. The inventory trio has no declared capability of its
  // own, so the href check above is what keeps it psa-only.
  const CAPABILITY_BY_REPORT: Partial<Record<ReportId, ProductCapability>> = {
    'ticket-workload': 'tickets',
    'ticket-aging': 'tickets',
    'email-channel-health': 'email_to_ticket',
    'time-utilization': 'time_entry',
    'team-performance': 'time_entry',
    'employee-utilization': 'time_entry',
    'project-hours': 'projects',
    sla: 'sla',
    'csat-dashboard': 'surveys',
    'csat-analytics': 'surveys',
    'contract-reports': 'billing',
    profitability: 'billing',
    'spend-by-billing-profile': 'billing',
    'deferred-revenue': 'billing',
    'opportunity-pipeline': 'sales',
    'warranty-aging': 'assets',
  };

  it('only offers a report on a product that has the feature it reports on', () => {
    for (const entry of REPORT_CATALOG) {
      const capability = CAPABILITY_BY_REPORT[entry.id];
      if (!capability) continue;
      for (const product of entry.products) {
        expect(productHasCapability(product, capability), `${entry.id} on ${product}`).toBe(true);
      }
    }
  });

  it('declares a product for every entry, and only real product codes', () => {
    const codes = new Set<ProductCode>(PRODUCT_CODES);
    for (const entry of REPORT_CATALOG) {
      expect(entry.products.length, entry.id).toBeGreaterThan(0);
      for (const product of entry.products) {
        expect(codes.has(product), `${entry.id} on ${product}`).toBe(true);
      }
    }
  });
});
