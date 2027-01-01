'use client';

import React from 'react';
import { uploadFileInSession } from '@alga-psa/documents/lib/uploadSessionClient';
import { RecordsImportClientProvider, type RecordsImportClient } from '@alga-psa/ui/context/RecordsImportContext';
import {
  cancelRecordsImportAction,
  dismissRecordsImportAction,
  getLatestRecordsImportAction,
  getRecordsImportResultsAction,
  getRecordsImportStatusAction,
  startRecordsImport,
} from '@/lib/recordsImport/recordsImportActions';

const client: RecordsImportClient = {
  upload: async (file, recordType, onProgress) => {
    const stored = await uploadFileInSession({
      file, purpose: 'records-import', recordType, onProgress: ({ committed, total }) => onProgress?.(committed, total),
    });
    return { fileId: stored.file_id };
  },
  start: startRecordsImport,
  status: getRecordsImportStatusAction,
  latest: getLatestRecordsImportAction,
  results: getRecordsImportResultsAction,
  cancel: cancelRecordsImportAction,
  dismiss: dismissRecordsImportAction,
};

/** Gives the import dialogs of every package the server's side of a records import. */
export function RecordsImportProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <RecordsImportClientProvider client={client}>{children}</RecordsImportClientProvider>;
}
