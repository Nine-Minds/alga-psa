'use client';

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Badge } from '@alga-psa/ui/components/Badge';
import type { ColumnDefinition } from '@alga-psa/types';
import { ServiceRequestTicketLink } from '../ServiceRequestTicketLink';
import { getRequestStatusPresentation } from '../submissionStatusPresentation';
import { useRequestDateTime } from './useRequestDateTime';

export interface MyRequestsTableRow {
  submission_id: string;
  request_name?: string;
  execution_status?: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  submitted_at?: string;
  created_ticket_id?: string | null;
  ticket_number?: string | null;
  ticket_status_name?: string | null;
  ticket_status_is_closed?: boolean | null;
  ticket_updated_at?: string | null;
  can_view_ticket_link?: boolean;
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
  lastUpdated: string;
  unknownTicketStatus: string;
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

export function MyRequestsTable({ rows, labels }: MyRequestsTableProps) {
  const formatDateTime = useRequestDateTime();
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
        render: (value) => typeof value === 'string' ? formatDateTime(value, labels.unknownDate) : null,
      },
      {
        title: labels.status,
        dataIndex: 'ticket_status_name',
        sortable: false,
        render: (_value, row) => {
          const status = getRequestStatusPresentation(row, labels.statuses, labels.unknownTicketStatus);
          return status ? <Badge variant={status.tone}>{status.label}</Badge> : null;
        },
      },
      {
        title: labels.lastUpdated,
        dataIndex: 'ticket_updated_at',
        sortable: false,
        render: (_value, row) => {
          const updatedAt = row.ticket_updated_at ?? row.submitted_at;
          return updatedAt ? formatDateTime(updatedAt, labels.unknownDate) : null;
        },
      },
      {
        title: labels.ticket,
        dataIndex: 'created_ticket_id',
        sortable: false,
        render: (_value, row) => {
          if (row.created_ticket_id === undefined) return null;
          if (row.created_ticket_id === null) {
            return <span className="text-[rgb(var(--color-text-500))]">{labels.noTicket}</span>;
          }
          if (!row.can_view_ticket_link) return row.ticket_number ? <span>#{row.ticket_number}</span> : null;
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
    [labels, formatDateTime]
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
