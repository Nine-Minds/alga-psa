import type { Metadata } from 'next';
import Link from 'next/link';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { Button } from '@alga-psa/ui/components/Button';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { listMyServiceRequestSubmissionsAction } from './actions';
import { MyRequestsTable, type MyRequestsTableRow } from './MyRequestsTable';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.requestServices.myRequests.title', { defaultValue: 'My requests' }),
  };
}

export default async function MyServiceRequestsPage() {
  const [submissions, { t }] = await Promise.all([
    listMyServiceRequestSubmissionsAction(),
    getServerTranslation(undefined, 'client-portal/service-requests'),
  ]);

  const rows: MyRequestsTableRow[] = submissions.map((submission) => ({
    submission_id: submission.submission_id,
    request_name: submission.request_name,
    execution_status: submission.execution_status,
    submitted_at:
      submission.submitted_at instanceof Date
        ? submission.submitted_at.toISOString()
        : submission.submitted_at,
    updated_at:
      submission.updated_at instanceof Date
        ? submission.updated_at.toISOString()
        : submission.updated_at,
    created_ticket_id: submission.created_ticket_id,
    ticket_number: submission.ticket_number,
    ticket_status_name: submission.ticket_status_name,
    ticket_status_is_closed: submission.ticket_status_is_closed,
    ticket_updated_at: submission.ticket_updated_at instanceof Date
      ? submission.ticket_updated_at.toISOString()
      : submission.ticket_updated_at,
    can_view_ticket_link: submission.can_view_ticket_link,
  }));

  return (
    <ListPage edge="shell">
      <ListPageHeading
        title={t('myRequests.title')}
        actions={
          <Button id="my-requests-browse-services" variant="outline" asChild>
            <Link href="/client-portal/request-services">{t('myRequests.browseServices')}</Link>
          </Button>
        }
      />

      {rows.length === 0 ? (
        <p className="rounded border p-card text-sm text-[rgb(var(--color-text-600))]">
          {t('myRequests.empty')}
        </p>
      ) : (
        <MyRequestsTable
          rows={rows}
          labels={{
            request: t('myRequests.columns.request'),
            unnamedRequest: t('myRequests.unnamedRequest'),
            submitted: t('myRequests.columns.submitted'),
            status: t('myRequests.columns.status'),
            ticket: t('myRequests.columns.ticket', 'Ticket'),
            noTicket: t('myRequests.noTicket', 'No ticket'),
            details: t('myRequests.columns.details'),
            view: t('myRequests.view'),
            viewTicket: t('ticketReference.viewTicket'),
            unknownDate: t('myRequests.unknownDate'),
            lastUpdated: t('myRequests.columns.lastUpdated'),
            unknownTicketStatus: t('myRequests.unknownTicketStatus'),
            statuses: {
              pending: t('myRequests.statuses.pending'),
              succeeded: t('myRequests.statuses.succeeded'),
              failed: t('myRequests.statuses.failed'),
              cancelled: t('myRequests.statuses.cancelled'),
              awaiting_payment: t('myRequests.statuses.awaiting_payment'),
              unpaid: t('myRequests.statuses.unpaid'),
            },
          }}
        />
      )}
    </ListPage>
  );
}
