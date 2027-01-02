import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

describe('reference-data tenant-scoped query contract', () => {
  it('uses structural tenant scoping for priority model roots', () => {
    const source = readFileSync(resolve(__dirname, 'models/priority.ts'), 'utf8');
    expect(source).toContain("tenantDb(knexOrTrx, tenant).table<IPriority>('priorities')");
    expect(source).toContain('prioritiesQuery(knexOrTrx, tenant)');
    expect(source).not.toContain('createTenantScopedQuery');
    expect(source).not.toContain(".where({ tenant })");
    expect(source).not.toContain(".where({ priority_id: id, tenant })");
  });

  it('uses structural tenant scoping for board and priority action roots', () => {
    const boardSource = readFileSync(resolve(__dirname, 'actions/boardActions.ts'), 'utf8');
    const prioritySource = readFileSync(resolve(__dirname, 'actions/priorityActions.ts'), 'utf8');

    // The board list body moved to lib/referenceListQueries (shared with the batched loader).
    const listQuerySource = readFileSync(resolve(__dirname, 'lib/referenceListQueries.ts'), 'utf8');
    expect(listQuerySource).toContain("tenantDb(trx, tenant).table('boards')");
    expect(prioritySource).toContain('tenantScopedTable(trx,');
    expect(prioritySource).toContain("tenantScopedTable(trx, 'boards', tenant)");
    expect(prioritySource).toContain("tenantScopedTable(trx, 'priorities', tenant)");

    expect(boardSource).not.toContain('createTenantScopedQuery');
    expect(prioritySource).not.toContain('createTenantScopedQuery');
    expect(boardSource).not.toContain("trx('boards')");
    expect(prioritySource).not.toContain("trx('boards')");
    expect(prioritySource).not.toContain("trx('priorities')");
    expect(prioritySource).not.toContain(".where('tenant', tenant)");
  });

  it('uses structural tenant scoping for status action roots', () => {
    const source = readFileSync(resolve(__dirname, 'actions/status-actions/statusActions.ts'), 'utf8');

    expect(source).toContain("tenantDb(trx, tenant).table<IStatus>('statuses')");
    expect(source).toContain('statusesQuery(trx, tenant)');
    expect(source).toContain('statusesQuery(trx, tenant).where({ status_id: statusId }).forUpdate().first()');
    expect(readFileSync(resolve(__dirname, 'lib/referenceListQueries.ts'), 'utf8')).toContain('statusesQuery(trx, tenant)');
    expect(source).toContain('statusesQuery(trx, tenantId)');

    expect(source).not.toContain('createTenantScopedQuery');
    expect(source).not.toContain("const existingStatus = await trx('statuses')");
    expect(source).not.toContain("const maxOrder = await trx('statuses')");
    expect(source).not.toContain("const existingDefault = await trx('statuses')");
    expect(source).not.toContain("await trx('statuses')");
    expect(source).not.toContain("trx<IStatus>('statuses')\n        .where");
    expect(source).not.toContain(".where('tenant', tenant)");
  });

  it('uses structural tenant scoping for selected reference-data import defaults', () => {
    const source = readFileSync(resolve(__dirname, 'actions/referenceDataActions.ts'), 'utf8');

    expect(source).toContain('tenantScopedTable(trx,');
    expect(source).toContain("tenantScopedTable(trx, 'statuses', tenant)");
    expect(source).toContain("tenantScopedTable(trx, 'boards', tenant)");
    expect(source).toContain("tenantDb(trx, tenant).table(config.targetTable)");
    expect(source).not.toContain('createTenantScopedQuery');
    expect(source).not.toContain(".where({ tenant, board_id: boardId, status_type: 'ticket' })");
    expect(source).not.toContain(".where({ tenant: tenant, is_default: true })");
  });

  it('getAllBoards and getStatuses run the shared list bodies, so loadReferenceLists cannot diverge (alga-2026-0003109)', () => {
    const boardSource = readFileSync(resolve(__dirname, 'actions/boardActions.ts'), 'utf8');
    const statusSource = readFileSync(resolve(__dirname, 'actions/status-actions/statusActions.ts'), 'utf8');
    const listQuerySource = readFileSync(resolve(__dirname, 'lib/referenceListQueries.ts'), 'utf8');

    expect(boardSource).toContain('return loadBoards(db, tenant, includeAll);');
    expect(statusSource).toContain('return await loadStatuses(db, tenant, type, boardId);');
    // main's getStatuses (the one the activities page calls) applies no per-seat board scope; only
    // getTicketStatuses does, with readableBoardIdsForOptions. The shared body must stay equal to getStatuses.
    expect(listQuerySource).not.toContain('readableBoardIdsForOptions');
    expect(listQuerySource).toContain("query.whereNotNull('board_id');");
    expect(statusSource).toContain('const readableBoardIds = await readableBoardIdsForOptions(trx, tenant, user as IUserWithRoles);');
  });
});
