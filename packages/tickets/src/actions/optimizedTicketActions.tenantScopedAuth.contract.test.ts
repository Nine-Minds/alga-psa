// @vitest-environment node

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('optimized ticket action tenant-scoped authorization SQL contract', () => {
  it('uses tenant-scoped query wrappers for ticket read authorization SQL', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');

    expect(source).toContain('tenantDb');
    expect(source).toContain('function tenantScopedTable(');
    expect(source).toContain('tenantDb(conn, tenant).table(table)');
    expect(source).toContain("tenantDb(trx, tenant).scoped('tickets as t')");
    expect(source).toContain('scopedQuery.clone()');
    expect(source).toContain('scopedQuery.withBuilder(baseQuery)');
    expect(source).toContain('compileTenantScopedResourceReadAuthorizationSql');
    expect(source).not.toContain('createTenantScopedQuery');
    expect(source).not.toContain('cloneTenantScopedQuery');
    expect(source).not.toContain('withTenantScopedQueryBuilder');
    expect(source).not.toContain('compileResourceReadAuthorizationSql,');
  });

  it('resolves the authorization subject through the shared resolver and the shared response-state engine', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');

    // No local subject builder: the one resolver (structurally tenant scoped via tenantDb) owns the lookups.
    expect(source).not.toContain('async function resolveAuthorizationSubjectForUser');
    expect(source).not.toContain('portfolioClientIds: []');
    expect(source).toContain('await createTicketAuthorizationContext(trx, tenant, user');
    const authorizer = fs.readFileSync(
      path.resolve(__dirname, '../../../authorization/src/ticketRecordAuthorization.ts'), 'utf8'
    );
    expect(authorizer).toContain('assembleAuthorizationSubject({');
    expect(authorizer).toContain('loadAuthorizationEvaluationSnapshot(trx, subject, { lock })');

    // Comment-driven response state goes through the shared engine (structurally
    // tenant scoped via tenantDb); no local copy and no direct state write.
    expect(source).not.toContain('updateTicketResponseStateFromComment');
    expect(source).toContain("from '@alga-psa/shared/lib/tickets/responseState'");
    expect(source).toContain('await applyCommentResponseState(trx, {');
    expect(source).not.toContain('LEVERAGE: pattern ' + 'response-state-from-comment');
  });

  it('uses structural tenant scoping for consolidated ticket top-level hydration roots', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');
    const start = source.indexOf('export const getConsolidatedTicketData');
    const end = source.indexOf('// Fetch specific client and contact data if available', start);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const section = source.slice(start, end);

    expect(section).toContain("tenantScopedTable(trx, 'tickets as t', tenant)");
    expect(section).toContain('Comment.getAllbyTicketId(trx, tenant, ticketId, ');
    expect(section).toContain("tenantScopedTable(trx, 'documents as d', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'ticket_resources', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'users', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'statuses', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'boards', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'priorities', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'categories', tenant)");
    expect(section).not.toContain("'t.tenant': tenant");
    expect(section).not.toContain('tenant: tenant');
    expect(section).not.toContain(".where({ 'c.tenant': tenant })");
    expect(section).not.toContain(".where({ tenant })");
    expect(section).not.toContain(".andWhere({ tenant })");
  });

  it('does not load the tenant client list in getConsolidatedTicketData (client pickers are server-searched)', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');
    const start = source.indexOf('export const getConsolidatedTicketData');
    const end = source.indexOf('export const getTicketFormOptions', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const section = source.slice(start, end);

    // The only clients query left is the single client attached to the ticket, keyed by id.
    const clientQueries = section.match(/'clients as c'/g) ?? [];
    expect(clientQueries).toHaveLength(1);
    expect(section).toContain("'c.client_id': ticket.client_id");
    expect(section).not.toContain('getAllClients');
    expect(section).not.toMatch(/\n\s+clients(,|:)/);
    expect(section).not.toContain('clientsWithLogos');
  });

  it('uses structural tenant scoping for consolidated ticket client and bundle roots', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');
    const start = source.indexOf('// Fetch specific client and contact data if available');
    const end = source.indexOf('// Track ticket view analytics', start);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const section = source.slice(start, end);

    expect(section).toContain("tenantScopedTable(trx, 'clients as c', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'contacts', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'client_locations', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'users', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'boards', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'schedule_entries as se', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'ticket_bundle_settings', tenant)");
    // Bundle children and mirrored child comments root on a tenant-scoped `tickets as t` query that
    // the ticket read SQL narrows (selectTicketsReadableBy / ticketReadNarrowedQuery).
    expect(section).toContain('selectTicketsReadableBy');
    expect(section).toContain('ticketReadNarrowedQuery');
    expect(section).toContain("tenantScopedTable(trx, 'tickets as mt', tenant)");
    expect(section).not.toContain("'c.tenant': tenant");
    expect(section).not.toContain('tenant: tenant');
    expect(section).not.toContain(".andWhere({ tenant })");
    expect(section).not.toContain(".where({ tenant, master_ticket_id");
    expect(section).not.toContain("'ct.tenant': tenant");
    expect(section).not.toContain("'mt.tenant': tenant");
  });

  it('reads the ticket contact phone numbers on the contact row, not in a statement of their own', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');
    const start = source.indexOf('// Fetch specific client and contact data if available');
    const end = source.indexOf('// Track ticket view analytics', start);
    const section = source.slice(start, end);

    // The hottest page's statement count is pinned (server/src/test/contract/hotPathQueryBudget.json),
    // so the numbers ride along as a scalar projection on the contact read.
    expect(section).toContain("contactPhoneNumbersForEntityQuery(trx, tenant, 'contacts.contact_name_id').as('phone_numbers')");
    expect(section).not.toContain("tenantScopedTable(trx, 'contact_phone_numbers'");
    // Tenant bound inside the subquery is what keeps it single-shard on Citus.
    expect(source).toContain("tenantScopedTable(conn, 'contact_phone_numbers as cpn', tenant)");
    expect(source).toContain("conn.ref(entityIdColumn)");
  });

  it('delegates consolidated comment bundle provenance to the shared read layer', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');
    const start = source.indexOf('// Comments, with read-time bundle provenance owned by the shared read');
    const end = source.indexOf('// Documents', start);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const section = source.slice(start, end);

    // The join/mapping lives once in the model so refresh paths that call
    // Comment.getAllbyTicketId return the same shape; the action must not
    // rebuild it inline.
    expect(section).toContain('Comment.getAllbyTicketId(trx, tenant, ticketId, ');
    expect(section).not.toContain('ticket_bundle_mirrors as bm');
    expect(section).not.toContain('.leftJoin(');
  });

  it('keeps the bundle provenance joins tenant-co-located in the comment read model', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../models/comment.ts'), 'utf8');
    const start = source.indexOf('getAllbyTicketId:');
    const end = source.indexOf('get: async', start);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const section = source.slice(start, end);

    expect(section).toContain("tenantScopedTable<IComment>(knexOrTrx, 'comments', tenant)");
    expect(section).toContain("tenantJoin(commentsQuery, 'ticket_bundle_mirrors as bm'");
    expect(section).toContain("tenantJoin(commentsQuery, 'comments as src'");
    expect(section).toContain("tenantJoin(commentsQuery, 'tickets as mt'");
    expect(section).toContain("{ type: 'left' }");
    expect(section).not.toContain('.leftJoin(');
  });

  it('uses structural tenant scoping for ticket list and form option roots', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');
    const listBaseStart = source.indexOf('async function buildTicketListBaseQuery');
    const listBaseEnd = source.indexOf('function buildTicketListSearchPrefixTsquery', listBaseStart);
    // The tag/avatar enrichment shared with loadTicketListItemsByIds sits just above the list action.
    const listActionStart = source.indexOf('async function enrichTicketListItems');
    const listActionEnd = source.indexOf('export const getAllMatchingTicketIds', listActionStart);
    const boardIdsStart = source.indexOf('export const getTicketBoardIds');
    const boardIdsEnd = source.indexOf('export const getTicketFormOptions', boardIdsStart);
    const optionsStart = source.indexOf('export const getTicketFormOptions');
    const optionsEnd = source.indexOf('export async function updateTicketInTransaction', optionsStart);

    expect(listBaseStart).toBeGreaterThanOrEqual(0);
    expect(listBaseEnd).toBeGreaterThan(listBaseStart);
    expect(listActionStart).toBeGreaterThanOrEqual(0);
    expect(listActionEnd).toBeGreaterThan(listActionStart);
    expect(boardIdsStart).toBeGreaterThanOrEqual(0);
    expect(boardIdsEnd).toBeGreaterThan(boardIdsStart);
    expect(optionsStart).toBeGreaterThanOrEqual(0);
    expect(optionsEnd).toBeGreaterThan(optionsStart);

    const listBaseSection = source.slice(listBaseStart, listBaseEnd);
    const listActionSection = source.slice(listActionStart, listActionEnd);
    const boardIdsSection = source.slice(boardIdsStart, boardIdsEnd);
    const optionsSection = source.slice(optionsStart, optionsEnd);

    // Filters compile through the predicate compiler; no hand-written filter clauses remain here.
    expect(listBaseSection).toContain('compilePredicateFragment(');
    expect(listBaseSection).toContain('ticketFiltersToPredicates(');
    expect(listBaseSection).not.toContain(".whereIn('t.board_id'");
    expect(listBaseSection).not.toContain('tc.master_ticket_id = t.ticket_id');
    expect(listBaseSection).not.toContain(".where('t.client_id'");
    expect(listBaseSection).not.toContain(".where('tenant', tenant)");

    // Tenant correlation lives in the compiler (every hop) and in each computed resolver.
    const compilerSource = fs.readFileSync(
      path.resolve(__dirname, '../../../predicates/src/sql/compile.ts'),
      'utf8'
    );
    expect(compilerSource).toContain('const tenant = tenantColumnOf(this.schema);');
    expect(compilerSource).toContain("bindings: [`${childAlias}.${tenant}`, `${parentAlias}.${tenant}`]");
    const schemaSource = fs.readFileSync(path.resolve(__dirname, '../../../../shared/lib/ticketQuery/ticketQuerySchema.ts'), 'utf8');
    // Each resolver subquery `AS __x` in COMPUTED_RESOLVERS opens with the scope built for that
    // alias, which correlates on tenant and, given a tenant, filters on it by value.
    const resolversStart = schemaSource.indexOf('const COMPUTED_RESOLVERS = (() => {');
    const resolversEnd = schemaSource.indexOf('} satisfies Record<string, Resolver>;', resolversStart);
    expect(resolversStart).toBeGreaterThanOrEqual(0);
    expect(resolversEnd).toBeGreaterThan(resolversStart);
    const resolversSection = schemaSource.slice(resolversStart, resolversEnd);
    const resolverTables = resolversSection.match(/FROM \w+ AS __(\w+) WHERE \$\{\1\.sql\}/g) ?? [];
    const resolverSubqueries = resolversSection.match(/FROM \w+ AS __\w+/g) ?? [];
    expect(resolverSubqueries.length).toBeGreaterThan(0);
    expect(resolverTables).toHaveLength(resolverSubqueries.length);
    for (const [, name] of resolversSection.matchAll(/WHERE \$\{(\w+)\.sql\}/g)) {
      expect(resolversSection).toContain(`const ${name} = tenantScope('__${name}', alias, tenant);`);
    }
    expect(schemaSource).toContain('{ sql: `${subAlias}.tenant = ??`, bindings: [`${alias}.tenant`] }');
    expect(schemaSource).toContain('{ sql: `${subAlias}.tenant = ? AND ${subAlias}.tenant = ??`, bindings: [tenant, `${alias}.tenant`] }');

    // Elsewhere in the file the correlation need not sit immediately after the FROM: R9's "any
    // board's copy of this standard category" joins a second copy of `categories` and correlates
    // it to the first. Every alias the file introduces still correlates its own tenant, either
    // through the shared `tenantScope` builder (which correlates to the outer alias and pins the
    // tenant by value when it is known) or by a correlation written out in place.
    const resolverAliases = [...schemaSource.matchAll(/(?:FROM|JOIN)\s+\w+\s+AS\s+(__\w+)/g)].map(
      (match) => match[1]
    );
    expect(resolverAliases.length).toBeGreaterThan(0);
    const unscopedAliases = [...new Set(resolverAliases)].filter((alias) => !(
      new RegExp(`tenantScope\\('${alias}',`).test(schemaSource)
      || new RegExp(`${alias}\\.tenant = (\\?\\?|__\\w+\\.tenant)`).test(schemaSource)
    ));
    expect(unscopedAliases, 'resolver subquery aliases with no tenant correlation').toEqual([]);

    expect(listActionSection).toContain("tenantScopedTable(trx, 'tag_mappings as tm', tenant)");
    expect(listActionSection).not.toContain(".where('tm.tenant', tenant)");

    expect(boardIdsSection).toContain("tenantScopedTable(trx, 'tickets as t', tenant)");
    expect(boardIdsSection).not.toContain(".where('t.tenant', tenant)");

    expect(optionsSection).toContain("tenantScopedTable(trx, 'statuses', tenant)");
    expect(optionsSection).toContain("tenantScopedTable(trx, 'priorities', tenant)");
    expect(optionsSection).toContain("tenantScopedTable(trx, 'boards', tenant)");
    expect(optionsSection).toContain("tenantScopedTable(trx, 'categories', tenant)");
    // The client filter is a server-searched picker; form options never load the client list.
    expect(optionsSection).not.toContain("'clients as c'");
    expect(optionsSection).not.toContain('getClientLogoUrlsBatch');
    expect(optionsSection).toContain("tenantScopedTable(trx, 'users', tenant)");
    expect(optionsSection).not.toContain(".where({ tenant, item_type: 'ticket' })");
    expect(optionsSection).not.toContain(".where({ tenant })");
    expect(optionsSection).not.toContain(".where({ 'c.tenant': tenant })");
  });

  it('uses tenant facade-derived tables for ticket list indexed search roots', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');
    const start = source.indexOf('function applyTicketListIndexedSearchFilter');
    const end = source.indexOf('function applyTicketListSort', start);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const section = source.slice(start, end);

    expect(section).toContain("tenantScopedDerivedTableSql(trx, tenant, 'app_search_index', 'si')");
    expect(section).toContain("tenantScopedDerivedTableSql(trx, tenant, 'tickets', 't2')");
    expect(section).toContain("tenantScopedDerivedTableSql(trx, tenant, 'tickets', 'child')");
    expect(section).toContain("tenantScopedDerivedTableSql(trx, tenant, 'tickets', 'tc')");
    expect(section).toContain("const childSearchIndexTenantPredicate = tenantWhereColumnSql(trx, tenant, 'child.tenant', 'si.tenant')");
    expect(section).toContain('ON ${childSearchIndexTenantPredicate.sql}');
    expect(section).toContain('const searchMatchesJoin = tenantJoinSubquerySql(');
    expect(section).toContain('trx.raw(unionSql, unionBindings)');
    expect(section).toContain("rootTenantColumn: 't.tenant'");
    expect(section).toContain("joinedTenantColumn: 'sm.tenant'");
    expect(section).toContain('return baseQuery.joinRaw(searchMatchesJoin.sql');
    expect(section).toContain('...searchIndex.bindings');
    expect(section).toContain('...titleSearchTickets.bindings');
    expect(section).toContain('...childSearchIndexTenantPredicate.bindings');
    expect(section).toMatch(/legDBindings\.push\([\s\S]*\.\.\.childTickets\.bindings,[\s\S]*\.\.\.childSearchIndexTenantPredicate\.bindings,[\s\S]*\['ticket', 'ticket_comment'\]/);
    expect(section).toMatch(/const unionBindings: Knex\.RawBinding\[\] = \[[\s\S]*\.\.\.legABindings,[\s\S]*\.\.\.legBBindings,[\s\S]*\.\.\.legDBindings,[\s\S]*\]/);
    expect(section).not.toContain('FROM app_search_index si');
    expect(section).not.toContain('WHERE si.tenant = ?::uuid');
    expect(section).not.toContain('FROM tickets t2');
    expect(section).not.toContain('WHERE t2.tenant = ?::uuid');
    expect(section).not.toContain('FROM tickets tc');
    expect(section).not.toContain('WHERE tc.tenant = ?::uuid');
    expect(section).not.toContain('child.tenant = si.tenant');
    expect(section).not.toContain('sm.tenant = t.tenant');
  });

  it('uses structural tenant scoping for ticket update transaction roots', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');
    const start = source.indexOf('export async function updateTicketInTransaction');
    const end = source.indexOf('export const updateTicketWithCache', start);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const section = source.slice(start, end);

    expect(section).toContain("tenantScopedTable(trx, 'tickets', tenant)");
    // Priorities are no longer read here: the Impact × Urgency and family rules live in the shared
    // board-field rules module, which scopes every read through `tenantDb(conn, tenant)`.
    expect(section).toContain('prepareTicketFieldPatchOrThrow(trx, tenant,');
    expect(section).not.toContain("tenantScopedTable(trx, 'priorities', tenant)");
    expect(
      fs.readFileSync(path.resolve(__dirname, '../../../../shared/lib/tickets/boardFieldRules.ts'), 'utf8')
    ).toContain('tenantDb(conn, tenant)');
    expect(section).toContain("tenantScopedTable(trx, 'categories', tenant)");
    expect(section).toContain("tenantScopedTable(trx, 'statuses', tenant)");
    // Additional-agent re-keying now lives in the @alga-psa/db helper the model,
    // REST and ordinary paths share; assert it stays structurally scoped there.
    expect(section).toContain('prepareTicketResourceReassignment(');
    // Bundle settings / propagation now live in ticketBundleUtils so the
    // server-action and REST paths share one engine; assert they stay behind
    // the facade there.
    expect(section).toContain('propagateBundleMasterStatus(');
    expect(section).not.toContain(".where({ ticket_id: id, tenant: tenant })");
    expect(section).not.toContain(".where('tenant', tenant)");
    expect(section).not.toContain('tenant: tenant,');
    expect(section).not.toContain('.where({ tenant, master_ticket_id: id })');

    const bundleUtils = fs.readFileSync(path.resolve(__dirname, './ticketBundleUtils.ts'), 'utf8');
    expect(bundleUtils).toContain("tenantScopedTable(trx, 'ticket_bundle_settings', tenant)");
    expect(bundleUtils).toContain("tenantScopedTable(trx, 'ticket_bundle_status_propagations', ctx.tenant)");

    const resourceHelper = fs.readFileSync(
      path.resolve(__dirname, '../../../db/src/lib/reassignTicketResources.ts'), 'utf8');
    expect(resourceHelper).toContain("tenantScopedTable(trx, 'ticket_resources', tenant)");
    expect(resourceHelper).toContain('return tenantDb(conn, tenant).table(table);');
  });

  it('uses structural tenant scoping for optimized comment mirroring and bundle child roots', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './optimizedTicketActions.ts'), 'utf8');
    const commentStart = source.indexOf('export async function addTicketCommentInTransaction');
    const commentEnd = source.indexOf('export async function addTicketCommentWithCacheForCurrentUser', commentStart);
    const bundleStart = source.indexOf('export const fetchBundleChildrenForMaster');
    const bundleEnd = source.indexOf('export const getTicketsForListWithCursor', bundleStart);

    expect(commentStart).toBeGreaterThanOrEqual(0);
    expect(commentEnd).toBeGreaterThan(commentStart);
    expect(bundleStart).toBeGreaterThanOrEqual(0);
    expect(bundleEnd).toBeGreaterThan(bundleStart);

    const commentSection = source.slice(commentStart, commentEnd);
    const bundleSection = source.slice(bundleStart, bundleEnd);

    expect(commentSection).toContain("tenantScopedTable(trx, 'ticket_bundle_settings', tenant)");
    expect(commentSection).toContain("tenantScopedTable(trx, 'tickets', tenant)");
    expect(commentSection).toContain('mirrorCommentToChild(trx, tenant');
    expect(commentSection).not.toContain('.where({ tenant, master_ticket_id: ticketId })');

    // The mirror write moved into ticketBundleUtils.mirrorCommentToChild; the
    // structural tenant scoping assertions follow it there.
    const utilsSource = fs.readFileSync(path.resolve(__dirname, './ticketBundleUtils.ts'), 'utf8');
    const mirrorStart = utilsSource.indexOf('export async function mirrorCommentToChild');
    const mirrorEnd = utilsSource.indexOf('export type BundleAfterCommitPublication', mirrorStart);
    expect(mirrorStart).toBeGreaterThanOrEqual(0);
    expect(mirrorEnd).toBeGreaterThan(mirrorStart);
    const mirrorSection = utilsSource.slice(mirrorStart, mirrorEnd);
    expect(mirrorSection).toContain("tenantScopedTable(trx, 'ticket_bundle_mirrors', tenant)");
    expect(mirrorSection).toContain("tenantDb(trx, tenant).table('comment_threads')");
    expect(mirrorSection).toContain("tenantDb(trx, tenant).table('comments')");
    expect(mirrorSection).not.toContain('.where({\n              tenant,\n              source_comment_id');

    expect(bundleSection).toContain('selectTicketsReadableBy');
    expect(bundleSection).not.toContain("'t.tenant': tenant");
  });
});
