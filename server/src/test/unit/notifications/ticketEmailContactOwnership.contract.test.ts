import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const files = {
  subscriber: 'eventBus/subscribers/ticketEmailSubscriber.ts',
  escalation: 'notifications/boardUnassignedEscalationSweep.ts',
  audience: 'notifications/ticketCommentEmailAudience.ts',
  autoClose: 'eventBus/subscribers/ticketAutoCloseWarningSubscriber.ts',
};
const sources = Object.fromEntries(Object.entries(files).map(([key, file]) =>
  [key, readFileSync(resolve(__dirname, '../../../lib', file), 'utf8')],
));

const requesterClientMatch = "join.andOn(`${ticketAlias}.client_id`, '=', 'co.client_id');";
const authorClientMatch = "join.andOn('cc.client_id', '=', db.raw('?', [clientId]));";
const escalationClientMatch = "join.andOn('t.client_id', '=', 'co.client_id');";
const directClientMatch = ', client_id: ticket.client_id }).first(\'email\')';
const childContactClientMatch = ".where('client_id', ticket.client_id)";
const childTicketClientMatch = 'master_ticket_id: ticket.ticket_id, client_id: ticket.client_id';
// The event payload names this requester, so the ticket read here decides which client they must be on.
const warningClientMatch = ', client_id: ticket.client_id }).first()';

function inspectLookups(input: Record<string, string>) {
  const errors: string[] = [];
  const expected = new Map<string, string[]>([
    ['subscriber:joinTicketContact:contacts as co', [
      "tenantDb(knex, tenantId)", "scopedDb.tenantJoin(query, 'contacts as co', `${ticketAlias}.contact_name_id`, 'co.contact_name_id'", requesterClientMatch,
    ]],
    ['subscriber:fetchTicketCommentAuthorForEmail:contacts as cc', [
      "tenantDb(db, tenantId)", "scopedDb.tenantJoin(commentAuthorQuery, 'contacts as cc', 'cu.contact_id', 'cc.contact_name_id'",
      "rootTenantColumn: 'cu.tenant'", authorClientMatch,
    ]],
    ['escalation:loadOpenUnassignedCandidateTickets:contacts as co', [
      "tenantDb(db, tenantId)", "scopedDb.tenantJoin(query, 'contacts as co', 't.contact_name_id', 'co.contact_name_id'", escalationClientMatch,
    ]],
    ['audience:addressInTicketAudience:direct', [
      "tenantDb(conn, tenant)", "db.table('contacts').where({ contact_name_id: ticket.contact_name_id", directClientMatch,
    ]],
    ['audience:addressInTicketAudience:children', [
      "tenantDb(conn, tenant)", "db.table('contacts')", childContactClientMatch,
      ".whereIn('contact_name_id', childContactIds)",
      'const childContactIds = children.map((child) => child.contact_name_id)',
      `db.table('tickets').where({ ${childTicketClientMatch} })`,
    ]],
    ['autoClose:handleTicketAutoCloseWarningEvent:contacts', [
      "tenantDb(knex, tenantId)", "scopedDb.table('contacts').where({ contact_name_id: contactNameId", warningClientMatch,
    ]],
  ]);
  for (const [file, source] of Object.entries(input)) {
    const parsed = ts.createSourceFile(files[file as keyof typeof files], source, ts.ScriptTarget.Latest, true);
    const usedBy = new Set<string>();
    function visit(node: ts.Node, owner?: ts.FunctionDeclaration) {
      if (ts.isFunctionDeclaration(node)) owner = node;
      if (ts.isStringLiteralLike(node) && /^contacts(?:\s|$)/.test(node.text) && ts.isCallExpression(node.parent)) {
        let key = `${file}:${owner?.name?.text}:${node.text}`;
        let query: ts.Node = node.parent;
        while (ts.isPropertyAccessExpression(query.parent) && ts.isCallExpression(query.parent.parent)) {
          query = query.parent.parent;
        }
        if (node.text === 'contacts' && key === 'audience:addressInTicketAudience:contacts') {
          key = query.getText().includes('ticket.contact_name_id')
            ? 'audience:addressInTicketAudience:direct' : 'audience:addressInTicketAudience:children';
        }
        const required = expected.get(key);
        const ownerSource = owner?.getText() ?? '';
        if (!required || required.some((marker) =>
          !(marker.includes('tenantDb(') || marker.startsWith('const childContactIds') || marker.startsWith("db.table('tickets')")
            ? ownerSource : query.getText() + ';').includes(marker))) errors.push(key);
        expected.delete(key);
      }
      if (file === 'subscriber' && ts.isCallExpression(node) && node.expression.getText() === 'joinTicketContact') {
        const caller = owner?.name?.text ?? '<unknown>';
        if (usedBy.has(caller) || node.getText() !== 'joinTicketContact(query, db, tenantId)'
          || !owner?.getText().includes("tenantDb(db, tenantId)") || !owner?.getText().includes(".table('tickets as t')")) {
          errors.push(`subscriber:${caller}:joinTicketContact`);
        }
        usedBy.add(caller);
      }
      ts.forEachChild(node, (child) => visit(child, owner));
    }
    visit(parsed);
    if (file === 'subscriber' && [...usedBy].sort().join(',') !== 'fetchBundleChildTicketsForEmail,fetchTicketForEmail') {
      errors.push('subscriber:shared requester join callers');
    }
  }
  return [...errors, ...expected.keys()];
}

it('T030 inventories every requester and comment-author contact lookup', () => {
  expect(inspectLookups(sources)).toEqual([]);
});

it.each([
  ['subscriber', requesterClientMatch, '', 'subscriber:joinTicketContact:contacts as co'],
  ['subscriber', authorClientMatch, '', 'subscriber:fetchTicketCommentAuthorForEmail:contacts as cc'],
  ['escalation', escalationClientMatch, '', 'escalation:loadOpenUnassignedCandidateTickets:contacts as co'],
  ['audience', directClientMatch, " }).first('email')", 'audience:addressInTicketAudience:direct'],
  ['audience', childContactClientMatch, '', 'audience:addressInTicketAudience:children'],
  ['audience', childTicketClientMatch, 'master_ticket_id: ticket.ticket_id', 'audience:addressInTicketAudience:children'],
  ['autoClose', warningClientMatch, ' }).first()', 'autoClose:handleTicketAutoCloseWarningEvent:contacts'],
])('T030 rejects a missing client match in %s (%s)', (file, predicate, replacement, lookup) => {
  const original = sources[file];
  expect(original.split(predicate)).toHaveLength(2);
  expect(inspectLookups({ ...sources, [file]: original.replace(predicate, replacement) })).toEqual([lookup]);
});

it.each(['fetchTicketForEmail', 'fetchBundleChildTicketsForEmail'])('T030 requires the guarded join in %s', (selector) => {
  const pattern = new RegExp(`(async function ${selector}\\([\\s\\S]*?)joinTicketContact\\(query, db, tenantId\\);`);
  expect(sources.subscriber).toMatch(pattern);
  const subscriber = sources.subscriber.replace(pattern, '$1');
  expect(inspectLookups({ ...sources, subscriber })).toEqual(['subscriber:shared requester join callers']);
});
