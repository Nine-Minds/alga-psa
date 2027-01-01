/* @vitest-environment jsdom */
import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { RecordsExportStatus } from '@alga-psa/types';
import { RecordsExportClientProvider, type RecordsExportClient } from '../../context/RecordsExportContext';
import { useRecordsExport } from './useRecordsExport';

const finished = (subjectId: string): RecordsExportStatus => ({
  exportJobId: `export-${subjectId}`, source: 'project_tasks', subjectId, state: 'completed', rows: 2, fileName: `${subjectId}.csv`, size: 10,
  cancelRequested: false, dismissed: false, failureCode: null, failureValue: null, createdAt: '2026-12-31T00:00:00.000Z', expiresAt: null,
});

it('shows the export of the project on screen, never the one of the project before', async () => {
  const exports: Record<string, RecordsExportStatus | null> = { a: finished('a'), b: null };
  const client = {
    latest: vi.fn(async (_source: string, subjectId?: string) => exports[subjectId!] ?? null),
    start: vi.fn(async () => ({ exportJobId: 'export-new' })),
  } as unknown as RecordsExportClient;
  const { result, rerender } = renderHook(({ project }) => useRecordsExport('project_tasks', project), {
    initialProps: { project: 'a' },
    wrapper: ({ children }) => <RecordsExportClientProvider client={client}>{children}</RecordsExportClientProvider>,
  });
  await waitFor(() => expect(result.current.status?.fileName).toBe('a.csv'));

  rerender({ project: 'b' });
  expect(result.current.status).toBeNull();
  await waitFor(() => expect(client.latest).toHaveBeenLastCalledWith('project_tasks', 'b'));
  expect(result.current.status).toBeNull();
  await act(async () => { await result.current.start({}); });
  expect(result.current).toMatchObject({ active: true, status: { exportJobId: 'export-new', subjectId: 'b' } });

  rerender({ project: 'a' });
  await waitFor(() => expect(result.current.status?.fileName).toBe('a.csv'));
  expect(result.current.active).toBe(false);
});
