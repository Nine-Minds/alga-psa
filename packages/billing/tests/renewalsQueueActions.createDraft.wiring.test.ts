import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  new URL('../src/actions/renewalsQueueActions.ts', import.meta.url),
  'utf8'
);

describe('renewalsQueueActions create-renewal-draft wiring', () => {
  it('creates a renewal draft contract for eligible queue statuses and links it back to the work item when supported', () => {
    expect(source).toContain("import { randomUUID } from 'node:crypto';");
    expect(source).toContain('export type RenewalDraftCreationResult = {');
    expect(source).toContain('export const createRenewalDraftForQueueItem = withAuth(async (');
    expect(source).toContain("throw new Error('Client contract id is required');");
    // A successor is a clone of the LIVE contract, never template-derived: carrying
    // template_contract_id would let the wizard's resume re-clone the template over it.
    expect(source).not.toContain('clientContractInsert.template_contract_id');
    expect(source).toContain("`template_contract_id` is NOT carried");
    expect(source).toContain("if (currentStatus !== 'pending' && currentStatus !== 'renewing' && currentStatus !== 'snoozed') {");
    expect(source).toContain('Renewal draft can only be created for pending, renewing or snoozed work items');
    // The draft is a successor term, not an empty one-day header.
    expect(source).toContain('const term = computeRenewalTermEndDate({');
    for (const column of ['renewal_cycle_start', 'renewal_cycle_end', 'renewal_cycle_key']) {
      expect(source).toContain(`'cc.${column}'`);
    }
    expect(source).toContain('start_date: draftStartDate,');
    expect(source).toContain('end_date: draftEndDate,');
    expect(source).toContain('await cloneContractLinesForRenewalDraft(trx, tenant, {');
    expect(source).toContain("import { cloneContractLineToContract } from '../repositories/contractLineRepository';");
    expect(source).toContain('const draftContractId = randomUUID();');
    expect(source).toContain('status: \'draft\',');
    expect(source).toContain('owner_client_id: (source as any).client_id,');
    expect(source).toContain('sourceWorkItemUpdate.created_draft_contract_id = draftContractId;');
    expect(source).toContain('created_draft_contract_id: draftContractId,');
    expect(source).toContain('created_draft_contract_id: draftContractId');
    expect(source).toContain('draft_client_contract_id: draftClientContractId');
    // One entry point for both draft actions, mapping refusals to translated action errors.
    expect(source).toContain('async function runRenewalDraftAction(');
    expect(source).toContain("return runRenewalDraftAction(user, tenant, clientContractId, note, { replaceExisting: false });");
    expect(source).toContain("return runRenewalDraftAction(user, tenant, clientContractId, note, { replaceExisting: true });");
    expect(source).toContain("'msp/contracts:errors.renewals.draftStatusNotEligible'");
    expect(source).toContain("'msp/contracts:errors.renewals.draftSystemManaged'");
    expect(source).toContain("'msp/contracts:errors.renewals.draftDatesNotComputable'");
  });
});
