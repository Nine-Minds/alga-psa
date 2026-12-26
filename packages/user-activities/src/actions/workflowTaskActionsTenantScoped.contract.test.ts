import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const sourcePath = resolve(__dirname, 'workflowTaskActions.ts');
const source = readFileSync(sourcePath, 'utf8');

describe('workflow task actions tenant-scoped query contract', () => {
  it('uses structural tenant scoping for workflow task read and update roots', () => {
    // Reads and writes go through the shared access module, which scopes by tenant.
    expect(source).toContain('loadAuthorizedWorkflowTask(trx, tenant, ');
    expect(source).toContain('updateAuthorizedWorkflowTask(trx, tenant, ');
    expect(source).toContain('reassignWorkflowTaskInTransaction(trx, tenant, ');
    expect(source).not.toContain('table("workflow_tasks');

    expect(source).not.toMatch(/trx\("workflow_tasks"\)\s*[\r\n]+\s*\.where/);
    expect(source).not.toContain('.where("tenant", tenant)');
  });
});
