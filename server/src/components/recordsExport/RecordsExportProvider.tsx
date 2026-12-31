'use client';

import React from 'react';
import { RecordsExportClientProvider, type RecordsExportClient } from '@alga-psa/ui/context/RecordsExportContext';
import {
  cancelRecordsExportAction,
  dismissRecordsExportAction,
  getLatestRecordsExportAction,
  getRecordsExportStatusAction,
  startRecordsExport,
} from '@/lib/recordsExport/recordsExportActions';

const client: RecordsExportClient = {
  start: startRecordsExport,
  status: getRecordsExportStatusAction,
  latest: getLatestRecordsExportAction,
  cancel: cancelRecordsExportAction,
  dismiss: dismissRecordsExportAction,
};

/** Gives the lists of every package the server's side of a records export. */
export function RecordsExportProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <RecordsExportClientProvider client={client}>{children}</RecordsExportClientProvider>;
}
