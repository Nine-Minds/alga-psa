import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ActivityType } from '@alga-psa/types';
import { fetchWorkflowTaskActivities } from './workflow-tasks';

describe('CE server workflow-tasks stub', () => {
  it('returns an empty list even when accounting_exceptions scope is requested', async () => {
    const rows = await fetchWorkflowTaskActivities('user-1', 'tenant-1', {
      types: [ActivityType.WORKFLOW_TASK],
      isClosed: false,
      taskScope: 'accounting_exceptions',
      accountingProvider: 'quickbooks_online',
      accountingRealm: 'realm-1',
    });
    expect(rows).toEqual([]);
  });

  it('never imports EE modules or @alga-psa/workflows', () => {
    const source = readFileSync(resolve(__dirname, 'workflow-tasks.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+['"]@alga-psa\/workflows/);
    expect(source).not.toMatch(/from\s+['"][^'"]*ee\//);
  });
});
