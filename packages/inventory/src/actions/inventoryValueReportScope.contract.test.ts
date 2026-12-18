import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, './inventoryReportingActions.ts'), 'utf8');

function sectionFrom(start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return source.slice(startIndex, endIndex);
}

/**
 * The inventory value report's access contract, and the valuation rule that
 * unlocated stock is still stock. Both were defects worth a test: the report
 * totals every client's tenant-wide stock (so a client-restricted reader is
 * refused, not shown everything), and the by-location query used to drop
 * serialized units with no location from the valuation entirely.
 */
describe('inventory value report access and valuation contract', () => {
  /**
   * One gate, the catalog's: internal-only, the product, the plan floor, `reports:read` +
   * `inventory:read`, and the client-scope refusal — all from the `inventory-value` entry, the same one
   * the hub list and `/msp/inventory/value` read. A hand-rolled check beside it could only drift from
   * what the hub shows, which is the failure this whole catalog exists to prevent.
   */
  it('gates on its catalog entry rather than a guard of its own', () => {
    expect(source).toContain("assertReportAccess(user as IUserWithRoles, tenant, 'inventory-value', db)");
    expect(source).not.toContain('assertCanReadInventoryValueReport');
    expect(source).not.toContain('resolveTenantTier');
  });

  /**
   * Tenant-wide stock has no per-client row to narrow to, so the entry is declared `unrestricted-only`
   * and the assertion above turns that into the catalogued refusal. The declaration is asserted in the
   * catalog's own suite; here it is enough that nothing re-implements the decision locally.
   */
  it('refuses a client-restricted reader through the catalog, not a local check', () => {
    expect(source).not.toContain('refuseWhenClientRestricted');
    // The refusal has to reach the UI as a localised message rather than an unhandled throw.
    expect(source).toContain('reportingActionErrorFrom(error)');
  });

  /**
   * A `'use server'` module may only export async functions: Next rejects the
   * whole file otherwise, which takes down every page importing the actions
   * barrel (margin, write-offs, ghost usage), not just this report. The
   * unlocated-stock token therefore lives in a plain module.
   */
  it('exports only async functions from the "use server" module', () => {
    expect(source.startsWith("'use server';")).toBe(true);
    expect(source).toContain("import { UNASSIGNED_LOCATION_ID } from '../lib/stockLocationDisplay'");
    for (const [, name, value] of source.matchAll(/^export const (\w+)\s*=\s*(.*)$/gm)) {
      expect(
        /^(async\b|\(|function\b|withAuth\b|\w+\()/.test(value),
        `export const ${name} = ${value} is not a function export`,
      ).toBe(true);
    }
  });

  it('counts stock filed at no location in both the detail and the by-location summary', () => {
    const summary = sectionFrom('export const inventoryValueReport', 'export interface InventoryValueDetailRow');
    expect(summary).not.toContain("whereNotNull('location_id')");
    expect(summary).toContain('await loadInventoryValue(user, tenant)');
    expect(summary).toContain('totals.length > 1 ? null');
    const detail = sectionFrom('export const inventoryValueDetailReport', 'export interface MarginReportRow');
    expect(detail).toContain('row.location_id ?? UNASSIGNED_LOCATION_ID');
  });

  it('values serialized units at their own cost and totals each currency separately', () => {
    const detail = sectionFrom('export const inventoryValueDetailReport', 'export interface MarginReportRow');
    expect(detail).toContain("where('su.status', 'in_stock')");
    expect(detail).toContain('SUM(COALESCE(su.unit_cost, 0)) as value');
    expect(detail).toContain('SUM(sl.quantity_on_hand * COALESCE(pis.average_cost, 0)) as value');
    expect(detail).toContain('row.cost_currency || tenantCurrency');
    expect(detail).toContain('totalsByCurrency');
  });

  /**
   * `product_inventory_settings.average_cost` is denominated in that row's
   * `cost_currency`, not the tenant's: receive.ts refuses a receipt in any other
   * currency and writes the moving average in the product's, and landed cost and
   * reorder read it the same way. Stamping the tenant currency on the row put a
   * EUR-cost product's value under a dollar sign and into the dollar total, so
   * the per-currency totals this report promises were not per currency at all.
   */
  it('reads a non-serialized row\'s currency from the product, never from the tenant', () => {
    const detail = sectionFrom('export const inventoryValueDetailReport', 'export interface MarginReportRow');
    expect(detail).toContain("'pis.cost_currency'");
    expect(detail).toContain("'sl.location_id', 'pis.cost_currency')");
    expect(detail).not.toContain('currency_code: tenantCurrency');
  });
});
