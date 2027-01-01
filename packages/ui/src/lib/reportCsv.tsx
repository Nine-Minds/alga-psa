'use client';

import { createContext, useContext, useEffect } from 'react';
import type { CsvDocument } from './csv';

/** Builds a CSV of exactly what the mounted report is showing, for the window and filters it loaded with. */
export type CsvBuilder = () => CsvDocument;

interface ReportCsvRegistry {
  register: (builder: CsvBuilder | null) => void;
}

const ReportCsvContext = createContext<ReportCsvRegistry | null>(null);

export function ReportCsvProvider({
  register,
  children,
}: {
  register: (builder: CsvBuilder | null) => void;
  children: React.ReactNode;
}) {
  return <ReportCsvContext.Provider value={{ register }}>{children}</ReportCsvContext.Provider>;
}

/**
 * Hand the hub's Export CSV button a builder for the payload now on screen, or `null` while there is
 * none.
 *
 * `null` is the state the button is disabled in, which is what keeps the export honest: a builder only
 * exists after a report has successfully loaded, and a report only loads after the server has agreed the
 * viewer may read it. There is no path from the button to data the viewer was refused.
 */
export function useRegisterReportCsv(builder: CsvBuilder | null): void {
  const registry = useContext(ReportCsvContext);

  useEffect(() => {
    registry?.register(builder);
    return () => registry?.register(null);
  }, [registry, builder]);
}
