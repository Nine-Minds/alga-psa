'use client';

import React, { createContext, useContext } from 'react';
import type { RecordsImportExisting, RecordsImportRowView, RecordsImportStatus } from '@alga-psa/types';
import type { ActionMessageError, ActionPermissionError } from '../lib/errorHandling';

type Failure = ActionMessageError | ActionPermissionError;

/**
 * What an import dialog needs from the server. The feature packages that own the dialogs cannot reach the jobs
 * engine themselves, so the app provides this once for all of them.
 */
export interface RecordsImportClient {
  upload(file: File, recordType: string, onProgress?: (sent: number, total: number) => void): Promise<{ fileId: string }>;
  start(input: {
    recordType: string;
    fileId: string;
    fileName: string;
    existing: RecordsImportExisting;
    options?: Record<string, unknown>;
  }): Promise<{ migrationJobId: string } | Failure>;
  status(migrationJobId: string): Promise<RecordsImportStatus | Failure>;
  latest(recordType: string): Promise<RecordsImportStatus | null>;
  results(
    migrationJobId: string, input: { page: number; pageSize: number; onlyProblems: boolean },
  ): Promise<{ rows: RecordsImportRowView[]; total: number } | Failure>;
  cancel(migrationJobId: string): Promise<RecordsImportStatus | Failure>;
  dismiss(migrationJobId: string): Promise<void | Failure>;
}

const RecordsImportContext = createContext<RecordsImportClient | undefined>(undefined);

export function RecordsImportClientProvider({ client, children }: {
  client: RecordsImportClient; children: React.ReactNode;
}): React.JSX.Element {
  return <RecordsImportContext.Provider value={client}>{children}</RecordsImportContext.Provider>;
}

export function useRecordsImportClient(): RecordsImportClient {
  const client = useContext(RecordsImportContext);
  if (!client) throw new Error('useRecordsImportClient needs a RecordsImportClientProvider');
  return client;
}
