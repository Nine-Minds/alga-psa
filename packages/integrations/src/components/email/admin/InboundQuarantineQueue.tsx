'use client';

/**
 * MSP queue of quarantined inbound email (admin-only; actions enforce
 * ticket_settings:update). Lists inbound_email_quarantine rows with filters and
 * a Dismiss action. Uses the standard DataTable / CustomSelect / Badge / Button.
 * Rows carry no message bodies; the matched ticket renders as its NUMBER, never
 * a raw id.
 */

import React, { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import toast from 'react-hot-toast';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { linkFilter, selectFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import type { ColumnDefinition } from '@alga-psa/types';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  QUARANTINE_REASONS,
  QUARANTINE_STATUSES,
} from '@alga-psa/shared/services/email/inboundQuarantineConstants';
import {
  dismissInboundQuarantine,
  listInboundQuarantine,
  type InboundQuarantineListResult,
  type InboundQuarantineRow,
} from '../../../actions/email-actions/inboundQuarantineActions';

const DEFAULT_PAGE_SIZE = 25;

// Conversation reasons stay out of the filter until the feature rolls out.
const FILTER_REASONS = QUARANTINE_REASONS.filter(
  (value) => value !== 'reply_to_named_conversation' && value !== 'conversation_reply_unserved',
);

export function InboundQuarantineQueue() {
  const { t } = useTranslation('msp/email-providers');
  const { formatDate } = useFormatters();
  const [mailboxes, setMailboxes] = useState<InboundQuarantineListResult['mailboxes']>([]);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const reasonLabel = useCallback(
    (value: string) => t(`quarantine.reasons.${value}`, { defaultValue: value }),
    [t]
  );

  const list = useListController({
    id: 'inbound-quarantine',
    filters: [
      selectFilter({
        key: 'mailbox',
        name: t('quarantine.filters.mailbox', { defaultValue: 'Mailbox' }),
        options: [
          { value: 'all', label: t('quarantine.filters.allMailboxes', { defaultValue: 'All mailboxes' }) },
          ...mailboxes.map((m) => ({ value: m.providerId, label: m.mailbox || m.providerId })),
        ],
        all: 'all',
        optionsLoadLater: true,
      }),
      selectFilter({
        key: 'reason',
        name: t('quarantine.filters.reason', { defaultValue: 'Reason' }),
        options: [
          { value: 'all', label: t('quarantine.filters.allReasons', { defaultValue: 'All reasons' }) },
          ...FILTER_REASONS.map((value) => ({ value, label: reasonLabel(value) })),
        ],
        all: 'all',
      }),
      selectFilter({
        key: 'status',
        name: t('quarantine.filters.status', { defaultValue: 'Status' }),
        options: [
          { value: 'all', label: t('quarantine.filters.allStatuses', { defaultValue: 'All statuses' }) },
          ...QUARANTINE_STATUSES.map((value) => ({ value, label: t(`quarantine.status.${value}`, { defaultValue: value }) })),
        ],
        defaultValue: 'open',
      }),
      // The ticket banner and the notifications link here with `?ticketId=`.
      linkFilter({ key: 'ticketId', text: t('quarantine.filters.ticket', { defaultValue: 'Filtered to one ticket' }) }),
    ],
    pageSize: DEFAULT_PAGE_SIZE,
    fetch: async ({ values, page, pageSize }, { signal }) => {
      try {
        const result = await listInboundQuarantine({
          providerId: values.mailbox === 'all' ? undefined : values.mailbox,
          reason: values.reason === 'all' ? undefined : values.reason,
          status: values.status === 'all' ? undefined : values.status,
          ticketId: values.ticketId || undefined,
          page,
          pageSize,
        });
        if (isActionPermissionError(result) || isActionMessageError(result)) throw result;
        if (!signal.aborted) {
          setMailboxes(result.mailboxes);
          setError(null);
        }
        return result;
      } catch (err) {
        if (!signal.aborted) {
          setError(getErrorMessage(err) || t('quarantine.loadError', { defaultValue: 'Failed to load quarantined email' }));
        }
        return { rows: [], total: 0 };
      }
    },
  });
  const { refresh } = list;

  const dismiss = useCallback(async (row: InboundQuarantineRow) => {
    setBusyId(row.id);
    try {
      const result = await dismissInboundQuarantine(row.id);
      if (isActionPermissionError(result) || isActionMessageError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('quarantine.dismissed', { defaultValue: 'Entry dismissed' }));
      refresh();
    } catch (err) {
      toast.error(getErrorMessage(err) || t('quarantine.dismissError', { defaultValue: 'Failed to dismiss entry' }));
    } finally {
      setBusyId(null);
    }
  }, [refresh, t]);

  // The minimum widths keep all eight columns on screen in a 1440 px window.
  const columns = useMemo((): ColumnDefinition<InboundQuarantineRow>[] => [
    { title: t('quarantine.columns.mailbox', { defaultValue: 'Mailbox' }), dataIndex: 'mailbox', keep: 5, sortable: false, width: '180px', minWidth: '130px' },
    { title: t('quarantine.columns.sender', { defaultValue: 'Sender' }), dataIndex: 'sender', keep: 1, sortable: false, width: '190px', minWidth: '140px' },
    {
      title: t('quarantine.columns.subject', { defaultValue: 'Subject' }),
      dataIndex: 'subject',
      keep: 'always',
      sortable: false,
      width: '220px',
      minWidth: '150px',
      render: (value: string) => value || t('quarantine.noSubject', { defaultValue: '(no subject)' }),
    },
    {
      title: t('quarantine.columns.reason', { defaultValue: 'Reason' }),
      dataIndex: 'reason',
      keep: 2,
      sortable: false,
      width: '220px',
      minWidth: '150px',
      render: (value: string) => <Badge variant="warning">{reasonLabel(value)}</Badge>,
    },
    {
      title: t('quarantine.columns.ticket', { defaultValue: 'Ticket' }),
      dataIndex: 'ticketNumber',
      keep: 6,
      sortable: false,
      width: '100px',
      minWidth: '90px',
      render: (_value: unknown, row: InboundQuarantineRow) => row.ticketId && row.ticketNumber
        ? <Link href={`/msp/tickets/${row.ticketId}`} className="text-[rgb(var(--color-primary-600))] hover:underline">{row.ticketNumber}</Link>
        : <span>—</span>,
    },
    {
      title: t('quarantine.columns.received', { defaultValue: 'Received' }),
      dataIndex: 'receivedAt',
      keep: 3,
      sortable: false,
      width: '180px',
      minWidth: '175px',
      render: (value: string) => formatDate(value, { dateStyle: 'medium', timeStyle: 'short' }),
    },
    {
      title: t('quarantine.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'status',
      keep: 4,
      sortable: false,
      width: '110px',
      minWidth: '100px',
      render: (value: string) => (
        <Badge variant={value === 'open' ? 'error' : 'secondary'}>{t(`quarantine.status.${value}`, { defaultValue: value })}</Badge>
      ),
    },
    {
      title: t('quarantine.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'id',
      keep: 'always',
      sortable: false,
      width: '130px',
      minWidth: '120px',
      render: (_value: unknown, row: InboundQuarantineRow) => row.status === 'open' ? (
        <Button
          id={`inbound-quarantine-dismiss-${row.id}`}
          variant="outline"
          size="sm"
          disabled={busyId === row.id}
          onClick={() => void dismiss(row)}
        >
          {t('quarantine.dismiss', { defaultValue: 'Dismiss' })}
        </Button>
      ) : null,
    },
  ], [busyId, dismiss, formatDate, reasonLabel, t]);

  return (
    <SettingsSection
      id="inbound-quarantine-queue"
      wide
      title={t('quarantine.title', { defaultValue: 'Quarantined inbound email' })}
      description={t('quarantine.description', {
        defaultValue: 'Inbound messages that were refused instead of being added to a ticket. Review them and dismiss what you have handled.',
      })}
    >
      <ListFilterToolbar controller={list} />

      {error ? (
        <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
      ) : null}

      <DataTable
        id="inbound-quarantine-table"
        columns={columns}
        pagination
        {...list.table}
      />
      {!list.loading && !error && list.rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t('quarantine.empty', { defaultValue: 'No quarantined email match these filters.' })}
        </p>
      ) : null}
    </SettingsSection>
  );
}

export default InboundQuarantineQueue;

