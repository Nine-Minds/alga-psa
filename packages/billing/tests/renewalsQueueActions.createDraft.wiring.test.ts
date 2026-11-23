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
    expect(source).toContain("schema?.hasColumn?.('client_contracts', 'template_contract_id') ?? false");
    expect(source).toContain("if (currentStatus !== 'pending' && currentStatus !== 'renewing' && currentStatus !== 'snoozed') {");
    expect(source).toContain('Renewal draft can only be created for pending, renewing or snoozed work items');
    // The draft is a successor term, not an empty one-day header.
    expect(source).toContain('const term = computeRenewalTermEndDate({');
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
  });
});
