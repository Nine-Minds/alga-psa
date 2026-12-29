'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Card } from '@alga-psa/ui/components/Card';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Input } from '@alga-psa/ui/components/Input';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Label } from '@alga-psa/ui/components/Label';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent, DialogHeader } from '@alga-psa/ui/components/Dialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { LOCALE_CONFIG } from '@alga-psa/core/i18n/config';
import {
  getEmailLogMetrics,
  getEmailLogs,
  type EmailLogFilters,
  type EmailLogMetrics,
  type EmailSendingLogListRecord
} from '@alga-psa/email/actions';
import type { ColumnDefinition } from '@alga-psa/types';

type EmailLogsClientProps = {
  title: React.ReactNode;
  initialMetrics?: EmailLogMetrics;
  initialLogs?: {
    data: EmailSendingLogListRecord[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  };
};

const EMPTY_METRICS: EmailLogMetrics = {
  total: 0,
  failed: 0,
  today: 0,
  failedRate: 0,
};

const EMPTY_LOGS: NonNullable<EmailLogsClientProps['initialLogs']> = {
  data: [],
  total: 0,
  page: 1,
  pageSize: 50,
  totalPages: 0,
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
  const seedLogs = initialLogs ?? EMPTY_LOGS;
  const [metrics, setMetrics] = useState<EmailLogMetrics>(initialMetrics ?? EMPTY_METRICS);
  const [logs, setLogs] = useState(seedLogs.data);
  const [total, setTotal] = useState(seedLogs.total);
  const [page, setPage] = useState(seedLogs.page);
  const [pageSize, setPageSize] = useState(seedLogs.pageSize);
  const [sortBy, setSortBy] = useState<NonNullable<EmailLogFilters['sortBy']>>('sent_at');
  const [sortDirection, setSortDirection] = useState<NonNullable<EmailLogFilters['sortDirection']>>('desc');

  // LEVERAGE: pattern datatable-filter-paging — server variant: filter state + debounced text filters + reset-page-to-1 on every filter/sort change + fetch state machine, re-implemented per table; no list-controller layer
  const [status, setStatus] = useState<string>('');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [recipientEmail, setRecipientEmail] = useState<string>('');
  const [ticketNumber, setTicketNumber] = useState<string>('');
  const [debouncedRecipient, setDebouncedRecipient] = useState<string>('');
  const [debouncedTicket, setDebouncedTicket] = useState<string>('');
  const [refreshKey, setRefreshKey] = useState(0);

  const [isLoading, setIsLoading] = useState(false);
  const [selected, setSelected] = useState<EmailSendingLogListRecord | null>(null);
  const skipInitialFetchRef = useRef(Boolean(initialLogs));
  const requestSequenceRef = useRef(0);

  const fetchMetrics = useCallback(async () => {
    const result = await getEmailLogMetrics();
    setMetrics(result);
  }, []);

  // Debounce text-based filters to avoid spamming server actions.
  useEffect(() => {
    const timer = setTimeout(() => {
      if (recipientEmail !== debouncedRecipient || ticketNumber !== debouncedTicket) {
        setDebouncedRecipient(recipientEmail);
        setDebouncedTicket(ticketNumber);
        setPage(1);
      }
    }, 300);

    return () => clearTimeout(timer);
  }, [recipientEmail, ticketNumber, debouncedRecipient, debouncedTicket]);

  useEffect(() => {
    if (skipInitialFetchRef.current) {
      skipInitialFetchRef.current = false;
      return;
    }

    const requestSequence = ++requestSequenceRef.current;

    const fetchLogs = async () => {
      setIsLoading(true);
      try {
        const result = await getEmailLogs({
          page,
          pageSize,
          sortBy,
          sortDirection,
          startDate: startDate || undefined,
          endDate: endDate || undefined,
          status: status ? (status as any) : undefined,
          recipientEmail: debouncedRecipient || undefined,
          ticketNumber: debouncedTicket || undefined,
        });

        if (requestSequence !== requestSequenceRef.current) return;

        setLogs(result.data);
        setTotal(result.total);
      } finally {
        if (requestSequence === requestSequenceRef.current) {
          setIsLoading(false);
        }
      }
    };

    void fetchLogs();
  }, [
    page,
    pageSize,
    sortBy,
    sortDirection,
    status,
    startDate,
    endDate,
    debouncedRecipient,
    debouncedTicket,
    refreshKey,
  ]);

  useEffect(() => {
    if (initialMetrics) return;
    void fetchMetrics();
  }, [initialMetrics, fetchMetrics]);

  const columns: ColumnDefinition<EmailSendingLogListRecord>[] = useMemo(() => {
    return [
      {
        title: t('emailLogs.table.time'),
        dataIndex: 'sent_at',
        render: (value) => formatSentAt(value, uiLocale),
      },
      {
        title: t('emailLogs.table.ticket'),
        dataIndex: 'ticket_number',
        keep: 4,
        render: (value) => String(value || '—'),
      },
      {
        title: t('emailLogs.table.recipient'),
        dataIndex: 'to_addresses',
        keep: 1,
        render: (value) => {
          const list = parseEmailList(value);
          return list[0] || '—';
        },
      },
      {
        title: t('emailLogs.table.subject'),
        dataIndex: 'subject',
        keep: 3,
        render: (value) => String(value || '—'),
      },
      {
        title: t('emailLogs.table.status'),
        dataIndex: 'status',
        keep: 2,
        render: (value) => {
          const v = String(value || '').toLowerCase();
          const isFailed = v === 'failed';
          const dotClass = isFailed ? 'bg-red-500' : 'bg-emerald-500';
          const label = v ? v : '—';
          return (
            <span className="inline-flex items-center gap-2">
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
        summary={isLoading ? t('emailLogs.loading') : t('emailLogs.results', { count: total })}
        actions={
          <Button
            id="email-logs-refresh"
            variant="outline"
            onClick={() => {
              setRefreshKey((key) => key + 1);
              void fetchMetrics();
            }}
            disabled={isLoading}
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
          <div className="grid grid-cols-1 md:grid-cols-5 gap-x-toolbar gap-y-head">
            <div>
              <Label className="block mb-label" htmlFor="email-logs-filter-start-date">{t('emailLogs.filters.startDate')}</Label>
              <DatePicker
                id="email-logs-filter-start-date"
                label={t('emailLogs.filters.startDate')}
                placeholder={t('emailLogs.filters.startDate')}
                clearable
                className="w-full"
                value={dateFromString(startDate)}
                onChange={(date) => {
                  setStartDate(dateToString(date));
                  setPage(1);
                }}
              />
            </div>
            <div>
              <Label className="block mb-label" htmlFor="email-logs-filter-end-date">{t('emailLogs.filters.endDate')}</Label>
              <DatePicker
                id="email-logs-filter-end-date"
                label={t('emailLogs.filters.endDate')}
                placeholder={t('emailLogs.filters.endDate')}
                clearable
                className="w-full"
                value={dateFromString(endDate)}
                onChange={(date) => {
                  setEndDate(dateToString(date));
                  setPage(1);
                }}
              />
            </div>
            <div>
              <label
                htmlFor="email-logs-filter-status"
                className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label"
              >
                {t('emailLogs.filters.status')}
              </label>
              <select
                id="email-logs-filter-status"
                className="w-full h-control rounded-md border border-[rgb(var(--color-border-400))] bg-white px-3 text-sm"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">{t('emailLogs.filters.statusOptions.all')}</option>
                <option value="sent">{t('emailLogs.filters.statusOptions.sent')}</option>
                <option value="failed">{t('emailLogs.filters.statusOptions.failed')}</option>
              </select>
            </div>
            <Input
              id="email-logs-filter-recipient"
              type="text"
              label={t('emailLogs.filters.recipient')}
              placeholder={t('emailLogs.filters.recipientPlaceholder')}
              value={recipientEmail}
              onChange={(e) => setRecipientEmail(e.target.value)}
            />
            <Input
              id="email-logs-filter-ticket"
              type="text"
              label={t('emailLogs.filters.ticket')}
              placeholder={t('emailLogs.filters.ticketPlaceholder')}
              value={ticketNumber}
              onChange={(e) => setTicketNumber(e.target.value)}
            />
          </div>
        </ListToolbarSurface>

        <ListCardBody>
          <DataTable
            id="email-logs-table"
            data={logs}
            columns={columns}
            currentPage={page}
            pageSize={pageSize}
            totalItems={total}
            onPageChange={(nextPage) => setPage(nextPage)}
            onItemsPerPageChange={(nextSize) => {
              setPageSize(nextSize);
              setPage(1);
            }}
            manualSorting
            sortBy={sortBy}
            sortDirection={sortDirection}
            onSortChange={(nextSortBy, nextDirection) => {
              setSortBy(nextSortBy as any);
              setSortDirection(nextDirection);
              setPage(1);
            }}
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
          <div className="flex justify-end space-x-2">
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
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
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
                <div className="text-xs text-[rgb(var(--color-text-500))] mb-1">{t('emailLogs.detail.metadata')}</div>
                <pre className="text-xs bg-gray-50 border border-gray-200 rounded-md p-3 overflow-auto max-h-72">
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
