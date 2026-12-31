// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = (relativePath: string) => readFileSync(resolve(__dirname, relativePath), 'utf8');

const boardActions = source('board-actions/boardActions.ts');
// Board create, update and delete moved to one service the settings actions and the REST board
// API both call (ee/plans/2026-11-21-itil-remediation, F103); the same scoping contract holds
// there, so it is read as part of the board surface.
const boardLifecycle = source('../services/boardLifecycle.ts');
// Seeding a board's ticket statuses from the standard set sits below every package that creates a
// board (F111), so the one create can be called from the Temporal worker and from onboarding too.
const boardTicketDefaults = source('../../../../shared/lib/boardTicketDefaults.ts');
const exportActions = source('../lib/recordsExport/ticketListExport.ts');
const formActions = source('ticketFormActions.ts');
const importActions = source('ticketImportActions.ts');
const boardStatsStart = boardActions.indexOf('export const getBoardListStats');
const boardStatsEnd = boardActions.indexOf('\nexport const createBoard', boardStatsStart);
const boardStatsSource = boardActions.slice(boardStatsStart, boardStatsEnd);
const boardActionsWithoutStats = `${boardActions.slice(0, boardStatsStart)}${boardActions.slice(boardStatsEnd)}`;

const tenantOwnedRoots = [
  'boards',
  'users',
  'teams',
  'priorities',
  'clients',
  'contacts',
  'statuses',
  'categories',
  'tickets',
  'inbound_ticket_defaults',
  'status_sla_pause_config',
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function expectNoDirectTenantRoots(sourceText: string): void {
  for (const table of tenantOwnedRoots) {
    const rootPattern = new RegExp(
      `\\b(?:trx|db|boardTrx)\\s*(?:<[^>]+>)?\\(\\s*['"]${escapeRegExp(table)}(?:\\s+as\\s+\\w+)?['"]\\s*\\)(?!\\s*\\.columnInfo\\(\\))`
    );
    expect(sourceText).not.toMatch(rootPattern);
  }
}

describe('ticket peripheral action tenant-scoped query contract', () => {
  it('routes tenant-owned roots through tenantDb in the owned peripheral action files', () => {
    expect(boardActions).toContain("tenantDb(trx, tenant).table<IBoard>('boards')");
    // The lifecycle service scopes its own board reads and writes the same way.
    expect(boardLifecycle).toContain("tenantScopedTable<IBoard>('boards')");
    expect(boardLifecycle).toContain("tenantScopedTable('status_sla_pause_config')");
    expect(exportActions).toContain('const db = tenantDb(trx, tenant)');
    expect(formActions).toContain("tenantDb(trx, tenant).table<IBoard>('boards')");
    expect(importActions).toContain("tenantScopedTable('boards')");
    expect(importActions).toContain("tenantScopedTable('contacts')");
  });

  it('does not leave direct query roots for tenant-owned peripheral tables', () => {
    expectNoDirectTenantRoots(boardActionsWithoutStats);
    expectNoDirectTenantRoots(boardLifecycle);
    expectNoDirectTenantRoots(boardTicketDefaults);
    expectNoDirectTenantRoots(exportActions);
    expectNoDirectTenantRoots(formActions);
    expectNoDirectTenantRoots(importActions);
  });

  it('keeps aggregate board statistics explicitly tenant-scoped and tenant-joins statuses', () => {
    expect(boardStatsSource).toContain(".where('t.tenant', tenant)");
    expect(boardStatsSource).toContain(".andOn('t.tenant', 's.tenant')");
    expect(boardStatsSource).toContain(".where({ tenant, status_type: 'ticket' })");
    expect(boardStatsSource.match(/\.where\(\{ tenant \}\)/g)).toHaveLength(2);
  });

  it('keeps board schema/reference access outside the tenant facade', () => {
    // One place reads the standard set: the shared status seeder the board create calls.
    expect(boardTicketDefaults).toContain("tenantDb(trx, tenant).table('standard_statuses')");
    expect(boardLifecycle).not.toContain("table('standard_statuses')");
    expect(boardTicketDefaults.match(/tenantDb\(trx, tenant\)\.table\('statuses'\)\.columnInfo\(\)/g)).toHaveLength(1);
    expect(boardLifecycle.match(/tenantDb\(trx, tenant\)\.table\('statuses'\)\.columnInfo\(\)/g)).toHaveLength(1);
  });
});
