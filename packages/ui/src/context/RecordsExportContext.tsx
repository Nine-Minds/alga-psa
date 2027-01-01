'use client';

import React, { createContext, useContext } from 'react';
import type { RecordsExportStatus } from '@alga-psa/types';
import type { ActionMessageError, ActionPermissionError } from '../lib/errorHandling';

type Failure = ActionMessageError | ActionPermissionError;

/**
 * What a list needs from the server to export itself. The feature packages that own the lists cannot reach the jobs
 * engine themselves, so the app provides this once for all of them.
 */
export interface RecordsExportClient {
  start(input: { source: string; params: Record<string, unknown> }): Promise<{ exportJobId: string } | Failure>;
  status(exportJobId: string): Promise<RecordsExportStatus | Failure>;
  latest(source: string, subjectId?: string): Promise<RecordsExportStatus | null>;
  cancel(exportJobId: string): Promise<RecordsExportStatus | Failure>;
  dismiss(exportJobId: string): Promise<void | Failure>;
}

const RecordsExportContext = createContext<RecordsExportClient | undefined>(undefined);

export function RecordsExportClientProvider({ client, children }: {
  client: RecordsExportClient; children: React.ReactNode;
}): React.JSX.Element {
  return <RecordsExportContext.Provider value={client}>{children}</RecordsExportContext.Provider>;
}

/** Undefined where nothing provides it, such as the client portal: a list then offers no export. */
export function useRecordsExportClient(): RecordsExportClient | undefined {
  return useContext(RecordsExportContext);
}
