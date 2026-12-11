/* @vitest-environment jsdom */
import React from 'react';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);

const { tableCalls, permissionCalls } = vi.hoisted(() => ({
  tableCalls: [] as string[],
  permissionCalls: [] as unknown[][],
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action({ user_id: 'entry-boundary-user' }, { tenant: 'entry-boundary-tenant' }, ...args),
  hasPermission: (...args: unknown[]) => {
    permissionCalls.push(args);
    return Promise.resolve(true);
  },
}));

vi.mock('@alga-psa/db', () => {
  const createQuery = (table: string) => {
    const query: any = {
      where: () => query,
      select: () => query,
      orderBy: () => query,
      first: async () => null,
      then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => {
        const rows = table === 'service_catalog as sc'
          ? [{ id: 'hourly-service', name: 'Hourly service', type: 'hourly', tax_rate_id: null, tax_percentage: null }]
          : [];
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return query;
  };

  return {
    createTenantKnex: async () => ({ knex: {} }),
    tenantDb: () => ({
      table: (name: string) => {
        tableCalls.push(name);
        return createQuery(name);
      },
      tenantJoin: () => undefined,
    }),
  };
});

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: (value: unknown) => String(value),
  isActionMessageError: () => false,
  isActionPermissionError: () => false,
}));
vi.mock('../src/actions/clientInteractionLookupActions', () => ({
  getSchedulingClientById: vi.fn(async () => null),
}));
vi.mock('../src/lib/contractLineDisambiguation', () => ({
  getClientIdForWorkItem: vi.fn(async () => null),
}));

import { TimeEntryProvider, useTimeEntry } from '../src/components/time-management/time-entry/time-sheet/TimeEntryProvider';

let latest: ReturnType<typeof useTimeEntry> | null = null;

function Consumer(): null {
  latest = useTimeEntry();
  return null;
}

describe('TimeEntryProvider action export boundary', () => {
  beforeEach(() => {
    latest = null;
    tableCalls.length = 0;
    permissionCalls.length = 0;
  });

  it('initializes an ad-hoc entry through the real exported actions', async () => {
    render(<TimeEntryProvider><Consumer /></TimeEntryProvider>);

    await act(async () => {
      await latest!.initializeEntries({
        workItem: { work_item_id: 'ad-hoc-1', type: 'ad_hoc', name: 'Ad-hoc work' } as any,
        date: new Date('2026-12-02T00:00:00.000Z'),
      });
    });

    expect(tableCalls).toEqual(expect.arrayContaining([
      'service_catalog as sc',
      'tax_regions',
      'schedule_entries',
    ]));
    expect(permissionCalls).toHaveLength(3);
    expect(latest?.error).toBeNull();
    expect(latest?.entries).toHaveLength(1);
    expect(latest?.entries[0]).toMatchObject({
      work_item_id: 'ad-hoc-1',
      work_item_type: 'ad_hoc',
      notes: '',
      isNew: true,
    });
    expect(new Date(latest!.entries[0].end_time).getTime() - new Date(latest!.entries[0].start_time).getTime())
      .toBe(60 * 60 * 1000);
  });

  it('dispatches Next-compiled initialization references through the route action entry', async () => {
    const runCompiledInitialization = async (facadeHasServerDirective: boolean) => {
      const nextSwc = require('next/dist/build/swc');
      const { getRSCModuleInformation } = require('next/dist/build/analysis/get-page-static-info');
      const actionEntryLoader = require('next/dist/build/webpack/loaders/next-flight-action-entry-loader').default;
      await nextSwc.loadBindings();

      const fixtureFiles = {
        '/fixture/timeEntryServices.ts': [
          "'use server';",
          'export async function fetchServicesForTimeEntry() { return [{ id: "hourly-service" }]; }',
          'export async function fetchTaxRegions() { return [{ id: "region-1" }]; }',
        ].join('\n'),
        '/fixture/timeEntryActions.ts': [
          ...(facadeHasServerDirective ? ["'use server';"] : []),
          "import { fetchServicesForTimeEntry, fetchTaxRegions } from './timeEntryServices';",
          'export { fetchServicesForTimeEntry, fetchTaxRegions };',
        ].join('\n'),
        '/fixture/TimeEntryProvider.ts': [
          "import { fetchServicesForTimeEntry, fetchTaxRegions } from './timeEntryActions';",
          'export async function initializeEntries() {',
          '  const [services, regions] = await Promise.all([fetchServicesForTimeEntry(), fetchTaxRegions()]);',
          '  return { services, regions };',
          '}',
        ].join('\n'),
      };
      const compilerOptions = (filename: string, isReactServerLayer: boolean) => ({
        filename,
        jsc: { parser: { syntax: 'typescript' }, transform: {} },
        module: { type: 'commonjs' },
        serverActions: {
          isReactServerLayer,
          isDevelopment: false,
          hashSalt: 'time-entry-action-boundary',
          cacheKinds: ['default', 'remote', 'private'],
          useCacheEnabled: false,
        },
        isServerCompiler: true,
        isDevelopment: false,
      });
      const compiled = new Map<string, { server: string; client: string; serverActionIds?: Record<string, { name: string }> }>();
      for (const [filename, source] of Object.entries(fixtureFiles)) {
        const isActionModule = filename.endsWith('timeEntryServices.ts') || filename.endsWith('timeEntryActions.ts');
        const serverResult = await nextSwc.transform(source, compilerOptions(filename, isActionModule));
        const clientResult = await nextSwc.transform(source, compilerOptions(filename, false));
        const serverInfo = getRSCModuleInformation(serverResult.code, isActionModule);
        compiled.set(filename, {
          server: serverResult.code,
          client: clientResult.code,
          serverActionIds: serverInfo.actionIds,
        });
      }

      // The timesheet route's generated action entry exports the defining action
      // module's IDs. The pre-fix Turbopack artifacts also emitted facade IDs to
      // the browser, but those IDs were absent from that route's action manifest.
      // Use Next's own action-entry loader to model that route worker boundary.
      const serviceActionIds = compiled.get('/fixture/timeEntryServices.ts')!.serverActionIds!;
      const actionEntrySource = actionEntryLoader.call({
        getOptions: () => ({
          actions: JSON.stringify([[
            '/fixture/timeEntryServices.ts',
            Object.entries(serviceActionIds).map(([id, action]) => ({ id, exportedName: action.name })),
          ]]),
        }),
      });
      const actionEntryCode = (await nextSwc.transform(
        actionEntrySource,
        compilerOptions('/fixture/route-action-entry.ts', true),
      )).code;

      const serverModules = new Map<string, Record<string, unknown>>();
      const evaluate = (filename: string, layer: 'server' | 'client', cache: Map<string, Record<string, unknown>>) => {
        const existing = cache.get(filename);
        if (existing) return existing;

        const exports: Record<string, unknown> = {};
        cache.set(filename, exports);
        const module = { exports };
        const file = compiled.get(filename);
        if (!file) throw new Error(`Unexpected compiled action fixture import: ${filename}`);

        const fixtureRequire = (specifier: string) => {
          if (specifier === 'private-next-rsc-server-reference') {
            return { registerServerReference: (action: Function) => action };
          }
          if (specifier === 'private-next-rsc-action-validate') {
            return { ensureServerEntryExports: () => undefined };
          }
          if (specifier === 'private-next-rsc-action-client-wrapper') {
            return {
              createServerReference: (id: string) => (...args: unknown[]) => dispatch(id, args),
              callServer: (id: string, args: unknown[]) => dispatch(id, args),
              findSourceMapURL: () => undefined,
            };
          }

          const imported = path.resolve(path.dirname(filename), specifier);
          const resolved = imported.endsWith('.ts') ? imported : `${imported}.ts`;
          return evaluate(resolved, layer, cache);
        };

        runInNewContext(`(function(exports, require, module) { ${file[layer]}\n})`, {}, { filename })(
          module.exports,
          fixtureRequire,
          module,
        );
        return module.exports;
      };

      // Next's server action handler indexes the generated route module by the
      // reference ID and invokes the result with apply(). Preserve that failure
      // behavior so the old client/server ID mismatch cannot pass as a no-op.
      const dispatch = (id: string, args: unknown[]) => {
        const action = serverModules.get('/fixture/route-action-entry.ts')?.[id] as ((...values: unknown[]) => unknown) | undefined;
        return action!.apply(null, args);
      };

      const actionEntryExports: Record<string, unknown> = {};
      const actionEntryRequire = (specifier: string) => {
        const imported = path.resolve('/fixture', specifier);
        const resolved = imported.endsWith('.ts') ? imported : `${imported}.ts`;
        return evaluate(resolved, 'server', new Map());
      };
      const actionEntryModule = { exports: actionEntryExports };
      runInNewContext(`(function(exports, require, module) { ${actionEntryCode}\n})`, {}, {
        filename: '/fixture/route-action-entry.ts',
      })(actionEntryExports, actionEntryRequire, actionEntryModule);
      serverModules.set('/fixture/route-action-entry.ts', actionEntryExports);

      const clientCache = new Map<string, Record<string, unknown>>();
      const consumer = evaluate('/fixture/TimeEntryProvider.ts', 'client', clientCache);
      return (consumer.initializeEntries as () => Promise<unknown>)();
    };

    await expect(runCompiledInitialization(true)).rejects.toThrow(/apply/);
    await expect(runCompiledInitialization(false)).resolves.toEqual({
      services: [{ id: 'hourly-service' }],
      regions: [{ id: 'region-1' }],
    });
  });
});
