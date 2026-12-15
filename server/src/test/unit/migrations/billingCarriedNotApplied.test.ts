import { describe, expect, it } from 'vitest';
import i18next from 'i18next';
import { AMP_BILLING_TABLES, AMP_WORKSPACE_TABLES, workspaceFields, type AmpEntityType } from '@alga-psa/migration-spec';
import { deferredReferencesToApply } from '@/lib/migrations/appliers/MigrationDomainApplier';
import { carriedNotAppliedIssues, carryBillingEntity } from '@/lib/migrations/MigrationPlanner';
import { CARRIED_NOT_APPLIED } from '@/lib/migrations/types';
import { MIGRATION_DIAGNOSTIC_COPY_CODES, migrationDiagnosticMessage } from '@/components/settings/migrations/migrationUi';
import {
  MIGRATION_MESSAGE_CODES,
  translateMigrationMessage,
} from '@/components/settings/migrations/migrationMessages';
import english from '../../../../public/locales/en/msp/settings.json';
import german from '../../../../public/locales/de/msp/settings.json';

/**
 * In an ordinary partial import, billing is carried, not applied: no applier runs and no
 * identity mapping is ever written. Everything downstream of apply has to agree
 * with that. These outcomes never prove a complete tenant transfer.
 */
/**
 * The entry `MigrationPlanner` builds from its outcome rows before handing it
 * to `carryBillingEntity`, which is the step that turns a billing entity's
 * staged rows into a carried count.
 */
const planned = (
  entityType: AmpEntityType,
  counts: { staged: number; skipped?: number; blocked?: number }
) =>
  carryBillingEntity({
    entityType,
    stagedCount: counts.staged,
    toCreate: Math.max(0, counts.staged - (counts.skipped ?? 0) - (counts.blocked ?? 0)),
    matched: 0,
    toSkipIdentityMapped: counts.skipped ?? 0,
    conflicts: 0,
    blocked: counts.blocked ?? 0,
  });

describe('partial imports carry billing without claiming a complete transfer', () => {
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
    const invoices = planned('invoices', { staged: 1200 });
    expect(invoices).toMatchObject({ stagedCount: 1200, toCreate: 0, carriedNotApplied: 1200 });
    const tickets = planned('tickets', { staged: 10, skipped: 2, blocked: 1 });
    // An applied entity carries no such count at all, so a plan written before
    // this existed and one for a normal entity read the same way.
    expect(tickets).toMatchObject({ stagedCount: 10, toCreate: 7 });
    expect(tickets.carriedNotApplied).toBeUndefined();
  });

  it('warns once, with the total, and says nothing when no billing record is staged', () => {
    const plan = [
      planned('invoices', { staged: 2 }),
      planned('quotes', { staged: 3 }),
      planned('tickets', { staged: 4 }),
    ];
    expect(carriedNotAppliedIssues(plan)).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'BILLING_CARRIED_NOT_APPLIED', recordCount: 5 }),
    ]);
    expect(carriedNotAppliedIssues([planned('tickets', { staged: 4 })])).toEqual([]);
  });

  // The warning is a counted diagnostic, so the screens translate it instead of
  // showing the server's English prose.
  it('has translated copy for its diagnostic code', () => {
    expect(MIGRATION_DIAGNOSTIC_COPY_CODES).toContain('BILLING_CARRIED_NOT_APPLIED');
  });

  it('preserves recovery instructions when replacing the planner message with translated copy', async () => {
    const i18n = i18next.createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: english } }, interpolation: { escapeValue: false } });
    const [diagnostic] = carriedNotAppliedIssues([planned('invoices', { staged: 2 })]);
    const message = migrationDiagnosticMessage(diagnostic, i18n.t.bind(i18n));
    expect(message).toContain('not a complete tenant transfer');
    expect(message).toContain('Keep the source installation available');
    expect(message).toContain('billing restoration support');
    expect(message).not.toContain('so an export is complete');
    expect(translateMigrationMessage(CARRIED_NOT_APPLIED, i18n.t.bind(i18n))).toContain('not a complete tenant transfer');
  });

  /**
   * The per-record outcome warning is stored on every carried contract,
   * invoice, charge, quote and quote item and listed in the results panel. As
   * an English sentence it rendered raw, once per record, on a German screen.
   */
  it('stores the record warning as a code and renders it in the reader’s language', async () => {
    expect(CARRIED_NOT_APPLIED).toBe('RECORD_CARRIED_NOT_APPLIED');
    expect(MIGRATION_MESSAGE_CODES).toContain(CARRIED_NOT_APPLIED);

    const i18n = i18next.createInstance();
    await i18n.init({
      lng: 'de',
      resources: { en: { translation: english }, de: { translation: german } },
      interpolation: { escapeValue: false },
    });
    expect(translateMigrationMessage(CARRIED_NOT_APPLIED, i18n.t.bind(i18n))).toBe(
      german.importExport.migration.messages.RECORD_CARRIED_NOT_APPLIED
    );
  });
});
