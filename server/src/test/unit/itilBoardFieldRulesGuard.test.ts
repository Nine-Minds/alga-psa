/**
 * T233–T235 — F135, F136 of `ee/plans/2026-11-21-itil-remediation` (`guard`).
 *
 * The guard is what keeps the rules applied after this plan: a new picker that queries
 * `priorities` or `categories` itself, or a new writer that sets a ticket's priority, category or
 * board directly, fails the build. The contract half names the writers the PRD lists and requires
 * each of them to reach the shared rules.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const GUARD = path.join(REPO_ROOT, 'scripts/guard-ticket-board-field-rules.mjs');

function source(relativePath: string): string {
  return fs.readFileSync(path.resolve(REPO_ROOT, relativePath), 'utf8');
}

function runGuard(root: string): { status: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [GUARD, '--root', root], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

/** A throwaway tree with one file, scanned as if it were the repository. */
function fixtureTree(relativePath: string, contents: string): string {
  const root = fs.mkdtempSync(path.join(REPO_ROOT, '.tmp-board-field-guard-'));
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return root;
}

describe('ticket board field rules guard', () => {
  it('installs the scanner dependency before running in a clean CI checkout', () => {
    const workflow = parse(source('.github/workflows/ticket-board-field-rules-guard.yml'));
    const steps = workflow.jobs['ticket-board-field-rules-guard'].steps;
    const setup = steps.findIndex((step: any) => step.uses?.startsWith('actions/setup-node@'));
    const install = steps.findIndex((step: any) => step.run === 'npm ci --ignore-scripts');
    const scan = steps.findIndex((step: any) => step.run === 'npm run guard:ticket-board-field-rules');
    expect(setup).toBeGreaterThan(-1);
    expect(Number(steps[setup].with['node-version'])).toBeGreaterThanOrEqual(22);
    expect(install).toBeGreaterThan(setup);
    expect(scan).toBeGreaterThan(install);
    const manifest = JSON.parse(source('package.json'));
    const lock = JSON.parse(source('package-lock.json'));
    expect(manifest.devDependencies.typescript).toBeTruthy();
    expect(lock.packages['node_modules/typescript'].version).toBeTruthy();
  });

  it('T233: passes on the repository', () => {
    const result = runGuard(REPO_ROOT);
    expect(result.output).toContain('[ticket-board-field-rules] OK');
    expect(result.status).toBe(0);
  }, 120_000);

  it('T234: fails on a picker that queries categories by board itself', () => {
    const root = fixtureTree(
      'packages/tickets/src/actions/newCategoryPicker.ts',
      `import { tenantDb } from '@alga-psa/db';

export async function listCategoriesForTheForm(trx: unknown, tenant: string, boardId: string) {
  return tenantDb(trx as never, tenant)
    .table('categories')
    .where({ board_id: boardId })
    .select('*');
}
`
    );
    try {
      const result = runGuard(root);
      expect(result.status).toBe(1);
      expect(result.output).toContain('reads `categories` directly');
      expect(result.output).toContain('newCategoryPicker.ts');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it('T234: fails on a writer that updates a ticket’s priority directly', () => {
    const root = fixtureTree(
      'packages/tickets/src/actions/quickPriorityWrite.ts',
      `import { tenantDb } from '@alga-psa/db';

export async function setPriority(trx: unknown, tenant: string, ticketId: string, priorityId: string) {
  await tenantDb(trx as never, tenant)
    .table('tickets')
    .where({ ticket_id: ticketId })
    .update({ priority_id: priorityId });
}
`
    );
    try {
      const result = runGuard(root);
      expect(result.status).toBe(1);
      expect(result.output).toContain('writes `tickets.priority_id` directly');
      expect(result.output).toContain('quickPriorityWrite.ts');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it('T234: fails on a writer that reaches the table through a helper', () => {
    // `tenantScopedTable(trx, 'tickets', tenant)` names the table through a helper, not
    // `.table('tickets')`; the guard reads the helper shape too, so a writer cannot hide there.
    const root = fixtureTree(
      'packages/tickets/src/actions/helperPriorityWrite.ts',
      `import { tenantScopedTable } from '@alga-psa/db';

export async function setPriority(trx: unknown, tenant: string, ticketId: string, priorityId: string) {
  await tenantScopedTable(trx as never, 'tickets', tenant)
    .where({ ticket_id: ticketId })
    .update({ priority_id: priorityId });
}
`
    );
    try {
      const result = runGuard(root);
      expect(result.status).toBe(1);
      expect(result.output).toContain('writes `tickets.priority_id` directly');
      expect(result.output).toContain('helperPriorityWrite.ts');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it.each([
    ['callable transaction update', "trx('tickets').update({ priority_id: id })", 'priority_id'],
    ['callable transaction insert', "trx('tickets').insert({ board_id: board })", 'board_id'],
    ['generic callable knex', "knex<Ticket>('tickets as t').where({ tenant }).update({ category_id: id })", 'category_id'],
    ['multiline callable root', "trx(\n `tickets`\n).where({ tenant })\n.update(\n{ subcategory_id: id })", 'subcategory_id'],
    ['object alias', "trx({ t: 'tickets' }).update({ 'priority_id': id })", 'priority_id'],
    ['shorthand field', "trx('tickets').update({ priority_id })", 'priority_id'],
    ['array insert', "trx('tickets').insert([{ board_id: board }])", 'board_id'],
    // The AMP applier's shape: the table and the row are assembled in variables first.
    ['table named through a variable', "const table = 'tickets'; trx(table).insert({ board_id: board })", 'board_id'],
    ['payload named through a variable', "const values = { priority_id: id }; trx('tickets').insert(values)", 'priority_id'],
    [
      'both named through variables, assigned in a branch',
      `let table = 'comments';
let values: Record<string, unknown> = { body };
if (entity === 'tickets') { table = 'tickets'; values = { category_id: id }; }
await own.table(table).insert(values);`,
      'category_id',
    ],
    ['array of rows named through a variable', "const rows = [{ subcategory_id: id }]; trx('tickets').insert(rows)", 'subcategory_id'],
  ])('T234: rejects %s', (_name, body, field) => {
    const root = fixtureTree('packages/tickets/src/actions/newWrite.ts', body);
    try {
      const result = runGuard(root);
      expect(result.status).toBe(1);
      expect(result.output).toContain(`writes \`tickets.${field}\` directly`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('T234: does not associate a ticket read with a different table write or comments', () => {
    const root = fixtureTree('packages/tickets/src/actions/readTicket.ts', `
      trx('tickets').where({ tenant }).first();
      trx('audit_log').insert({ board_id: board });
      // trx('tickets').update({ priority_id: id });
    `);
    try {
      expect(runGuard(root).status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('T234: an update whose payload is built elsewhere is not a ticket field write', () => {
    // The guard resolves a payload variable to the literals this file assigns it, and this one
    // holds no board-owned field; a nearby `priority_id` in an unrelated call must not be mistaken
    // for this update's. A payload assembled from an argument is still beyond it — F136 covers
    // those writers instead.
    const root = fixtureTree(
      'packages/sla/src/services/slaWrite.ts',
      `import { tenantScopedTable } from '@alga-psa/db';

export async function stampSla(trx: unknown, tenant: string, ticketId: string, priorityId: string) {
  const slaUpdateData: Record<string, unknown> = { sla_started_at: new Date() };
  await tenantScopedTable(trx as never, tenant, 'tickets')
    .where({ ticket_id: ticketId })
    .update(slaUpdateData);
  await logSlaEvent(trx, tenant, ticketId, 'sla_started', { priority_id: priorityId });
}

declare function logSlaEvent(...args: unknown[]): Promise<void>;
`
    );
    try {
      expect(runGuard(root).status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  // One fixture per call shape that names a table, so a shape the guard cannot see yet fails here
  // rather than slipping into the product. Each is written in a file that is not on the allow-list.
  const readForms: Array<[name: string, body: string, table: string]> = [
    ['raw SQL', "const sql = `SELECT * FROM categories WHERE tenant = ?`; conn.raw(sql, [tenant]);", 'categories'],
    ['an object alias', "db({ c: 'categories' }).select('*')", 'categories'],
    ['a generic helper', "tenantScopedTable<Priority>(trx, 'priorities', tenant)", 'priorities'],
    ['a multiline structural type', "db.table<{ id: string; name: string }>(\n'categories'\n)", 'categories'],
    ['an indexer helper', "createTenantScopedIndexerQuery<Row>(knex, 'categories', 'cat', tenant)", 'categories'],
    ['an unknown helper', "customLookup('priorities', tenant)", 'priorities'],
    ['a backtick literal', 'db(`categories`)', 'categories'],
    ['a query after a URL', "const url = 'http://example.invalid'; db('priorities')", 'priorities'],
    [
      'a query-builder method',
      `export async function list(conn: any, tenant: string) {
  return conn.table('priorities').where({ tenant, item_type: 'ticket' });
}`,
      'priorities',
    ],
    [
      'from()',
      `export async function list(conn: any, tenant: string) {
  return conn.from('categories').where({ tenant });
}`,
      'categories',
    ],
    [
      'a helper with leading arguments',
      `import { tenantScopedTable } from '@alga-psa/db';

export async function list(trx: any, tenant: string) {
  return tenantScopedTable(trx, 'priorities', tenant).where({ item_type: 'ticket' });
}`,
      'priorities',
    ],
    [
      'the join family, aliased',
      `export function label(db: any, query: any) {
  db.tenantJoin(query, 'categories as cat', 't.category_id', 'cat.category_id', { type: 'left' });
  return query;
}`,
      'categories',
    ],
    [
      'leftJoin with a join callback',
      `export function label(query: any) {
  return query.leftJoin('priorities as p', function joinPriority(this: any) {
    this.on('t.priority_id', 'p.priority_id');
  });
}`,
      'priorities',
    ],
    [
      'a helper whose name ends in Join',
      `import { tenantLeftJoin } from '@alga-psa/db';

export function label(trx: any, tenant: string, query: any) {
  return tenantLeftJoin(trx, tenant, query, 'categories as cat', 't.category_id', 'cat.category_id');
}`,
      'categories',
    ],
    [
      'a callable connection',
      `export async function list(trx: any, tenant: string) {
  return trx('categories').select('category_id').where({ tenant });
}`,
      'categories',
    ],
    [
      'a call spread over several lines',
      `export async function list(conn: any, tenant: string) {
  return conn
    .from(
      'priorities'
    )
    .where({ tenant });
}`,
      'priorities',
    ],
  ];

  it.each(readForms)('T234: fails on a read through %s', (name, body, table) => {
    const root = fixtureTree(`packages/tickets/src/lib/newReader.ts`, `${body}\n`);
    try {
      const result = runGuard(root);
      expect(result.status, `${name} must be reported`).toBe(1);
      expect(result.output).toContain(`reads \`${table}\` directly`);
      expect(result.output).toContain('newReader.ts');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it('T234: a table name compared as a value is not a read', () => {
    // `dataType === 'categories'` and an i18n key are not table references: no call names them.
    const root = fixtureTree(
      'packages/tickets/src/lib/notAReader.ts',
      `export function label(dataType: string, t: (key: string) => string) {
  if (dataType === 'categories' || dataType === 'priorities') return t('categories');
  return [{ name: 'priorities' }].map((row) => row.name).join(',');
}
`
    );
    try {
      expect(runGuard(root).status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it('T234: an allow-list entry whose file no longer reads the tables is reported', () => {
    // The list cannot rot: a file that stopped reading these tables has to leave the list.
    const root = fixtureTree(
      'packages/tickets/src/lib/labelViewModelProvider.ts',
      `export function label(row: { category_name?: string | null }) {
  return row.category_name ?? 'No Category';
}
`
    );
    try {
      const result = runGuard(root);
      expect(result.status).toBe(1);
      expect(result.output).toContain('is on the read allow-list but no longer reads');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it('T234: a file on the allow-list is not a violation', () => {
    // The same two shapes, in a file the guard names: the rules themselves may read the rows.
    const root = fixtureTree(
      'shared/lib/tickets/boardFieldRules.ts',
      `export async function listPrioritiesForBoard(conn: any, tenant: string) {
  return conn.table('priorities').where({ item_type: 'ticket' });
}
`
    );
    try {
      expect(runGuard(root).status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it('T235: every writer the PRD names reaches the shared rules', () => {
    // The writers of the PRD's refuse/fall-back table, and what each of them has to import or
    // call. A writer that stops reaching the rules fails here before the guard sees it.
    const writers: Array<[file: string, needle: string]> = [
      // Creates: all of them funnel through the model, which applies the rules itself.
      ['shared/models/ticketModel.ts', 'prepareTicketCreateFields'],
      ['packages/client-portal/src/actions/client-portal-actions/client-tickets.ts', 'isBoardFieldRuleError'],
      ['packages/tickets/src/lib/recordsImport/ticketRowImporter.ts', "boardFieldPolicy: 'refuse'"],
      ['ee/packages/microsoft-teams/src/lib/teams/actions/teamsActionRegistry.ts', 'defaultPriorityForBoard'],
      ['shared/workflow/runtime/actions/businessOperations/assetMaintenance.ts', 'findBoardFieldProblems'],
      ['shared/rmm/alerts/ticketCreator.ts', 'resolveTicketPriorityFields'],
      ['ee/server/src/lib/integrations/huntress/incidents/ticketCreator.ts', 'prepareTicketCreateFields'],
      ['packages/telephony/src/services/autoTicketFromCall.ts', "boardFieldPolicy: 'fallback'"],
      ['shared/billingClients/renewalTicket.ts', "boardFieldPolicy: 'fallback'"],
      ['shared/workflow/runtime/actions/businessOperations/tickets.ts', "boardFieldPolicy: 'fallback'"],
      ['packages/tickets/src/actions/inboundActions.ts', "boardFieldPolicy: 'fallback'"],
      ['server/src/lib/service-requests/providers/builtins/ticketOnlyExecutionProvider.ts', 'resolveTicketPriorityFields'],
      ['packages/jobs/src/lib/migrations/apply/entityAppliers.ts', "boardFieldPolicy: 'fallback'"],
      ['shared/workflow/actions/emailWorkflowActions.ts', "boardFieldPolicy: 'fallback'"],
      // Updates.
      ['packages/tickets/src/actions/ticketActions.ts', 'prepareTicketFieldPatchOrThrow'],
      ['packages/tickets/src/actions/optimizedTicketActions.ts', 'prepareTicketFieldPatchOrThrow'],
      ['server/src/lib/api/services/TicketService.ts', 'prepareTicketFieldPatch'],
      ['packages/user-activities/src/actions/activityStatusActions.ts', 'prepareTicketFieldPatch'],
      ['packages/tickets/src/actions/ticketBundleUtils.ts', 'prepareTicketFieldPatch'],
      ['packages/co-managed/src/ticketEditing.ts', 'findBoardFieldProblems'],
      // Board lifecycle: the rules decide a board's default priority and its kind.
      ['packages/tickets/src/services/boardLifecycle.ts', 'defaultPriorityForBoardRow'],
    ];

    for (const [file, needle] of writers) {
      expect(source(file), `${file} must reach the shared rules (${needle})`).toContain(needle);
    }
  });
});
