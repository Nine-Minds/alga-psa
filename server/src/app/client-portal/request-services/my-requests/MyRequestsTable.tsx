'use client';

import React, { useMemo, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Badge } from '@alga-psa/ui/components/Badge';
import type { ColumnDefinition } from '@alga-psa/types';
import { ServiceRequestTicketLink } from '../ServiceRequestTicketLink';
import { getRequestStatusPresentation, type ServiceRequestStatusLabels } from '../submissionStatusPresentation';
import { resolveRequestLastUpdated } from '../submissionLastUpdated';
import type { ServiceRequestSubmissionExecutionStatus } from '@alga-psa/shared/lib/serviceRequests/executionStatus';
import { useRequestDateTime } from './useRequestDateTime';

export interface MyRequestsTableRow {
  submission_id: string;
  request_name?: string;
  execution_status?: ServiceRequestSubmissionExecutionStatus;
  submitted_at?: string;
  updated_at?: string | null;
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
  statuses: ServiceRequestStatusLabels;
}

interface MyRequestsTableProps {
  rows: MyRequestsTableRow[];
  labels: MyRequestsTableLabels;
}

const subscribeToNothing = () => () => {};

export function MyRequestsTable({ rows, labels }: MyRequestsTableProps) {
  const formatDateTime = useRequestDateTime();
  const isClient = useSyncExternalStore(subscribeToNothing, () => true, () => false);
  const columns = useMemo<ColumnDefinition<MyRequestsTableRow>[]>(
    () => [
      {
        title: labels.request,
        dataIndex: 'request_name',
        kind: 'name',
        render: (_value, row) => row.request_name ?? labels.unnamedRequest,
      },
      {
        title: labels.submitted,
        dataIndex: 'submitted_at',
        kind: 'date',
        keep: 2,
        render: (value) => (isClient && typeof value === 'string' ? formatDateTime(value, labels.unknownDate) : null),
      },
      {
        title: labels.status,
        dataIndex: 'ticket_status_name',
        kind: 'status',
        keep: 1,
        sortable: false,
        render: (_value, row) => {
          const status = getRequestStatusPresentation(row, labels.statuses, labels.unknownTicketStatus);
          return status ? <Badge variant={status.tone}>{status.label}</Badge> : null;
        },
      },
      {
        title: labels.lastUpdated,
        dataIndex: 'ticket_updated_at',
        kind: 'date',
        sortable: false,
        render: (_value, row) => {
          if (!isClient) return null;
          const updatedAt = resolveRequestLastUpdated(row);
          return updatedAt ? formatDateTime(updatedAt, labels.unknownDate) : null;
        },
      },
      {
        title: labels.ticket,
        dataIndex: 'created_ticket_id',
        kind: 'identifier',
        keep: 3,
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
        kind: 'actions',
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
    [labels, formatDateTime, isClient]
  );

  return (
    <DataTable
      id="client-portal-my-requests-table"
      data={rows}
      columns={columns}
      pagination
      showPageSizeChoice
    />
  );
}
