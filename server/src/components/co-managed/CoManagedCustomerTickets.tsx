'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition } from '@alga-psa/types';
import { listCoManagedCustomerTicketsAction } from '@/lib/actions/coManagedWorkActions';

type Page = Awaited<ReturnType<typeof listCoManagedCustomerTicketsAction>>;
type Row = Page['rows'][number];
const PAGE_SIZE = 25;

/** Display text of a summary field; redacted or empty fields are simply absent. */
const display = (value: unknown): string | null =>
  typeof value === 'string' || typeof value === 'number' ? String(value)
    : value && typeof value === 'object' && 'name' in value ? ((value as { name: string | null }).name ?? null) : null;

/**
 * Customer Tickets: every ticket customers have shared with this MSP that the
 * signed-in technician may read right now (customer grant, staff assignment, home
 * permission and relationship state are all re-checked server-side on each load).
 */
export default function CoManagedCustomerTickets() {
  const { t } = useTranslation('msp/licensing');
  const { formatDate } = useFormatters();
  // Cursor stack: the last entry is the cursor of the page on screen (undefined = first page).
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const [result, setResult] = useState<Page | null>(null);
  const [error, setError] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    const current = ++generation.current;
    void listCoManagedCustomerTicketsAction({ cursor, pageSize: PAGE_SIZE }).then(
      next => { if (generation.current === current) { setResult(next); setError(false); } },
      () => { if (generation.current === current) { setResult(null); setError(true); } });
    return () => { generation.current += 1; };
  }, [cursor]);

  const hrefFor = (row: Row) => `/msp/co-management/customer-tickets/${encodeURIComponent(row.resource.relationshipId)}/${encodeURIComponent(row.resource.id)}`;
  const dash = (value: string | null) => value ?? '—';
  const columns: ColumnDefinition<Row>[] = [
    { title: t('coManaged.customerTickets.number', { defaultValue: 'Ticket' }), dataIndex: 'fields', kind: 'identifier', id: 'ticket_number', sortable: false,
      render: (_v, row) => <Link id={`co-managed-customer-ticket-${row.resource.id}`} href={hrefFor(row)}
        className="font-semibold text-[rgb(var(--color-primary-700))] hover:underline">{dash(display(row.fields.ticket_number))}</Link> },
    { title: t('coManaged.customerTickets.titleColumn', { defaultValue: 'Title' }), dataIndex: 'fields', kind: 'name', keep: 1, id: 'title', sortable: false,
      render: (_v, row) => dash(display(row.fields.title)) },
    { title: t('coManaged.customerTickets.customer', { defaultValue: 'Customer' }), dataIndex: 'customerName', kind: 'text', keep: 3, sortable: false,
      render: (_v, row) => dash(row.customerName || null) },
    { title: t('coManaged.customerTickets.board', { defaultValue: 'Board' }), dataIndex: 'fields', kind: 'text', keep: 6, id: 'board', sortable: false,
      render: (_v, row) => dash(display(row.fields.board)) },
    { title: t('coManaged.customerTickets.status', { defaultValue: 'Status' }), dataIndex: 'fields', kind: 'status', keep: 2, id: 'status', sortable: false,
      render: (_v, row) => dash(display(row.fields.status)) },
    { title: t('coManaged.customerTickets.priority', { defaultValue: 'Priority' }), dataIndex: 'fields', kind: 'status', keep: 4, id: 'priority', sortable: false,
      render: (_v, row) => dash(display(row.fields.priority)) },
    { title: t('coManaged.customerTickets.entered', { defaultValue: 'Entered' }), dataIndex: 'fields', kind: 'date', keep: 5, id: 'entered_at', sortable: false,
      render: (_v, row) => { const entered = display(row.fields.entered_at); return entered ? formatDate(new Date(entered), { dateStyle: 'medium' }) : '—'; } },
  ];

  return <ListPage id="co-managed-customer-tickets">
    <ListPageHeading
      title={t('coManaged.customerTickets.heading', { defaultValue: 'Customer tickets' })}
      subtitle={t('coManaged.customerTickets.description', { defaultValue: 'Tickets your co-managed customers have shared with you.' })}
    />
    <div className="space-y-block">
      {error && <Alert variant="destructive"><AlertDescription id="co-managed-customer-tickets-error">
        {t('coManaged.customerTickets.loadError', { defaultValue: 'Could not load customer tickets.' })}</AlertDescription></Alert>}
      {!result && !error && <p role="status">{t('coManaged.loading')}</p>}
      {result && result.rows.length === 0 && <p id="co-managed-customer-tickets-empty">
        {t('coManaged.customerTickets.empty', { defaultValue: 'No customer tickets are shared with you right now.' })}</p>}
      {result && result.rows.length > 0 && <>
        <DataTable id="co-managed-customer-tickets-table" data={result.rows} columns={columns} pagination={false} />
        <div className="flex items-center gap-toolbar">
          <Button id="co-managed-customer-tickets-previous" variant="outline" size="sm" disabled={cursors.length === 1} onClick={() => setCursors(stack => stack.slice(0, -1))}>
            {t('coManaged.customerTickets.previous', { defaultValue: 'Previous' })}</Button>
          <Button id="co-managed-customer-tickets-next" variant="outline" size="sm" disabled={!result.hasMore || !result.nextCursor} onClick={() => setCursors(stack => [...stack, result.nextCursor!])}>
            {t('coManaged.customerTickets.next', { defaultValue: 'Next' })}</Button>
        </div>
      </>}
    </div>
  </ListPage>;
}
