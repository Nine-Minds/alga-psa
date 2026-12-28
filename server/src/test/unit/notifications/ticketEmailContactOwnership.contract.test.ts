import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('T030 routes ticket-requester emails through the tenant and client-matched contact join', () => {
  const source = readFileSync(resolve(__dirname, '../../../lib/eventBus/subscribers/ticketEmailSubscriber.ts'), 'utf8');
  const roots = source.match(/(?:'|")contacts as \w+(?:'|")/g);
  expect(roots).toEqual(["'contacts as co'", "'contacts as cc'"]);
  expect(source).toContain("join.andOn(`${ticketAlias}.client_id`, '=', 'co.client_id')");
  expect(source).toContain("join.andOn('cc.client_id', '=', db.raw('?', [clientId]))");
  expect(source).toContain("rootTenantColumn: 'cu.tenant'");
  expect(source).toContain("comment_contact_id: 'cc.contact_name_id'");
  expect(source.match(/joinTicketContact\(query, db, tenantId\)/g)).toHaveLength(2);
  // The shared selectors are used in creation, status, update (direct and
  // accumulated), comment, assignment and closure, including bundled children.
  expect(source.match(/await fetchTicketForEmail\(/g)?.length).toBeGreaterThanOrEqual(7);
  expect(source.match(/await fetchBundleChildTicketsForEmail\(/g)).toHaveLength(2);
});
