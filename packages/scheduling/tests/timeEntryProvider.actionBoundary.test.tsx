/* @vitest-environment jsdom */
import React from 'react';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

// Main's bootstrap action imports next/cache, which cannot load Next's server internals under jsdom.
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }));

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
    const nextSwc = require('next/dist/build/swc');
    const { getRSCModuleInformation } = require('next/dist/build/analysis/get-page-static-info');
    const actionEntryLoader = require('next/dist/build/webpack/loaders/next-flight-action-entry-loader').default;
    const ts = require('typescript');
    await nextSwc.loadBindings();

    const schedulingRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const providerFile = path.join(
      schedulingRoot,
      'src/components/time-management/time-entry/time-sheet/TimeEntryProvider.tsx',
    );
    const facadeFile = path.join(schedulingRoot, 'src/actions/timeEntryActions.ts');
    const providerSource = readFileSync(providerFile, 'utf8');
    const facadeSource = readFileSync(facadeFile, 'utf8');
    const initializationActions = [
      'fetchServicesForTimeEntry',
      'fetchTaxRegions',
      'fetchScheduleEntryForWorkItem',
    ];

    const resolveSourceFile = (fromFile: string, specifier: string) => {
      const base = path.resolve(path.dirname(fromFile), specifier);
      return [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]
        .find((candidate) => {
          try {
            return require('node:fs').statSync(candidate).isFile();
          } catch {
            return false;
          }
        });
    };
    const parse = (source: string, filename: string) => ts.createSourceFile(
      filename,
      source,
      ts.ScriptTarget.Latest,
      true,
      filename.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    // Follow each initialization action through the production facade's actual
    // import/export bindings to the module that defines it.
    const facadeBindings = new Map<string, string>();
    const facadeExports = new Map<string, string>();
    const facadeActionFiles = new Set<string>();
    const facadeAst = parse(facadeSource, facadeFile);
    for (const statement of facadeAst.statements) {
      if (ts.isImportDeclaration(statement) && statement.importClause?.namedBindings &&
          ts.isNamedImports(statement.importClause.namedBindings)) {
        const sourceFile = resolveSourceFile(facadeFile, statement.moduleSpecifier.text);
        if (!sourceFile) continue;
        facadeActionFiles.add(sourceFile);
        for (const element of statement.importClause.namedBindings.elements) {
          facadeBindings.set(element.name.text, sourceFile);
        }
      }
      if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          facadeExports.set(element.name.text, element.propertyName?.text ?? element.name.text);
        }
      }
    }
    const actionOrigins = new Map<string, string>();
    for (const actionName of initializationActions) {
      const localName = facadeExports.get(actionName);
      const origin = localName && facadeBindings.get(localName);
      if (!origin) throw new Error(`Could not resolve ${actionName} through the production action facade`);
      actionOrigins.set(actionName, origin);
    }

    const compilerOptions = (filename: string, isReactServerLayer: boolean) => ({
      filename,
      jsc: {
        parser: { syntax: 'typescript', tsx: filename.endsWith('.tsx') },
        transform: { react: { runtime: 'automatic' } },
      },
      module: { type: 'commonjs' },
      serverActions: {
        isReactServerLayer,
        isDevelopment: false,
        hashSalt: 'time-entry-production-boundary',
        cacheKinds: ['default', 'remote', 'private'],
        useCacheEnabled: false,
      },
      isServerCompiler: true,
      isDevelopment: false,
    });

    const moduleSources = new Map<string, string>([
      [providerFile, providerSource],
      [facadeFile, facadeSource],
    ]);
    // The provider's pure service-scope helper runs as compiled, like the provider.
    const serviceScopeFile = path.join(path.dirname(providerFile), 'tagTimeEntryServiceScope.ts');
    moduleSources.set(serviceScopeFile, readFileSync(serviceScopeFile, 'utf8'));
    for (const actionFile of facadeActionFiles) {
      moduleSources.set(actionFile, readFileSync(actionFile, 'utf8'));
    }
    const compiled = new Map<string, { server: string; client: string; serverActionIds?: Record<string, { name: string }> }>();
    for (const [filename, source] of moduleSources) {
      // Let Next's compiler identify action modules from their real source
      // directives. This distinguishes a plain re-export facade from a
      // 'use server' facade without encoding either outcome in the harness.
      const serverResult = await nextSwc.transform(source, compilerOptions(filename, true));
      const clientResult = await nextSwc.transform(source, compilerOptions(filename, false));
      const serverInfo = getRSCModuleInformation(serverResult.code, true);
      compiled.set(filename, {
        server: serverResult.code,
        client: clientResult.code,
        serverActionIds: serverInfo.actionIds,
      });
    }

    const actionEntryFile = path.join(schedulingRoot, '.time-entry-action-entry.ts');
    const routeActionEntry: Record<string, unknown> = {};
    const serverCalls: string[] = [];
    const referenceIds = new Map<string, string>();
    let routeActionFiles: string[] = [];
    let actionEntryCode = '';
    const dispatch = (id: string, args: unknown[]) => {
      const action = routeActionEntry[id] as ((...values: unknown[]) => unknown) | undefined;
      return action!.apply(null, args);
    };
    const cacheByLayer = {
      server: new Map<string, Record<string, unknown>>(),
      client: new Map<string, Record<string, unknown>>(),
    };
    const tableRows = (table: string) => {
      if (table === 'service_catalog as sc') {
        return [{ id: 'hourly-service', name: 'Hourly service', type: 'hourly', tax_rate_id: null, tax_percentage: null }];
      }
      if (table === 'tax_regions') return [{ id: 'NY', name: 'New York' }];
      return [];
    };
    const evaluate = (filename: string, layer: 'server' | 'client'): Record<string, unknown> => {
      const cached = cacheByLayer[layer].get(filename);
      if (cached) return cached;
      const moduleExports: Record<string, unknown> = {};
      cacheByLayer[layer].set(filename, moduleExports);
      const module = { exports: moduleExports };
      const fixtureRequire = (specifier: string) => {
        if (specifier === 'private-next-rsc-server-reference') {
          return { registerServerReference: (action: Function) => action };
        }
        if (specifier === 'private-next-rsc-action-validate') {
          return { ensureServerEntryExports: () => undefined };
        }
        if (specifier === 'private-next-rsc-action-client-wrapper') {
          return {
            createServerReference: (id: string, callServer: (id: string, args: unknown[]) => unknown, _a: unknown, _b: unknown, name: string) => {
              referenceIds.set(name, id);
              serverCalls.push(`reference:${name}`);
              return (...args: unknown[]) => callServer(id, args);
            },
            callServer: (id: string, args: unknown[]) => {
              const actionName = routeActionFiles
                .map((filename) => compiled.get(filename)?.serverActionIds?.[id]?.name)
                .find((name) => name !== undefined);
              serverCalls.push(actionName ?? `unregistered:${id}`);
              return dispatch(id, args);
            },
            findSourceMapURL: () => undefined,
          };
        }

        if (specifier === 'react') return React;
        if (specifier === 'react/jsx-runtime') return require('react/jsx-runtime');
        if (specifier === 'date-fns') return require('date-fns');
        if (specifier === '@alga-psa/ui/lib/i18n/client') {
          return { useTranslation: () => ({ t: (key: string) => key }) };
        }
        if (specifier === '@alga-psa/ui/lib/errorHandling') {
          return {
            getErrorMessage: (value: unknown) => String(value),
            isActionMessageError: () => false,
            isActionPermissionError: () => false,
          };
        }
        if (specifier === '@alga-psa/core') return { generateUUID: () => 'compiled-action-entry-id' };
        if (specifier === '@alga-psa/auth') {
          return {
            withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
              action({ user_id: 'compiled-action-user' }, { tenant: 'compiled-action-tenant' }, ...args),
            hasPermission: async () => true,
          };
        }
        if (specifier === '@alga-psa/db') {
          return {
            createTenantKnex: async () => ({ knex: {} }),
            tenantDb: () => ({
              table: (tableName: string) => {
                const query: any = {
                  where: () => query,
                  select: () => query,
                  orderBy: () => query,
                  first: async () => tableName === 'schedule_entries'
                    ? { scheduled_start: '2026-12-02T14:00:00.000Z', scheduled_end: '2026-12-02T15:00:00.000Z' }
                    : null,
                  then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) =>
                    Promise.resolve(tableRows(tableName)).then(resolve, reject),
                };
                return query;
              },
              tenantJoin: () => undefined,
            }),
          };
        }
        if (specifier === './timeSheetActionErrors') return { timeSheetActionErrorFrom: () => null };
        if (specifier.endsWith('/contractLineDisambiguation')) {
          return { getClientIdForWorkItem: async () => null };
        }
        if (specifier.endsWith('/context/TimeEntryModeContext')) {
          return { useTimeEntryMode: () => 'commercial' };
        }
        if (specifier.endsWith('/clientInteractionLookupActions')) {
          return { getSchedulingClientById: async () => null };
        }
        if (specifier.endsWith('/lib/timeEntryServiceScope')) {
          return {
            fetchTimeEntryServiceScope: async () => ({ coversAllLabor: true, inScopeServiceIds: new Set<string>() }),
            toTimeEntryServiceScopeFlags: (scope: { coversAllLabor: boolean; inScopeServiceIds: Set<string> }) => ({
              coversAllLabor: scope.coversAllLabor,
              inScopeServiceIds: [...scope.inScopeServiceIds],
            }),
          };
        }

        const imported = path.resolve(path.dirname(filename), specifier);
        const resolved = [imported, `${imported}.ts`, `${imported}.tsx`]
          .find((candidate) => compiled.has(candidate));
        if (resolved) return evaluate(resolved, layer);
        throw new Error(`Unexpected production action boundary dependency: ${specifier} imported by ${filename}`);
      };

      const code = filename === actionEntryFile ? actionEntryCode : compiled.get(filename)?.[layer];
      if (code === undefined) throw new Error(`Unexpected production action boundary import: ${filename}`);
      runInNewContext(`(function(exports, require, module) { ${code}\n})`, { console }, { filename })(
        module.exports,
        fixtureRequire,
        module,
      );
      return module.exports;
    };

    // Evaluate the actual compiled client boundary first. Route registrations
    // are then derived by matching its three emitted references against the
    // action IDs Next generated for imported action modules.
    const compiledProvider = evaluate(providerFile, 'client');
    const compiledFacade = evaluate(facadeFile, 'client');
    const initializationReferenceIds = initializationActions.map((name) => {
      const id = referenceIds.get(name);
      if (!id) throw new Error(`Next did not emit a client reference for ${name}`);
      return id;
    });
    routeActionFiles = [...facadeActionFiles].filter((filename) => {
      const ids = compiled.get(filename)?.serverActionIds;
      return ids && initializationReferenceIds.some((id) => Object.hasOwn(ids, id));
    });
    const routeActions = routeActionFiles.map((filename) => {
      const ids = compiled.get(filename)?.serverActionIds;
      if (!ids) throw new Error(`Next did not identify server actions in ${filename}`);
      return [filename, Object.entries(ids).map(([id, action]) => ({ id, exportedName: action.name }))];
    });
    const actionEntrySource = actionEntryLoader.call({
      getOptions: () => ({ actions: JSON.stringify(routeActions) }),
    });
    actionEntryCode = (await nextSwc.transform(
      actionEntrySource,
      compilerOptions(actionEntryFile, true),
    )).code;

    const routeRequire = (specifier: string) => {
      const imported = path.resolve(path.dirname(actionEntryFile), specifier);
      const resolved = [imported, `${imported}.ts`, `${imported}.tsx`]
        .find((candidate) => compiled.has(candidate));
      if (!resolved) throw new Error(`Route action entry imports an unexpected module: ${specifier}`);
      return evaluate(resolved, 'server');
    };
    // The generated action entry is the registration source for dispatch. Its
    // export keys come from the actual Next loader output above.
    const actionEntryModule = { exports: routeActionEntry };
    runInNewContext(`(function(exports, require, module) { ${actionEntryCode}\n})`, { console }, {
      filename: actionEntryFile,
    })(routeActionEntry, routeRequire, actionEntryModule);

    for (const filename of routeActionFiles) {
      for (const id of Object.keys(compiled.get(filename)?.serverActionIds ?? {})) {
        expect(routeActionEntry[id]).toEqual(expect.any(Function));
      }
    }
    const actionResults = await Promise.allSettled([
      Promise.resolve().then(() =>
        (compiledFacade.fetchServicesForTimeEntry as (type: string) => Promise<unknown>)('ad_hoc')),
      Promise.resolve().then(() =>
        (compiledFacade.fetchTaxRegions as () => Promise<unknown>)()),
      Promise.resolve().then(() =>
        (compiledFacade.fetchScheduleEntryForWorkItem as (id: string) => Promise<unknown>)('ad-hoc-entry')),
    ]);
    expect(actionResults).toEqual([
      { status: 'fulfilled', value: [{ id: 'hourly-service', name: 'Hourly service', type: 'hourly', tax_rate_id: null, tax_percentage: null }] },
      { status: 'fulfilled', value: [{ id: 'NY', name: 'New York' }] },
      { status: 'fulfilled', value: { scheduled_start: '2026-12-02T14:00:00.000Z', scheduled_end: '2026-12-02T15:00:00.000Z' } },
    ]);
    for (const actionName of initializationActions) {
      const id = referenceIds.get(actionName)!;
      const origin = actionOrigins.get(actionName)!;
      expect(routeActionFiles).toContain(origin);
      expect(compiled.get(origin)?.serverActionIds?.[id]?.name).toBe(actionName);
      expect(routeActionEntry[id]).toEqual(expect.any(Function));
    }
    expect(serverCalls).toEqual(expect.arrayContaining(initializationActions));

    let compiledContext: ReturnType<typeof useTimeEntry> | null = null;
    const CompiledConsumer = () => {
      compiledContext = (compiledProvider.useTimeEntry as typeof useTimeEntry)();
      return null;
    };
    const rendered = render(React.createElement(
      compiledProvider.TimeEntryProvider as React.ComponentType<{ children: React.ReactNode }>,
      null,
      React.createElement(CompiledConsumer),
    ));
    const callsBeforeProviderInitialization = serverCalls.length;
    await act(async () => {
      await compiledContext!.initializeEntries({
        workItem: { work_item_id: 'ad-hoc-entry', type: 'ad_hoc', name: 'Ad-hoc work' } as any,
        date: new Date('2026-12-02T00:00:00.000Z'),
      });
    });
    expect(compiledContext?.error).toBeNull();
    expect(serverCalls.slice(callsBeforeProviderInitialization)).toEqual(
      expect.arrayContaining(initializationActions),
    );
    expect(compiledContext?.entries).toHaveLength(1);
    expect(new Date(compiledContext!.entries[0].end_time).getTime() - new Date(compiledContext!.entries[0].start_time).getTime())
      .toBe(60 * 60 * 1000);
    rendered.unmount();
  });
});
