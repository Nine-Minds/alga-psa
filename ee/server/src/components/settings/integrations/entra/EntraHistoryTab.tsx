'use client';

import React from 'react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { selectFilter, toggleFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { SettingsList } from '@alga-psa/ui/components/SettingsSection';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import type { ColumnDefinition } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type {
  EntraConfirmedMapping,
  EntraSyncHistoryRun,
} from '@alga-psa/integrations/actions';
import {
  buildEntraRunHistoryCsv,
  ENTRA_RUN_RESULT_BADGE_VARIANTS,
  ENTRA_RUN_RESULT_LABEL_KEYS,
  entraRunResultOutcome,
  filterEntraRuns,
  isScheduledEntraRun,
} from './entraConsoleModel';
import { EntraSection } from './EntraSection';
import { RelativeTime } from './RelativeTime';

interface EntraHistoryTabProps {
  runs: EntraSyncHistoryRun[];
  mappings: EntraConfirmedMapping[];
  loading: boolean;
}

const PAGE_SIZE = 10;

/**
 * Run history that names clients.
 *
 * F12: run details identified tenants by Microsoft GUID — on the feature whose
 * entire purpose is mapping GUIDs to client names. Scope is resolved through
 * the confirmed mappings here, so a single-client run reads "Contoso" and an
 * export can be handed to someone who has never seen a tenant ID.
 */
export function EntraHistoryTab({
  runs,
  mappings,
  loading,
}: EntraHistoryTabProps): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');

  const clientNames = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const mapping of mappings) {
      map.set(
        mapping.managedTenantId,
        mapping.clientName || mapping.displayName || mapping.entraTenantId
      );
    }
    return map;
  }, [mappings]);

  const list = useListController({
    id: 'entra-history',
    filters: [
      selectFilter({
        key: 'trigger',
        name: t('integrations.entra.console.history.columns.trigger'),
        options: (['all', 'scheduled', 'manual'] as const).map((value) => ({
          value,
          label: t(`integrations.entra.console.history.triggers.${value}`),
        })),
        all: 'all',
      }),
      toggleFilter({ key: 'onlyFailures', name: t('integrations.entra.console.history.onlyFailures') }),
      toggleFilter({
        key: 'includePreviews',
        name: t('integrations.entra.console.history.includePreviews'),
        offText: t('integrations.entra.console.history.previewsHidden'),
      }),
    ],
    pageSize: PAGE_SIZE,
    address: { prefix: 'entraHistory.' },
    rows: runs,
    match: (run, { values }) => filterEntraRuns([run], values).length > 0,
  });
  const filtered = list.rows;

  const handleExport = React.useCallback(() => {
    const csv = buildEntraRunHistoryCsv(filtered, clientNames);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'entra-sync-history.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [clientNames, filtered]);

  if (loading) {
    return (
      <EntraSection
        title={t('integrations.entra.console.history.title')}
        description={t('integrations.entra.console.history.description')}
        wide
      >
        <div className="h-24 animate-pulse rounded-md bg-muted" id="entra-history-loading" />
      </EntraSection>
    );
  }

  const columns: ColumnDefinition<EntraSyncHistoryRun>[] = [
    {
      title: t('integrations.entra.console.history.columns.when'),
      dataIndex: 'startedAt',
      kind: 'date',
      render: (_value, run) => <RelativeTime value={run.startedAt} fallback="—" />,
    },
    {
      title: t('integrations.entra.console.history.columns.trigger'),
      dataIndex: 'runType',
      kind: 'text',
      keep: 4,
      // Not `runType`: "all-tenants" and "preflight" are schema words, and this
      // screen's own filter already has English ones for the same distinction.
      render: (_value, run) =>
        t(
          isScheduledEntraRun(run)
            ? 'integrations.entra.console.history.triggers.scheduled'
            : 'integrations.entra.console.history.triggers.manual'
        ),
    },
    {
      title: t('integrations.entra.console.history.columns.scope'),
      dataIndex: 'scopeManagedTenantId',
      kind: 'text',
      keep: 3,
      render: (_value, run) =>
        run.scopeManagedTenantId
          ? clientNames.get(run.scopeManagedTenantId) || run.scopeManagedTenantId
          : t('integrations.entra.console.history.allClients'),
    },
    {
      title: t('integrations.entra.console.history.columns.clients'),
      dataIndex: 'totalTenants',
      keep: 5,
      kind: 'number',
      headerClassName: 'text-right',
      cellClassName: 'text-right tabular-nums',
    },
    {
      title: t('integrations.entra.console.history.columns.succeeded'),
      dataIndex: 'succeededTenants',
      keep: 6,
      kind: 'number',
      headerClassName: 'text-right',
      cellClassName: 'text-right tabular-nums',
    },
    {
      title: t('integrations.entra.console.history.columns.failed'),
      dataIndex: 'failedTenants',
      keep: 2,
      kind: 'number',
      headerClassName: 'text-right',
      cellClassName: 'text-right tabular-nums',
    },
    {
      title: t('integrations.entra.console.lastRun.columns.result'),
      dataIndex: 'status',
      keep: 1,
      kind: 'status',
      render: (_value, run) => {
        const outcome = entraRunResultOutcome(run);
        return (
          <div className="flex flex-wrap items-center gap-toolbar">
            {/* The badge used to print `run.status` — the raw enum, untranslated
                in all ten locales. */}
            <Badge size="sm" variant={ENTRA_RUN_RESULT_BADGE_VARIANTS[outcome]}>
              {t(ENTRA_RUN_RESULT_LABEL_KEYS[outcome])}
            </Badge>
            {run.isDryRun ? (
              <Badge size="sm" variant="default-muted">
                {t('integrations.entra.console.history.previewBadge')}
              </Badge>
            ) : null}
          </div>
        );
      },
    },
  ];

  return (
    <div id="entra-console-history">
      <EntraSection
        title={t('integrations.entra.console.history.title')}
        description={t('integrations.entra.console.history.description')}
        wide
      >
        <SettingsList>
          <ListFilterToolbar
            controller={list}
            end={(
              <Button
                id="entra-history-export"
                type="button"
                size="sm"
                variant="outline"
                onClick={handleExport}
                disabled={filtered.length === 0}
              >
                {t('integrations.entra.console.history.export')}
              </Button>
            )}
          />

          {filtered.length === 0 ? (
            <p className="text-sm text-muted-foreground" id="entra-history-empty">
              {t('integrations.entra.console.history.empty')}
            </p>
          ) : (
            <DataTable
              id="entra-history-table"
              columns={columns}
              pagination={filtered.length > PAGE_SIZE}
              {...list.table}
            />
          )}
        </SettingsList>
      </EntraSection>
    </div>
  );
}

export default EntraHistoryTab;
