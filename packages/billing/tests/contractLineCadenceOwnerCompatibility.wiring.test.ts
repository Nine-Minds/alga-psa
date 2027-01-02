import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

describe('contract line cadence_owner compatibility wiring', () => {
  it('T108: mapping actions, legacy mapping writes, and client-line edits keep client cadence defaults explicit', () => {
    const actionsSource = readFileSync(
      resolve(__dirname, '../src/actions/contractLineMappingActions.ts'),
      'utf8',
    );
    const snapshotSource = readFileSync(
      resolve(__dirname, '../src/lib/billing/contractLineMappingSnapshot.ts'),
      'utf8',
    );
    const modelSource = readFileSync(
      resolve(__dirname, '../src/models/contractLineMapping.ts'),
      'utf8',
    );
    const clientActionsSource = readFileSync(
      resolve(__dirname, '../../clients/src/actions/clientContractLineActions.ts'),
      'utf8',
    );

    expect(actionsSource).toContain('return normalizeLiveRecurringStorage(line);');
    expect(snapshotSource).toContain('cadence_owner: contractRecurringStorage.cadence_owner,');
    expect(modelSource).toContain('return normalizeLiveRecurringStorage(line);');
    expect(modelSource).toContain("cadence_owner: recurringAuthoringPolicy.cadenceOwner,");
    // Both client-line update paths resolve the cadence columns from the request
    // with the stored row as the fallback, then write `cadence_owner` explicitly.
    // The helper also resolves `billing_frequency` under client cadence, so the
    // single call replaces the old per-path cadence-owner lookup.
    const cadenceResolutionCallSites =
      clientActionsSource.match(/await resolveStoredLineCadenceColumns\(/g) ?? [];
    expect(cadenceResolutionCallSites).toHaveLength(2);
    expect(clientActionsSource).toContain('fallbackCadenceOwner: existingLine?.cadence_owner ?? null,');
    expect(clientActionsSource).toContain('cadence_owner: policy.cadenceOwner,');
    expect(clientActionsSource).toContain('Object.assign(validUpdates, cadenceColumns);');
    expect(clientActionsSource).toContain('Object.assign(updateData, cadenceColumns);');
  });
});
