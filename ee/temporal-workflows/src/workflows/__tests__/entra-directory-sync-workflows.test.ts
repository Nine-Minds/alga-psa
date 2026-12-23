import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntraManagedTenantRef, EntraTenantSyncResult } from '../../types/entra-sync';

const harness = vi.hoisted(() => ({
  calls: [] as Array<{ name: string; input: unknown }>,
  activities: new Map<string, ReturnType<typeof vi.fn>>(),
  patched: true,
  patchIdsSeen: [] as string[],
}));

vi.mock('@temporalio/workflow', () => ({
  proxyActivities: () =>
    new Proxy(
      {},
      {
        get: (_target, name: string) => {
          if (!harness.activities.has(name)) {
            harness.activities.set(name, vi.fn());
          }
          return harness.activities.get(name);
        },
      }
    ),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  patched: (id: string) => {
    harness.patchIdsSeen.push(id);
    return harness.patched;
  },
  workflowInfo: () => ({ workflowId: 'entra-sync-wf-test' }),
}));

import { entraAllTenantsSyncWorkflow } from '../entra-all-tenants-sync-workflow';
import { entraInitialSyncWorkflow } from '../entra-initial-sync-workflow';
import { entraTenantSyncWorkflow } from '../entra-tenant-sync-workflow';

function makeResult(
  managedTenantId: string,
  clientId: string,
  overrides: Partial<EntraTenantSyncResult> = {}
): EntraTenantSyncResult {
  return {
    managedTenantId,
    clientId,
    status: 'completed',
    created: 1,
    linked: 0,
    updated: 0,
    ambiguous: 0,
    inactivated: 0,
    skipped: 0,
    failed: 0,
    ...overrides,
  };
}

describe('Entra directory-planned Temporal workflows & replay versioning (S6 — F021)', () => {
  const getActivity = (name: string) => {
    if (!harness.activities.has(name)) {
      harness.activities.set(name, vi.fn());
    }
    return harness.activities.get(name)!;
  };

  beforeEach(() => {
    harness.calls.length = 0;
    harness.patchIdsSeen.length = 0;
    harness.patched = true;
    for (const [name, fn] of harness.activities) {
      fn.mockReset().mockImplementation(async (input: unknown) => {
        harness.calls.push({ name, input });
        return {};
      });
    }
    const setImpl = (name: string, impl: (input: any) => Promise<any>) => {
      getActivity(name).mockImplementation(async (input: any) => {
        harness.calls.push({ name, input });
        return impl(input);
      });
    };
    setImpl('upsertSyncRunActivity', async () => ({ runId: 'run-1' }));
    setImpl('recordSyncTenantResultActivity', async () => undefined);
    setImpl('finalizeSyncRunActivity', async () => undefined);
    getActivity('loadMappedTenantsActivity');
    getActivity('provisionEntraClientActivity');
    getActivity('syncManagedDirectoryActivity');
    getActivity('syncTenantUsersActivity');
  });

  const sharedSiblings: EntraManagedTenantRef[] = [
    {
      managedTenantId: 'managed-shared',
      entraTenantId: 'entra-shared',
      mappingId: 'map-a',
      expectedMappingRevision: 1,
      clientId: 'client-a',
      mappingState: 'mapped',
    },
    {
      managedTenantId: 'managed-shared',
      entraTenantId: 'entra-shared',
      mappingId: 'map-b',
      expectedMappingRevision: 2,
      clientId: 'client-b',
      mappingState: 'mapped',
    },
    {
      managedTenantId: 'managed-solo',
      entraTenantId: 'entra-solo',
      mappingId: 'map-c',
      expectedMappingRevision: 1,
      clientId: 'client-c',
      mappingState: 'mapped',
    },
  ];

  it('entraAllTenantsSyncWorkflow (patched=true): groups siblings by managedTenantId, syncs each directory once, and records per-client results', async () => {
    harness.activities.get('loadMappedTenantsActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'loadMappedTenantsActivity', input });
      return { mappings: sharedSiblings };
    });
    harness.activities.get('syncManagedDirectoryActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'syncManagedDirectoryActivity', input });
      return {
        managedTenantId: input.managedTenantId,
        tenantResults: input.mappings.map((m: EntraManagedTenantRef) =>
          makeResult(m.managedTenantId, m.clientId!)
        ),
      };
    });

    const result = await entraAllTenantsSyncWorkflow({
      tenantId: 'tenant-1',
      trigger: 'scheduled',
    });

    expect(harness.patchIdsSeen).toContain('entra-directory-planned-sync-v1');
    expect(result.status).toBe('completed');
    expect(result.summary.totalTenants).toBe(3);
    expect(result.summary.succeededTenants).toBe(3);
    expect(result.summary.created).toBe(3);

    const dirCalls = harness.calls.filter((c) => c.name === 'syncManagedDirectoryActivity');
    expect(dirCalls).toHaveLength(2); // 1 for managed-shared (2 siblings), 1 for managed-solo
    expect((dirCalls[0].input as any).mappings.map((m: any) => m.clientId)).toEqual(['client-a', 'client-b']);
    expect((dirCalls[1].input as any).mappings.map((m: any) => m.clientId)).toEqual(['client-c']);

    expect(harness.activities.get('syncTenantUsersActivity')).not.toHaveBeenCalled();
    expect(harness.calls.filter((c) => c.name === 'recordSyncTenantResultActivity')).toHaveLength(3);
  });

  it('entraAllTenantsSyncWorkflow (patched=false): replays legacy per-mapping syncTenantUsersActivity sequence deterministically', async () => {
    harness.patched = false;
    harness.activities.get('loadMappedTenantsActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'loadMappedTenantsActivity', input });
      return { mappings: sharedSiblings };
    });
    harness.activities.get('syncTenantUsersActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'syncTenantUsersActivity', input });
      return makeResult(input.mapping.managedTenantId, input.mapping.clientId);
    });

    const result = await entraAllTenantsSyncWorkflow({
      tenantId: 'tenant-1',
      trigger: 'manual',
    });

    expect(result.status).toBe('completed');
    expect(harness.calls.filter((c) => c.name === 'syncTenantUsersActivity')).toHaveLength(3);
    expect(harness.activities.get('syncManagedDirectoryActivity')).not.toHaveBeenCalled();
  });

  it('entraInitialSyncWorkflow (patched=true): resolves create_new via provisionEntraClientActivity before planning the directory once', async () => {
    const initialMappings: EntraManagedTenantRef[] = [
      {
        managedTenantId: 'managed-1',
        entraTenantId: 'entra-1',
        mappingId: 'map-new',
        expectedMappingRevision: 1,
        clientId: null,
        mappingState: 'create_new',
      },
      {
        managedTenantId: 'managed-1',
        entraTenantId: 'entra-1',
        mappingId: 'map-existing',
        expectedMappingRevision: 2,
        clientId: 'client-existing',
        mappingState: 'mapped',
      },
    ];

    harness.activities.get('loadMappedTenantsActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'loadMappedTenantsActivity', input });
      return { mappings: initialMappings };
    });
    harness.activities.get('provisionEntraClientActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'provisionEntraClientActivity', input });
      return { ...input.mapping, clientId: 'client-provisioned', mappingState: 'mapped' };
    });
    harness.activities.get('syncManagedDirectoryActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'syncManagedDirectoryActivity', input });
      return {
        managedTenantId: input.managedTenantId,
        tenantResults: input.mappings.map((m: EntraManagedTenantRef) =>
          makeResult(m.managedTenantId, m.clientId!)
        ),
      };
    });

    const result = await entraInitialSyncWorkflow({
      tenantId: 'tenant-1',
      inputVersion: 2,
      startImmediately: true,
    });

    expect(harness.patchIdsSeen).toContain('entra-initial-directory-planned-sync-v1');
    expect(result.status).toBe('completed');
    const orderedNames = harness.calls.map((c) => c.name);
    expect(orderedNames.indexOf('provisionEntraClientActivity')).toBeLessThan(
      orderedNames.indexOf('syncManagedDirectoryActivity')
    );

    const dirCall = harness.calls.find((c) => c.name === 'syncManagedDirectoryActivity')!;
    expect((dirCall.input as any).mappings.map((m: any) => m.clientId)).toEqual([
      'client-provisioned',
      'client-existing',
    ]);
  });

  it('entraTenantSyncWorkflow (patched=true): passes ALL active siblings of managedTenantId while targeting only input.clientId', async () => {
    const dirSiblings = sharedSiblings.filter((m) => m.managedTenantId === 'managed-shared');
    harness.activities.get('loadMappedTenantsActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'loadMappedTenantsActivity', input });
      return { mappings: dirSiblings };
    });
    harness.activities.get('syncManagedDirectoryActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'syncManagedDirectoryActivity', input });
      return {
        managedTenantId: input.managedTenantId,
        tenantResults: [makeResult(input.managedTenantId, input.targetClientId)],
      };
    });

    const result = await entraTenantSyncWorkflow({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-shared',
      clientId: 'client-b',
      inputVersion: 2,
    });

    expect(harness.patchIdsSeen).toContain('entra-tenant-directory-planned-sync-v1');
    expect(result.status).toBe('completed');
    expect(result.tenantResults).toHaveLength(1);
    expect(result.tenantResults[0].clientId).toBe('client-b');

    const dirCall = harness.calls.find((c) => c.name === 'syncManagedDirectoryActivity')!;
    expect(dirCall.input).toMatchObject({
      managedTenantId: 'managed-shared',
      targetClientId: 'client-b',
    });
    // Ownership planning sees BOTH siblings, never just client-b alone
    expect((dirCall.input as any).mappings.map((m: any) => m.clientId)).toEqual([
      'client-a',
      'client-b',
    ]);
  });

  it('entraTenantSyncWorkflow (patched=false): replays legacy single-mapping syncTenantUsersActivity cleanly', async () => {
    harness.patched = false;
    const dirSiblings = sharedSiblings.filter((m) => m.managedTenantId === 'managed-shared');
    harness.activities.get('loadMappedTenantsActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'loadMappedTenantsActivity', input });
      return { mappings: dirSiblings };
    });
    harness.activities.get('syncTenantUsersActivity')!.mockImplementation(async (input: any) => {
      harness.calls.push({ name: 'syncTenantUsersActivity', input });
      return makeResult(input.mapping.managedTenantId, input.mapping.clientId);
    });

    const result = await entraTenantSyncWorkflow({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-shared',
      clientId: 'client-b',
    });

    expect(result.status).toBe('completed');
    expect(harness.calls.filter((c) => c.name === 'syncTenantUsersActivity')).toHaveLength(1);
    expect(harness.activities.get('syncManagedDirectoryActivity')).not.toHaveBeenCalled();
  });
});
