import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const source = readFileSync(
  path.resolve(
    import.meta.dirname,
    '../../../../../ee/server/src/lib/actions/auth/authorizationBundleActions.ts',
  ),
  'utf8',
);

function sectionBetween(start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = startIndex === -1 ? -1 : source.indexOf(end, startIndex + start.length);

  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);

  return source.slice(startIndex, endIndex);
}

function sectionFrom(start: string): string {
  const startIndex = source.indexOf(start);

  expect(startIndex).toBeGreaterThanOrEqual(0);

  return source.slice(startIndex);
}

const seedSection = sectionBetween(
  'export const seedStarterAuthorizationBundlesAction',
  'export const cloneAuthorizationBundleAction'
);
const draftEditorSection = sectionBetween(
  'export const getAuthorizationBundleDraftEditorAction',
  'export const upsertAuthorizationBundleDraftRuleAction'
);
const assignmentsSection = sectionBetween(
  'export const listAuthorizationBundleAssignmentsAction',
  'export const listAuthorizationSimulationPrincipalsAction'
);
const simulationOptionsSection = sectionBetween(
  'export const listAuthorizationSimulationPrincipalsAction',
  'function normalizeBundleRules'
);
const simulationRecordLoaderSection = sectionBetween(
  'async function loadSimulationRecord',
  'function getSimulationModeValidationError'
);
const runSimulationSection = sectionBetween(
  'export const runAuthorizationBundleSimulationAction',
  'export const publishAuthorizationBundleDraftAction'
);
const auditTrailSection = sectionFrom('export const getAuthorizationBundleAuditTrailAction');

describe('authorization bundle action tenant-scoped query contract', () => {
  it('uses structural tenant scoping for starter seeding and draft-editor roots', () => {
    expect(source).toContain("import { tenantDb } from '@alga-psa/db';");
    expect(source).toContain(
      'function tenantScopedTable<T extends string>(knexOrTrx: Knex | Knex.Transaction, tenant: string, table: T): TenantTable<T>'
    );
    expect(source).toContain('tenantDb(knexOrTrx, tenant).table(table)');
    expect(source).not.toContain('createTenantScopedQuery');

    expect(seedSection).toContain("tenantScopedTable(trx, tenant, 'authorization_bundles')");
    expect(draftEditorSection).toContain("tenantScopedTable(knex, tenant, 'authorization_bundles')");
    expect(draftEditorSection).toContain("tenantScopedTable(knex, tenant, 'authorization_bundle_revisions')");
    // The editor names client scopes by id through the client picker; it no longer reads every client.
    expect(draftEditorSection).not.toContain("tenantScopedTable(knex, tenant, 'clients')");
    expect(draftEditorSection).toContain("tenantScopedTable(knex, tenant, 'boards')");

    expect(seedSection).not.toMatch(/\.where\(\{[^}]*['"]?tenant['"]?\s*:/s);
    expect(draftEditorSection).not.toMatch(/\.where\(\{[^}]*['"]?tenant['"]?\s*:/s);
    expect(seedSection).not.toContain("trx('authorization_bundles')");
    expect(draftEditorSection).not.toContain("knex('authorization_bundles')");
    expect(draftEditorSection).not.toContain("knex('authorization_bundle_revisions')");
    expect(draftEditorSection).not.toContain("knex('clients')");
    expect(draftEditorSection).not.toContain("knex('boards')");
  });

  it('uses structural tenant scoping for assignment and simulator lookup roots', () => {
    expect(assignmentsSection).toContain("tenantScopedTable(knex, tenant, 'authorization_bundle_assignments')");
    expect(assignmentsSection).toContain("tenantScopedTable(knex, tenant, 'roles')");
    expect(assignmentsSection).toContain("tenantScopedTable(knex, tenant, 'teams')");
    expect(assignmentsSection).toContain("tenantScopedTable(knex, tenant, 'users')");
    expect(assignmentsSection).toContain("tenantScopedTable(knex, tenant, 'api_keys')");
    expect(assignmentsSection).toContain("tenantScopedTable(knex, tenant, 'api_keys as ak')");
    expect(simulationOptionsSection).toContain("tenantScopedTable(knex, tenant, 'users')");
    // The ticket list is the shared reader (tenantDb inside), which seat effective access also uses.
    expect(simulationOptionsSection).toContain('listSimulationTicketOptions(knex, tenant, input.search, user)');
    expect(readFileSync(path.resolve(import.meta.dirname, '../../../../../packages/authorization/src/bundles/simulationTickets.ts'), 'utf8'))
      .toContain("tenantDb(knex, tenant).table('tickets')");
    expect(simulationOptionsSection).toContain("tenantScopedTable(knex, tenant, 'documents')");
    expect(simulationOptionsSection).toContain("tenantScopedTable(knex, tenant, 'time_entries')");
    expect(simulationOptionsSection).toContain("tenantScopedTable(knex, tenant, 'projects')");
    expect(simulationOptionsSection).toContain("tenantScopedTable(knex, tenant, 'assets')");
    expect(simulationOptionsSection).toContain("tenantScopedTable(knex, tenant, 'quotes')");
    expect(simulationRecordLoaderSection).toContain("tenantScopedTable(knex, tenant, 'tickets')");
    expect(simulationRecordLoaderSection).toContain("tenantScopedTable(knex, tenant, 'documents')");
    expect(simulationRecordLoaderSection).toContain("tenantScopedTable(knex, tenant, 'time_entries')");
    expect(simulationRecordLoaderSection).toContain("tenantScopedTable(knex, tenant, 'projects')");
    expect(simulationRecordLoaderSection).toContain("tenantScopedTable(knex, tenant, 'assets')");
    expect(simulationRecordLoaderSection).toContain("tenantScopedTable(knex, tenant, 'quotes')");

    for (const section of [assignmentsSection, simulationOptionsSection, simulationRecordLoaderSection]) {
      expect(section).not.toMatch(/\.where\(\{[^}]*['"]?tenant['"]?\s*:/s);
      expect(section).not.toMatch(/\.where\(['"][^'"]*tenant['"]\s*,\s*tenant\)/);
    }

    expect(assignmentsSection).not.toContain("knex('authorization_bundle_assignments')");
    expect(assignmentsSection).not.toContain("knex('roles')");
    expect(assignmentsSection).not.toContain("knex('teams')");
    expect(assignmentsSection).not.toContain("knex('users')");
    expect(assignmentsSection).not.toContain("knex('api_keys')");
    expect(assignmentsSection).not.toContain(".where('ak.tenant', tenant)");
    expect(simulationOptionsSection).not.toContain("knex('users')");
    expect(simulationOptionsSection).not.toContain("knex('tickets')");
    expect(simulationOptionsSection).not.toContain("knex('documents')");
    expect(simulationOptionsSection).not.toContain("knex('time_entries')");
    expect(simulationOptionsSection).not.toContain("knex('projects')");
    expect(simulationOptionsSection).not.toContain("knex('assets')");
    expect(simulationOptionsSection).not.toContain("knex('quotes')");
    expect(simulationRecordLoaderSection).not.toContain("knex('tickets')");
    expect(simulationRecordLoaderSection).not.toContain("knex('documents')");
    expect(simulationRecordLoaderSection).not.toContain("knex('time_entries')");
    expect(simulationRecordLoaderSection).not.toContain("knex('projects')");
    expect(simulationRecordLoaderSection).not.toContain("knex('assets')");
    expect(simulationRecordLoaderSection).not.toContain("knex('quotes')");
  });

  it('uses structural tenant scoping for simulation execution and audit roots', () => {
    expect(runSimulationSection).toContain("tenantScopedTable(knex, tenant, 'users as u')");
    expect(runSimulationSection).toContain("tenantScopedTable(knex, tenant, 'user_roles')");
    expect(runSimulationSection).toContain("tenantScopedTable(knex, tenant, 'team_members')");
    expect(runSimulationSection).toContain("tenantScopedTable(knex, tenant, 'users')");
    expect(runSimulationSection).toContain("tenantScopedTable(knex, tenant, 'authorization_bundles')");
    expect(runSimulationSection).toContain("tenantScopedTable(knex, tenant, 'authorization_bundle_revisions')");
    expect(auditTrailSection).toContain("tenantScopedTable(knex, tenant, 'authorization_bundles')");
    expect(auditTrailSection).toContain("tenantScopedTable(knex, tenant, 'authorization_bundle_revisions')");
    expect(auditTrailSection).toContain("tenantScopedTable(knex, tenant, 'authorization_bundle_assignments')");

    for (const section of [runSimulationSection, auditTrailSection]) {
      expect(section).not.toMatch(/\.where\(\{[^}]*['"]?tenant['"]?\s*:/s);
      expect(section).not.toMatch(/\.where\(['"][^'"]*tenant['"]\s*,\s*tenant\)/);
    }

    expect(runSimulationSection).not.toContain("knex('users as u')");
    expect(runSimulationSection).not.toContain("knex('user_roles')");
    expect(runSimulationSection).not.toContain("knex('team_members')");
    expect(runSimulationSection).not.toContain("knex('users')");
    expect(runSimulationSection).not.toContain("knex('authorization_bundles')");
    expect(runSimulationSection).not.toContain("knex('authorization_bundle_revisions')");
    expect(auditTrailSection).not.toContain("knex('authorization_bundles')");
    expect(auditTrailSection).not.toContain("knex('authorization_bundle_revisions')");
    expect(auditTrailSection).not.toContain("knex('authorization_bundle_assignments')");
  });

  it('has no remaining direct tenant-root predicates in the action file', () => {
    expect(source).not.toMatch(/\.where\(\{[^}]*['"]?tenant['"]?\s*:/s);
    expect(source).not.toMatch(/\.andWhere\(\{[^}]*['"]?tenant['"]?\s*:/s);
    expect(source).not.toMatch(/\.where\(['"][^'"]*tenant['"]\s*,\s*tenant\)/);
  });
});
