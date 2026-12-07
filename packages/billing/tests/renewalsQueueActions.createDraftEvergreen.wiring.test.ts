import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  new URL('../src/actions/renewalsQueueActions.ts', import.meta.url),
  'utf8'
);

describe('renewalsQueueActions evergreen draft wiring', () => {
  it('supports create-renewal-draft for evergreen queue entries', () => {
    const createDraftSection = source
      .split('async function createRenewalDraftInTransaction(')[1]
      ?.split('async function cloneContractLinesForRenewalDraft(')[0] ?? '';

    expect(createDraftSection).toContain("if (currentStatus !== 'pending' && currentStatus !== 'renewing' && currentStatus !== 'snoozed') {");
    // Evergreen source: the successor opens at the next review anchor and stays open-ended.
    expect(createDraftSection).toContain("draftStartDate = computeNextEvergreenReviewAnchorDate({ startDate: sourceStartDate, now: params.today }) ?? sourceStartDate;");
    expect(createDraftSection).toContain('draftEndDate = null;');
    expect(createDraftSection).toContain("created_draft_contract_id: draftContractId,");
    expect(createDraftSection).not.toContain('contract_type');
  });
});
