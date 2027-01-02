/**
 * Every table the inventory dashboard reads is classified by the gate that guards it.
 *
 * The dashboard draws on many records behind one `inventory:read` page, so the read-coverage contract cannot tell
 * whether a new source was gated. This fails when a table is read that nobody classified. It proves classification
 * only; `inventoryDashboardAuthorization.db.test.ts` proves the gates work.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const INVENTORY_SRC = path.resolve(__dirname, '../../../../../packages/inventory/src');

const SOURCES = [
  'actions/inventoryDashboardActions.ts',
  'lib/dashboardQueries.ts',
  'lib/loanerCheckoutJoin.ts',
];

/**
 * `inventory`: inventory:read is enough; `+ client scope` marks rows narrowed to the viewer's clients and
 * `+ tenant value` sources also feeding stock value, which is withheld from client-restricted viewers.
 * Any other value names the further permission the section needs.
 */
const TABLE_GATES: Record<string, string> = {
  stock_locations: 'inventory',
  stock_levels: 'inventory + tenant value',
  stock_units: 'inventory + client scope + tenant value',
  stock_movements: 'inventory + tenant value',
  product_inventory_settings: 'inventory',
  service_catalog: 'inventory',
  vendors: 'inventory',
  vendor_products: 'inventory',
  users: 'inventory',
  clients: 'inventory + client scope',
  contacts: 'inventory + client scope',
  checkouts: 'inventory + client scope',
  rma_cases: 'inventory + client scope',
  sales_orders: 'sales_order:read + client scope',
  sales_order_lines: 'sales_order:read + client scope',
  purchase_orders: 'purchase_order:read + client scope',
  purchase_order_lines: 'purchase_order:read (vendor bill variance: vendor_bill:read)',
  vendor_bills: 'vendor_bill:read + client scope',
  vendor_bill_lines: 'vendor_bill:read + client scope',
  quotes: 'billing:read + client and billing scope',
  quote_items: 'billing:read + client and billing scope',
  invoices: 'billing:read + client and billing scope',
  invoice_charges: 'billing:read + client and billing scope',
  // Also reached through lib/ghostUsage.ts, which takes the ticket predicate from lib/ghostUsageScope.ts.
  ticket_materials: 'ticket:read + client scope',
  schedule_entries: 'user_schedule:read (own van) / user_schedule:update',
  schedule_entry_assignees: 'user_schedule:read (own van) / user_schedule:update',
  stock_transfers: 'stock_transfer:read',
  count_sessions: 'cycle_count:read',
  count_lines: 'cycle_count:read',
};

/** A query root or join naming a table (`db('x as y')`, `.join('x')`), or a table in raw SQL (`FROM x`). */
const TABLE_REFERENCES = [
  /(?:\b(?:db|trx|knex)(?:<[^>()]*>)?|\.(?:from|table|into|(?:[a-zA-Z]*[jJ]oin)))\(\s*['"`]([a-z_]+)(?:\s+as\s+\w+)?['"`]/g,
  /\b(?:FROM|JOIN)\s+([a-z_]+)\b/g,
];

function tablesRead(): string[] {
  const found = new Set<string>();
  for (const file of SOURCES) {
    const source = readFileSync(path.join(INVENTORY_SRC, file), 'utf8');
    for (const pattern of TABLE_REFERENCES) {
      for (const match of source.matchAll(pattern)) found.add(match[1]);
    }
  }
  return [...found].sort();
}

describe('inventory dashboard table gates', () => {
  it('classifies every table the dashboard reads', () => {
    expect(tablesRead().filter((table) => !(table in TABLE_GATES))).toEqual([]);
  });

  it('lists no table the dashboard has stopped reading', () => {
    const read = new Set(tablesRead());
    expect(Object.keys(TABLE_GATES).filter((table) => !read.has(table))).toEqual([]);
  });

  it('can see every table name: no query is rooted on a computed one', () => {
    for (const file of SOURCES) {
      const source = readFileSync(path.join(INVENTORY_SRC, file), 'utf8');
      // `db(` / `trx(` take a literal table, or a nested subquery that does.
      expect(source.match(/\b(?:db|trx|knex)\((?!\s*['"`)])[^\n]*/g) ?? [], file).toEqual([]);
    }
  });
});
