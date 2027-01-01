'use client';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { listTeamsDeliveries, type TeamsDeliveryLogRow } from '../../../../actions';

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

const DELIVERY_STATUS_FILTERS = ['delivered', 'sent', 'failed', 'skipped'] as const;
const DELIVERY_CATEGORY_FILTERS = ['assignment', 'customer_reply', 'approval_request', 'escalation', 'sla_risk', 'new_ticket'] as const;

function formatTimestamp(value: unknown): string {
  if (typeof value !== 'string' && !(value instanceof Date)) {
    return '';
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function getStatusVariant(status: string): 'success' | 'error' | 'warning' | 'secondary' {
  switch (status) {
    case 'delivered':
    case 'sent':
      return 'success';
    case 'failed':
      return 'error';
    case 'skipped':
      return 'warning';
    default:
      return 'secondary';
  }
}

function isForbidden(err: unknown): boolean {
  return err instanceof Error && /forbidden/i.test(err.message);
}

export function TeamsDeliveryLogViewer() {
  const { t } = useTranslation('msp/integrations');
  const [rows, setRows] = React.useState<TeamsDeliveryLogRow[]>([]);
  const [nextCursor, setNextCursor] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [forbidden, setForbidden] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const list = useListController({
    id: 'teams-delivery',
    filters: [
      selectFilter({
        key: 'status',
        name: t('integrations.teams.settings.deliveryLog.filter.statusLabel', { defaultValue: 'Status' }),
        options: [
          { value: 'all', label: t('integrations.teams.settings.deliveryLog.filter.statusAll', { defaultValue: 'All statuses' }) },
          ...DELIVERY_STATUS_FILTERS.map((value) => ({ value, label: t(`integrations.teams.settings.deliveryLog.status.${value}`, { defaultValue: value }) })),
        ],
        all: 'all',
      }),
      selectFilter({
        key: 'category',
        name: t('integrations.teams.settings.deliveryLog.filter.categoryLabel', { defaultValue: 'Category' }),
        options: [
          { value: 'all', label: t('integrations.teams.settings.deliveryLog.filter.categoryAll', { defaultValue: 'All categories' }) },
          ...DELIVERY_CATEGORY_FILTERS.map((value) => ({ value, label: t(`integrations.teams.settings.deliveryLog.category.${value}`, { defaultValue: value }) })),
        ],
        all: 'all',
      }),
    ],
    address: { prefix: 'teamsDeliveries.' },
  });
  const { values } = list.query;
  const latestRequest = React.useRef(0);

  const fetchPage = React.useCallback(async (cursor: string | null, append: boolean) => {
    const request = ++latestRequest.current;
    if (append) {
      setLoadingMore(true);
    } else {
      setLoading(true);
    }
    setError(null);

    try {
      const page = await listTeamsDeliveries({
        status: values.status === 'all' ? undefined : values.status,
        category: values.category === 'all' ? undefined : values.category,
        cursor: cursor || undefined,
      });
      if (request !== latestRequest.current) return;
      setForbidden(false);
      setRows((current) => (append ? [...current, ...page.rows] : page.rows));
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (request !== latestRequest.current) return;
      if (isForbidden(err)) {
        setForbidden(true);
        setRows([]);
        setNextCursor(null);
      } else {
        setError((err as Error)?.message || t('integrations.teams.settings.deliveryLog.error', { defaultValue: 'Failed to load Teams delivery log' }));
      }
    } finally {
      if (request === latestRequest.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [values, t]);

  React.useEffect(() => {
    void fetchPage(null, false);
  }, [fetchPage]);

  return (
    <SettingsSection
      id="teams-delivery-log-viewer"
      wide
      title={t('integrations.teams.settings.deliveryLog.title', { defaultValue: 'Teams delivery log' })}
      description={t('integrations.teams.settings.deliveryLog.description', { defaultValue: 'Every Teams notification delivery attempt recorded for this tenant.' })}
    >
      {forbidden ? (
        <Alert variant="warning">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>
            {t('integrations.teams.settings.deliveryLog.forbidden', { defaultValue: 'You do not have permission to view the Teams delivery log.' })}
          </AlertDescription>
        </Alert>
      ) : (
        <>
          <ListFilterToolbar
            controller={list}
            end={(
              <Button
                id="teams-delivery-refresh"
                variant="outline"
                onClick={() => void fetchPage(null, false)}
                disabled={loading}
              >
                <RefreshCw className="mr-2 h-4 w-4" />
                {t('integrations.teams.settings.deliveryLog.refresh', { defaultValue: 'Refresh' })}
              </Button>
            )}
          />

          {error ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          {rows.length === 0 && !loading ? (
            <p id="teams-delivery-log-empty" className="text-sm text-muted-foreground">
              {t('integrations.teams.settings.deliveryLog.empty', { defaultValue: 'No Teams deliveries recorded yet.' })}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('integrations.teams.settings.deliveryLog.columns.createdAt', { defaultValue: 'Time' })}</TableHead>
                    <TableHead>{t('integrations.teams.settings.deliveryLog.columns.category', { defaultValue: 'Category' })}</TableHead>
                    <TableHead>{t('integrations.teams.settings.deliveryLog.columns.destination', { defaultValue: 'Destination' })}</TableHead>
                    <TableHead>{t('integrations.teams.settings.deliveryLog.columns.status', { defaultValue: 'Status' })}</TableHead>
                    <TableHead>{t('integrations.teams.settings.deliveryLog.columns.errorCode', { defaultValue: 'Error code' })}</TableHead>
                    <TableHead>{t('integrations.teams.settings.deliveryLog.columns.errorMessage', { defaultValue: 'Error message' })}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <TableRow key={row.delivery_id}>
                      <TableCell className="whitespace-nowrap text-xs">{formatTimestamp(row.created_at)}</TableCell>
                      <TableCell className="text-xs">{row.category || '—'}</TableCell>
                      <TableCell className="text-xs">{row.destination_type}</TableCell>
                      <TableCell>
                        <Badge variant={getStatusVariant(row.status)}>
                          {t(`integrations.teams.settings.deliveryLog.status.${row.status}`, { defaultValue: row.status })}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs">{row.error_code || '—'}</TableCell>
                      <TableCell className="max-w-[20rem] break-words text-xs text-muted-foreground">{row.error_message || '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          {nextCursor ? (
            <Button
              id="teams-delivery-load-more"
              variant="secondary"
              onClick={() => void fetchPage(nextCursor, true)}
              disabled={loadingMore}
            >
              {loadingMore
                ? t('integrations.teams.settings.deliveryLog.loading', { defaultValue: 'Loading...' })
                : t('integrations.teams.settings.deliveryLog.loadMore', { defaultValue: 'Load more' })}
            </Button>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}
