'use client';

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition } from '@alga-psa/types';
import { ServiceRequestTicketLink } from '../ServiceRequestTicketLink';
import { getSubmissionStatusPresentation } from '../submissionStatusPresentation';

export interface MyRequestsTableRow {
  submission_id: string;
  request_name?: string;
  execution_status?: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  submitted_at?: string;
  created_ticket_id?: string | null;
  ticket_number?: string | null;
}

interface MyRequestsTableLabels {
  request: string;
  unnamedRequest: string;
  submitted: string;
  status: string;
  ticket: string;
  noTicket: string;
  details: string;
  view: string;
  /** Link text when a ticket exists but its number is unavailable. */
  viewTicket: string;
  unknownDate: string;
  statuses: {
    pending: string;
    succeeded: string;
    failed: string;
    cancelled: string;
  };
}

interface MyRequestsTableProps {
  rows: MyRequestsTableRow[];
  labels: MyRequestsTableLabels;
}

// Module scope has no hook to read the locale from, so it is passed in rather
// than omitted — omitting it silently means the browser's, not the app's.
function formatDateTime(value: string, locale: string, unknownLabel: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return unknownLabel;
  }
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function MyRequestsTable({ rows, labels }: MyRequestsTableProps) {
  const { locale } = useFormatters();
  // LEVERAGE: friction datatable-client-paging — re-derives page/size state + reset handler DataTable already owns internally
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const columns = useMemo<ColumnDefinition<MyRequestsTableRow>[]>(
    () => [
      {
        title: labels.request,
        dataIndex: 'request_name',
        render: (_value, row) => row.request_name ?? labels.unnamedRequest,
      },
      {
        title: labels.submitted,
        dataIndex: 'submitted_at',
        keep: 2,
        render: (value) => typeof value === 'string' ? formatDateTime(value, locale, labels.unknownDate) : null,
      },
      {
        title: labels.status,
        dataIndex: 'execution_status',
        keep: 1,
        render: (value) => {
          const status = getSubmissionStatusPresentation(value as MyRequestsTableRow['execution_status'], labels.statuses);
          return status ? <Badge variant={status.tone}>{status.label}</Badge> : null;
        },
      },
      {
        title: labels.ticket,
        dataIndex: 'created_ticket_id',
        keep: 3,
        sortable: false,
        render: (_value, row) => {
          if (row.created_ticket_id === undefined) return null;
          if (row.created_ticket_id === null) {
            return <span className="text-[rgb(var(--color-text-500))]">{labels.noTicket}</span>;
          }
          return (
            <ServiceRequestTicketLink
              ticketId={row.created_ticket_id}
              ticketNumber={row.ticket_number}
              labels={{ viewTicket: labels.viewTicket }}
            />
          );
        },
      },
      {
        title: labels.details,
        dataIndex: 'submission_id',
        keep: 'always',
        sortable: false,
        render: (_value, row) => (
          <Link
            href={`/client-portal/request-services/my-requests/${row.submission_id}`}
            className="text-[rgb(var(--color-primary-600))] hover:underline"
          >
            {labels.view}
          </Link>
        ),
      },
    ],
    [labels, locale]
  );

  return (
    <DataTable
      id="client-portal-my-requests-table"
      data={rows}
      columns={columns}
      pagination
      currentPage={currentPage}
      onPageChange={setCurrentPage}
      pageSize={pageSize}
      onItemsPerPageChange={(size) => {
        setPageSize(size);
        setCurrentPage(1);
      }}
    />
  );
}
