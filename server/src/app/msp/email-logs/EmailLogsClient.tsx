'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Card } from '@alga-psa/ui/components/Card';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent, DialogHeader } from '@alga-psa/ui/components/Dialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { dateFilter, selectFilter, textFilter } from '@alga-psa/ui/components/ListFilters';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { useListController, type ListRows } from '@alga-psa/ui/hooks/useListController';
import type { ListState } from '@alga-psa/ui/lib/listAddress';
import { LOCALE_CONFIG } from '@alga-psa/core/i18n/config';
import {
  getEmailLogMetrics,
  getEmailLogs,
  type EmailLogMetrics,
  type EmailSendingLogListRecord
} from '@alga-psa/email/actions';
import type { ColumnDefinition } from '@alga-psa/types';
import { EMAIL_LOG_START, toEmailLogFilters, type EmailLogValues } from './emailLogList';

type EmailLogsClientProps = {
  title: React.ReactNode;
  initialMetrics?: EmailLogMetrics;
  initialLogs?: ListRows<EmailSendingLogListRecord> & { query: ListState<EmailLogValues> };
};

const EMPTY_METRICS: EmailLogMetrics = {
  total: 0,
  failed: 0,
  today: 0,
  failedRate: 0,
};

function parseEmailList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item)).filter(Boolean);
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item)).filter(Boolean);
      }
    } catch {
      // ignore
    }
    return value ? [value] : [];
  }
  return [];
}

function formatSentAt(value: unknown, locale: string): string {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export default function EmailLogsClient({ title, initialMetrics, initialLogs }: EmailLogsClientProps) {
  const { t, i18n } = useTranslation('msp/admin');
  // Active UI locale from the i18n provider; falls back to the i18next default.
  const uiLocale = i18n.language || LOCALE_CONFIG.defaultLocale;
  const [metrics, setMetrics] = useState<EmailLogMetrics>(initialMetrics ?? EMPTY_METRICS);
  const list = useListController({
    id: 'email-logs',
    search: { placeholder: t('emailLogs.filters.recipientPlaceholder') },
    filters: [
      textFilter({ key: 'ticketNumber', name: t('emailLogs.filters.ticket') }),
      selectFilter({
        key: 'status',
        name: t('emailLogs.filters.status'),
        options: [
          { value: '', label: t('emailLogs.filters.statusOptions.all') },
          { value: 'sent', label: t('emailLogs.filters.statusOptions.sent') },
          { value: 'failed', label: t('emailLogs.filters.statusOptions.failed') },
        ],
        all: '',
      }),
      dateFilter({ key: 'startDate', name: t('emailLogs.filters.startDate') }),
      dateFilter({ key: 'endDate', name: t('emailLogs.filters.endDate') }),
    ],
    defaultSort: EMAIL_LOG_START.sort,
    pageSize: EMAIL_LOG_START.pageSize,
    initial: initialLogs,
    fetch: async (query) => {
      const { data, total } = await getEmailLogs(toEmailLogFilters(query));
      return { rows: data, total };
    },
  });

  const [selected, setSelected] = useState<EmailSendingLogListRecord | null>(null);

  const fetchMetrics = useCallback(async () => {
    const result = await getEmailLogMetrics();
    setMetrics(result);
  }, []);

  useEffect(() => {
    if (initialMetrics) return;
    void fetchMetrics();
  }, [initialMetrics, fetchMetrics]);

  const columns: ColumnDefinition<EmailSendingLogListRecord>[] = useMemo(() => {
    return [
      {
        title: t('emailLogs.table.time'),
        dataIndex: 'sent_at',
        kind: 'date',
        render: (value) => formatSentAt(value, uiLocale),
      },
      {
        title: t('emailLogs.table.ticket'),
        dataIndex: 'ticket_number',
        kind: 'identifier',
        keep: 4,
        render: (value) => String(value || '—'),
      },
      {
        title: t('emailLogs.table.recipient'),
        dataIndex: 'to_addresses',
        kind: 'text',
        keep: 1,
        render: (value) => {
          const list = parseEmailList(value);
          return list[0] || '—';
        },
      },
      {
        title: t('emailLogs.table.subject'),
        dataIndex: 'subject',
        kind: 'longText',
        keep: 3,
        render: (value) => String(value || '—'),
      },
      {
        title: t('emailLogs.table.status'),
        dataIndex: 'status',
        kind: 'status',
        keep: 2,
        render: (value) => {
          const v = String(value || '').toLowerCase();
          const isFailed = v === 'failed';
          const dotClass = isFailed ? 'bg-red-500' : 'bg-emerald-500';
          const label = v ? v : '—';
          return (
            <span className="inline-flex items-center gap-toolbar">
              <span className={`h-2 w-2 rounded-full ${dotClass}`} aria-hidden="true" />
              <span className="capitalize">{label}</span>
            </span>
          );
        },
      },
    ];
  }, [t, uiLocale]);

  const failedRatePct = Math.round((metrics.failedRate ?? 0) * 100);

  return (
    <ListPage>
      <ListPageHeading
        title={title}
        summary={list.loading ? t('emailLogs.loading') : t('emailLogs.results', { count: list.total })}
        actions={
          <Button
            id="email-logs-refresh"
            variant="outline"
            onClick={() => {
              list.refresh();
              void fetchMetrics();
            }}
            disabled={list.loading}
          >
            {t('emailLogs.refresh')}
          </Button>
        }
      />

      {/* Metrics */}
      <div className="mb-block grid grid-cols-1 md:grid-cols-3 gap-block">
        <Card className="p-tile">
          <div className="text-sm text-[rgb(var(--color-text-500))]">{t('emailLogs.metrics.totalSent')}</div>
          <div className="text-2xl font-semibold text-[rgb(var(--color-text-900))]">{metrics.total}</div>
        </Card>
        <Card className="p-tile">
          <div className="text-sm text-[rgb(var(--color-text-500))]">{t('emailLogs.metrics.failedRate')}</div>
          <div className="text-2xl font-semibold text-[rgb(var(--color-text-900))]">{failedRatePct}%</div>
        </Card>
        <Card className="p-tile">
          <div className="text-sm text-[rgb(var(--color-text-500))]">{t('emailLogs.metrics.today')}</div>
          <div className="text-2xl font-semibold text-[rgb(var(--color-text-900))]">{metrics.today}</div>
        </Card>
      </div>

      {/* Filters + Table */}
      <ListCard>
        <ListToolbarSurface>
          <ListFilterToolbar controller={list} />
        </ListToolbarSurface>

        <ListCardBody>
          <DataTable
            id="email-logs-table"
            columns={columns}
            {...list.table}
            onRowClick={(record) => setSelected(record)}
          />
        </ListCardBody>
      </ListCard>

      <Dialog
        id="email-log-detail"
        isOpen={Boolean(selected)}
        onClose={() => setSelected(null)}
        title={t('emailLogs.detail.title')}
        draggable={false}
        footer={(
          <div className="flex justify-end space-x-toolbar">
            <Button id="email-log-detail-close" variant="outline" onClick={() => setSelected(null)}>
              {t('emailLogs.close')}
            </Button>
          </div>
        )}
      >
        <DialogHeader>
          <div className="text-sm text-[rgb(var(--color-text-500))]">{selected?.subject || t('emailLogs.detail.noSubject')}</div>
        </DialogHeader>
        <DialogContent>
          {selected && (
            <div className="space-y-block">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-block">
                <div>
                  <div className="text-xs text-[rgb(var(--color-text-500))]">{t('emailLogs.detail.sentAt')}</div>
                  <div className="text-sm text-[rgb(var(--color-text-900))]">{formatSentAt(selected.sent_at, uiLocale)}</div>
                </div>
                <div>
                  <div className="text-xs text-[rgb(var(--color-text-500))]">{t('emailLogs.detail.status')}</div>
                  <div className="text-sm text-[rgb(var(--color-text-900))]">{selected.status}</div>
                </div>
                <div>
                  <div className="text-xs text-[rgb(var(--color-text-500))]">{t('emailLogs.detail.provider')}</div>
                  <div className="text-sm text-[rgb(var(--color-text-900))]">
                    {selected.provider_type} ({selected.provider_id})
                  </div>
                </div>
                <div>
                  <div className="text-xs text-[rgb(var(--color-text-500))]">{t('emailLogs.detail.messageId')}</div>
                  <div className="text-sm text-[rgb(var(--color-text-900))] break-all">
                    {selected.message_id || '—'}
                  </div>
                </div>
                <div className="md:col-span-2">
                  <div className="text-xs text-[rgb(var(--color-text-500))]">{t('emailLogs.detail.to')}</div>
                  <div className="text-sm text-[rgb(var(--color-text-900))] break-all">
                    {parseEmailList(selected.to_addresses).join(', ') || '—'}
                  </div>
                </div>
                <div className="md:col-span-2">
                  <div className="text-xs text-[rgb(var(--color-text-500))]">{t('emailLogs.detail.from')}</div>
                  <div className="text-sm text-[rgb(var(--color-text-900))] break-all">{selected.from_address}</div>
                </div>
                {selected.error_message && (
                  <div className="md:col-span-2">
                    <div className="text-xs text-[rgb(var(--color-text-500))]">{t('emailLogs.detail.error')}</div>
                    <div className="text-sm text-red-600 break-words">{selected.error_message}</div>
                  </div>
                )}
              </div>

              <div>
                <div className="text-xs text-[rgb(var(--color-text-500))] mb-label">{t('emailLogs.detail.metadata')}</div>
                <pre className="text-xs bg-gray-50 border border-gray-200 rounded-md p-tile overflow-auto max-h-72">
                  {JSON.stringify(selected.metadata ?? {}, null, 2)}
                </pre>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </ListPage>
  );
}
