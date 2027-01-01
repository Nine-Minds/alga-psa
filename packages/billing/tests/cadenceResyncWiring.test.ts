import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relPath: string) =>
  readFileSync(new URL(relPath, import.meta.url), 'utf8');

const applyHelper = read('../../../shared/billingClients/applyClientCadenceChange.ts');
const authorizedCadence = read('../../../shared/billingClients/clientBillingMutations.ts');
const cycleActions = read('../src/actions/billingCycleActions.ts');
const scheduleActions = read('../src/actions/billingScheduleActions.ts');
const anchorActions = read('../src/actions/billingCycleAnchorActions.ts');
const regeneration = read('../../../shared/billingClients/clientCadenceScheduleRegeneration.ts');
const contractCadenceMaterialization = read('../src/actions/contractCadenceServicePeriodMaterialization.ts');
const rspActions = read('../src/actions/recurringServicePeriodActions.ts');
const automaticInvoices = read('../src/components/billing-dashboard/AutomaticInvoices.tsx');
// The real cadence editor saves through the clients package helper.
const billingHelpers = read('../../clients/src/lib/billingHelpers.ts');
const composition = read('../../msp-composition/src/clients/MspClientCrossFeatureProvider.tsx');
const cadenceEditor = read('../../clients/src/components/clients/ClientBillingSchedule.tsx');

describe('Cadence-change resync wiring', () => {
  it('T011: applyClientCadenceChange updates the schedule then re-materializes the ledger', () => {
    // Shared mutation owns scalar + anchor + windows; this wrapper adds the
    // ledger re-materialization so cadence and ledger can never drift.
    expect(applyHelper).toContain('updateClientBillingScheduleShared(trx, tenant, input)');
    expect(applyHelper).toContain('regenerateClientCadenceServicePeriodsForScheduleChange(trx, {');
  });

  it('T011: every cadence-mutating action routes through applyClientCadenceChange', () => {
    // The scalar-only path that silently stranded clients now re-materializes.
    expect(cycleActions).toContain('updateAuthorizedClientBillingSchedule(trx, tenant, user, {');
    expect(scheduleActions).toContain('await updateAuthorizedClientBillingSchedule(trx, tenant, user, input)');
    expect(authorizedCadence).toContain('await applyClientCadenceChange(trx, tenant, input)');
    expect(anchorActions).toContain('updateAuthorizedClientBillingSchedule(trx, tenant, user, {');
  });

  it('T011: the client billing-schedule editor path re-materializes too', () => {
    // packages/clients ClientBillingSchedule.tsx saves via this helper, which
    // wires through the shared cadence entry point.
    expect(billingHelpers).toContain("from '@alga-psa/shared/billingClients'");
    expect(billingHelpers).toContain('await updateAuthorizedClientBillingSchedule(trx, tenant, user, input)');
  });

  it('T004/T005: regeneration preserves billed periods', () => {
    expect(regeneration).toContain('legacyBilledThroughEnd: billedBoundaryEnd');
    expect(regeneration).toContain("regenerationReasonCode: 'billing_schedule_changed'");
  });

  it('alga-2026-0002499: the billed boundary that gates a line is scoped to its contract, not the line or the client', () => {
    // Regeneration, gap discovery and operator repair must share the line rules
    // that hold the per-contract boundary: a line added to an already-billed contract starts after that
    // contract's ledger, while another contract's invoices must not hide a new
    // contract's first partial period.
    expect(regeneration).toContain('export async function loadClientCadenceLineRules');
    // The billed-row filter lives once, in the shared loader that the simulator's
    // cadence history also reads.
    const billedLoader = read('../../../shared/billingClients/billedClientCadenceRecurringPeriods.ts');
    expect(billedLoader).toContain("contract_id: 'cl.contract_id'");
    expect(regeneration).toContain('loadBilledClientCadenceRecurringPeriods(trx, params)');
    expect(read('../../../shared/billingClients/billingSchedule.ts')).toContain('loadBilledClientCadenceRecurringPeriods(');
    expect(regeneration).toContain('contractId: obligation.contract_id');
    const billingAndTax = read('../src/actions/billingAndTax.ts');
    expect(billingAndTax).toContain('contractId: row.contract_id');
    expect(rspActions).toContain('contractId: context.contract_id');
    for (const source of [billingAndTax, rspActions]) {
      expect(source).toContain('loadClientCadenceLineRules');
      expect(source).not.toContain('loadClientBilledLedgerBoundary');
      expect(source).not.toContain('LineBilledBoundaries');
    }
  });

  it('bounds candidate periods in both client- and contract-cadence persistence paths', () => {
    expect(regeneration).toContain('clipRecurringCandidatesToObligationBounds(');
    expect(contractCadenceMaterialization).toContain(
      'clipRecurringCandidatesToObligationBounds(',
    );
  });

  it('T003/T010: preview computes impact without persisting', () => {
    expect(regeneration).toContain('export async function previewClientCadenceScheduleChange');
    expect(regeneration).toContain('unbilledPeriodsToRegenerate');
    expect(regeneration).toContain('billedPeriodsInRange');
    // The preview reuses the same plan computation as the persisting regenerate.
    expect(regeneration).toContain('computeClientCadenceRegeneration');
    expect(scheduleActions).toContain('export const previewClientCadenceChange');
  });

  it('T007/T034: tenant repair-all exists and is permission-gated', () => {
    expect(regeneration).toContain('export async function repairAllClientCadenceServicePeriodsForTenant');
    expect(rspActions).toContain('export const repairAllRecurringServicePeriodsForTenant');
    expect(rspActions).toMatch(/repairAllRecurringServicePeriodsForTenant[\s\S]{0,400}requireRecurringServicePeriodPermission\(\s*user,\s*'regenerate'/);
  });

  it('T012: the cadence editor previews impact and applies only on a second confirm click', () => {
    expect(composition).toContain('previewClientCadenceChange,');
    expect(cadenceEditor).toContain('useOptionalClientCrossFeature()?.previewClientCadenceChange');
    // First click reviews, second click (once an impact exists) applies.
    expect(cadenceEditor).toContain('onClick={cadenceImpact ? saveSchedule : reviewChange}');
    expect(cadenceEditor).toContain('client-billing-cadence-impact');
    // Editing the proposed cadence invalidates a stale impact.
    expect(cadenceEditor).toContain('setCadenceImpact(null)');
  });

  it('T013: the invoicing gap panel offers a plain-language "Fix all" recovery', () => {
    expect(automaticInvoices).toContain('handleFixAllServicePeriods');
    expect(automaticInvoices).toContain('repairAllRecurringServicePeriodsForTenant');
    expect(automaticInvoices).toContain('fix-all-service-periods');
    expect(automaticInvoices).toContain('These billing schedules need to be rebuilt');
  });
});
