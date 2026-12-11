/* @vitest-environment jsdom */
import React from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
});
