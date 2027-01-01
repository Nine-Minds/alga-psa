'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useSearchParams } from 'next/navigation';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import { useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import MigrationJobsHome from './MigrationJobsHome';
import MigrationJobDetail from './MigrationJobDetail';
import ExportsHome from './ExportsHome';
import ExportDetail from './ExportDetail';

type WorkspaceView = 'imports' | 'exports';

/**
 * Top-level AMP workspace: Imports (upload, configure, preflight, apply) and
 * Exports (take a copy of this tenant's data out). The selected view and the
 * selected job both live in the URL, so a link lands where it was shared from.
 * Every view renders its own page frame: an open import or export names the page.
 */
const MigrationsWorkspace = (): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const searchParams = useSearchParams();
  const jobIdParam = searchParams?.get('migrationJobId') ?? null;
  const exportIdParam = searchParams?.get('exportJobId') ?? null;
  const viewParam: WorkspaceView = searchParams?.get('view') === 'exports' ? 'exports' : 'imports';

  const [selectedJobId, setSelectedJobId] = useState<string | null>(jobIdParam);
  const [selectedExportId, setSelectedExportId] = useState<string | null>(exportIdParam);
  const [view, setView] = useState<WorkspaceView>(viewParam);
  /** Set by "Run again" in the detail view: the list opens the dialog on arrival. */
  const [startExportOnList, setStartExportOnList] = useState(false);

  // Resync from the URL when it changes (back/forward, shared links).
  useEffect(() => {
    setSelectedJobId(jobIdParam);
  }, [jobIdParam]);
  useEffect(() => {
    setSelectedExportId(exportIdParam);
  }, [exportIdParam]);
  useEffect(() => {
    setView(viewParam);
  }, [viewParam]);

  const updateUrl = useCallback((next: { view: WorkspaceView; migrationJobId?: string | null; exportJobId?: string | null }) => {
    const params = new URLSearchParams(window.location.search);
    if (next.view === 'exports') params.set('view', 'exports');
    else params.delete('view');
    for (const [key, value] of [['migrationJobId', next.migrationJobId], ['exportJobId', next.exportJobId]] as const) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    // The filters over the results of one job mean nothing to the next one.
    for (const key of [...params.keys()]) {
      if (key.startsWith('results.')) params.delete(key);
    }
    const query = params.toString();
    window.history.pushState(null, '', query ? `${window.location.pathname}?${query}` : window.location.pathname);
  }, []);

  const handleSelectJob = useCallback(
    (migrationJobId: string) => {
      setSelectedJobId(migrationJobId);
      updateUrl({ view: 'imports', migrationJobId });
    },
    [updateUrl]
  );

  const handleBackToJobs = useCallback(() => {
    setSelectedJobId(null);
    updateUrl({ view: 'imports' });
  }, [updateUrl]);

  const handleSelectExport = useCallback(
    (exportJobId: string) => {
      setSelectedExportId(exportJobId);
      updateUrl({ view: 'exports', exportJobId });
    },
    [updateUrl]
  );

  const handleBackToExports = useCallback(() => {
    setSelectedExportId(null);
    updateUrl({ view: 'exports' });
  }, [updateUrl]);

  // Run again is the same action the history row offers: go back to the list and
  // open the new-export dialog there, so one estimate and one dialog serve both.
  const handleRunAgain = useCallback(() => {
    setStartExportOnList(true);
    handleBackToExports();
  }, [handleBackToExports]);

  const handleViewChange = useCallback(
    (next: string) => {
      const chosen: WorkspaceView = next === 'exports' ? 'exports' : 'imports';
      setView(chosen);
      updateUrl({ view: chosen });
    },
    [updateUrl]
  );

  const tabLabels: Record<WorkspaceView, string> = {
    imports: t('importExport.tabs.imports', { defaultValue: 'Imports' }),
    exports: t('importExport.tabs.exports', { defaultValue: 'Exports' }),
  };
  useTabCrumb(tabLabels[view]);

  if (view === 'imports' && selectedJobId) {
    return <MigrationJobDetail migrationJobId={selectedJobId} onBack={handleBackToJobs} />;
  }
  if (view === 'exports' && selectedExportId) {
    return (
      <ExportDetail
        exportJobId={selectedExportId}
        onBack={handleBackToExports}
        onRunAgain={handleRunAgain}
      />
    );
  }

  return (
    <SettingsPageFrame crumb={false} title={t('importExport.heading', { defaultValue: 'Import and export settings' })}>
      <CustomTabs
        idPrefix="import-export-view"
        value={view}
        onTabChange={handleViewChange}
        tabs={[
          {
            id: 'imports',
            label: tabLabels.imports,
            content: <MigrationJobsHome onSelectJob={handleSelectJob} />,
          },
          {
            id: 'exports',
            label: tabLabels.exports,
            content: (
              <ExportsHome
                onSelectExport={handleSelectExport}
                startNewExport={startExportOnList}
                onNewExportHandled={() => setStartExportOnList(false)}
              />
            ),
          },
        ]}
      />
    </SettingsPageFrame>
  );
};

export default MigrationsWorkspace;
