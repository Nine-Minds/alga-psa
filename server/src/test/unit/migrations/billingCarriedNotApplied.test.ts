import { describe, expect, it } from 'vitest';
import { AMP_BILLING_TABLES, AMP_WORKSPACE_TABLES, workspaceFields } from '@alga-psa/migration-spec';
import { deferredReferencesToApply } from '@/lib/migrations/appliers/MigrationDomainApplier';
import { carriedNotAppliedIssues, planEntity } from '@/lib/migrations/MigrationPlanner';
import { MIGRATION_DIAGNOSTIC_COPY_CODES } from '@/components/settings/migrations/migrationUi';

/**
 * A billing entity is carried, not applied: no applier runs for it and no
 * identity mapping is ever written. Everything downstream of apply has to agree
 * with that, or a package this product exports cannot be imported back.
 */
describe('billing records are carried, not applied', () => {
  it('leaves a deferred reference to a carried entity unresolved instead of failing the import', () => {
    const deferred = deferredReferencesToApply('time_records').map(([column]) => column);
    expect(workspaceFields('time_records').contract_line_package_record_id.deferred).toBe(true);
    expect(deferred).toEqual([]);
  });

  it('still finalizes the deferred references whose targets are applied', () => {
    expect(deferredReferencesToApply('conversation_threads').map(([column]) => column)).toEqual([
      'root_ticket_message_package_record_id',
      'root_work_message_package_record_id',
    ]);
  });

  // The invariant, not just today's one field: nothing may wait on a mapping
  // that carried-not-applied never writes.
  it('never waits on a billing target anywhere in the catalog', () => {
    for (const entity of AMP_WORKSPACE_TABLES) {
      for (const [column, field] of deferredReferencesToApply(entity)) {
        expect(AMP_BILLING_TABLES as readonly string[], `${entity}.${column}`).not.toContain(String(field.target));
      }
    }
  });

  it('plans a staged billing record as carried, never as a create', () => {
    const invoices = planEntity('invoices', { staged: 1200, skipped: 0, blocked: 0 });
    expect(invoices).toMatchObject({ stagedCount: 1200, toCreate: 0, carriedNotApplied: 1200 });
    const tickets = planEntity('tickets', { staged: 10, skipped: 2, blocked: 1 });
    expect(tickets).toMatchObject({ stagedCount: 10, toCreate: 7, carriedNotApplied: 0 });
  });

  it('warns once, with the total, and says nothing when no billing record is staged', () => {
    const plan = [
      planEntity('invoices', { staged: 2, skipped: 0, blocked: 0 }),
      planEntity('quotes', { staged: 3, skipped: 0, blocked: 0 }),
      planEntity('tickets', { staged: 4, skipped: 0, blocked: 0 }),
    ];
    expect(carriedNotAppliedIssues(plan)).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'BILLING_CARRIED_NOT_APPLIED', recordCount: 5 }),
    ]);
    expect(carriedNotAppliedIssues([planEntity('tickets', { staged: 4, skipped: 0, blocked: 0 })])).toEqual([]);
  });

  // The warning is a counted diagnostic, so the screens translate it instead of
  // showing the server's English prose.
  it('has translated copy for its diagnostic code', () => {
    expect(MIGRATION_DIAGNOSTIC_COPY_CODES).toContain('BILLING_CARRIED_NOT_APPLIED');
  });
});
