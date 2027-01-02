import type { Metadata } from 'next';
import Link from 'next/link';
import { formatDate, getServerLocale, getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { SYSTEM_DATE_FORMAT } from '@alga-psa/core/i18n/countryDateFormat';
import { getDateFormatPreference } from '@alga-psa/clients/actions/countryActions';
import { CardColumns } from '@alga-psa/ui/components/CardColumns';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { listRequestServiceCatalogGroupsAction } from './actions';
import { readMyCatalogSubmissions } from './catalogSubmissionReads';
import { ServiceRequestTicketLink } from './ServiceRequestTicketLink';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.requestServices.title', { defaultValue: 'Request services' }),
  };
}
import { ServiceRequestCard } from './ServiceRequestCard';
import { MyRequestsTable, type MyRequestsTableRow } from './my-requests/MyRequestsTable';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';

interface ServiceRequestsPageProps {
  searchParams?: Promise<{
    submitted?: string;
  }>;
}

export default async function ServiceRequestsPage(props: ServiceRequestsPageProps) {
  const boundary = await enforceServerProductRoute({
    pathname: '/client-portal/request-services',
    scope: 'client-portal',
  });
  if (boundary) {
    return boundary;
  }

  const resolvedSearchParams = props.searchParams ? await props.searchParams : undefined;
  const submittedRequestId =
    typeof resolvedSearchParams?.submitted === 'string' ? resolvedSearchParams.submitted : null;

  // Fetching all submissions here keeps the page a single round-trip; the table
  // paginates client-side, which is fine for the small per-client volume.
  // The author's own confirmation wording is only looked up when a submit just landed here.
  const [groups, { recentSubmissions, successMessage }, { t }, { t: tPortal }] = await Promise.all([
    listRequestServiceCatalogGroupsAction(),
    readMyCatalogSubmissions(1000, submittedRequestId),
    getServerTranslation(undefined, 'client-portal/service-requests'),
    getServerTranslation(undefined, 'client-portal'),
  ]);

  // The banner is resolved from the signed-in client's own submissions (newest
  // first, so a just-submitted request is always present); nothing but the
  // submission id is read from the URL, and an id that is not one of the
  // caller's own submissions renders no banner.
  const submittedSummary = submittedRequestId
    ? recentSubmissions.find((submission) => submission.submission_id === submittedRequestId) ?? null
    : null;

  const submittedAt = submittedSummary?.submitted_at;
  const submittedRequestName = submittedSummary?.request_name ?? t('myRequests.unnamedRequest');
  // Locale and date pattern (a DB lookup) are only needed for a visible timestamp.
  const [locale, dateFormat] = submittedAt !== undefined
    ? await Promise.all([
        getServerLocale(),
        getDateFormatPreference().catch(() => SYSTEM_DATE_FORMAT),
      ])
    : [null, null];

  const rows: MyRequestsTableRow[] = recentSubmissions.map((submission) => ({
    submission_id: submission.submission_id,
    request_name: submission.request_name,
    execution_status: submission.execution_status,
    submitted_at:
      submission.submitted_at instanceof Date
        ? submission.submitted_at.toISOString()
        : submission.submitted_at,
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
        title={tPortal('nav.requestServices', { defaultValue: 'Service requests' })}
      />

      {/* Success banner: rendered after a redirect from the form-submit action. This is where
          a submit lands, so it is where the form's own success message has to be said. */}
      {submittedSummary && (() => {
        const executionStatus = submittedSummary.execution_status;
        const succeeded = executionStatus === 'succeeded';
        // Success is named explicitly: a status this page does not know is not one.
        // The author's custom success message and the "submitted" heading are only true of a
        // request that was processed. execution_error_summary is never shown to portal users.
        const banner =
          executionStatus === 'failed'
            ? { variant: 'warning' as const, title: t('submittedBanner.failedTitle'), body: t('submittedBanner.failedBody') }
            : executionStatus === 'pending'
              ? { variant: 'info' as const, title: t('submittedBanner.pendingTitle'), body: t('submittedBanner.pendingBody') }
              : executionStatus === 'cancelled'
                ? { variant: 'info' as const, title: t('submittedBanner.cancelledTitle'), body: t('submittedBanner.cancelledBody') }
                : executionStatus === 'awaiting_payment'
                  ? { variant: 'info' as const, title: t('submittedBanner.awaitingPaymentTitle'), body: t('submittedBanner.awaitingPaymentBody') }
                  : executionStatus === 'unpaid'
                    ? { variant: 'warning' as const, title: t('submittedBanner.unpaidTitle'), body: t('submittedBanner.unpaidBody') }
                    : succeeded
                      ? { variant: 'success' as const, title: t('detail.submitted'), body: null }
                      : { variant: 'info' as const, title: t('submittedBanner.pendingTitle'), body: t('submittedBanner.pendingBody') };
        return (
        <Alert variant={banner.variant} className="mb-block">
          <AlertTitle>{banner.title}</AlertTitle>
          <AlertDescription>
            {banner.body ? <p className="mb-label">{banner.body}</p> : null}
            {succeeded && successMessage ? (
              <p className="mb-label">{successMessage}</p>
            ) : null}
            {submittedAt !== undefined && locale && dateFormat ? (
              <p>
                {t('submittedBanner.summary', {
                  requestName: submittedRequestName,
                  date: formatDate(
                    new Date(submittedAt),
                    locale,
                    { dateStyle: 'medium', timeStyle: 'short' },
                    dateFormat
                  ),
                })}
              </p>
            ) : <p>{submittedRequestName}</p>}
            {submittedSummary.created_ticket_id && (submittedSummary.can_view_ticket_link || submittedSummary.ticket_number) && (
              <p>
                {t('ticketReference.label')}{' '}
                {submittedSummary.can_view_ticket_link ? (
                  <ServiceRequestTicketLink
                    ticketId={submittedSummary.created_ticket_id}
                    ticketNumber={submittedSummary.ticket_number}
                    labels={{ viewTicket: t('ticketReference.viewTicket') }}
                  />
                ) : <span>#{submittedSummary.ticket_number}</span>}
              </p>
            )}
          </AlertDescription>
        </Alert>
        );
      })()}

      {/* Submit a new request — catalog grid */}
      <section className="space-y-head">
        <div className="flex items-start justify-between gap-block">
          <div>
            <h2 className="text-lg font-semibold">
              {t('catalog.newRequestHeading', 'Submit a new request')}
            </h2>
            <p className="text-sm text-[rgb(var(--color-text-600))]">
              {t('catalog.description')}
            </p>
          </div>
          <Link
            id="request-services-my-requests-link"
            href="/client-portal/request-services/my-requests"
            className="shrink-0 text-sm text-[rgb(var(--color-primary-600))] hover:underline"
          >
            {t('catalog.myRequests')}
          </Link>
        </div>

        {groups.length === 0 ? (
          <div className="rounded border p-card text-sm text-[rgb(var(--color-text-600))]">
            {t('catalog.empty')}
          </div>
        ) : (
          <div className="space-y-block">
            {groups.map((group) => (
              <section key={group.category} className="space-y-head">
                <h3 className="text-base font-semibold">{group.category}</h3>
                <CardColumns>
                  {group.items.map((item) => (
                    <Link
                      key={item.definitionId}
                      id={`request-service-card-${item.definitionId}`}
                      href={`/client-portal/request-services/${item.definitionId}`}
                      className="block"
                    >
                      <ServiceRequestCard
                        title={item.title}
                        description={item.description}
                        icon={item.icon}
                        categoryLabel={group.category}
                        fallbackCategory={t('catalog.fallbackCategory')}
                        noDescription={t('catalog.noDescription')}
                      />
                    </Link>
                  ))}
                </CardColumns>
              </section>
            ))}
          </div>
        )}
      </section>

      {/* Your requests — full paginated table */}
      <section className="space-y-head pt-block">
        <h2 className="text-lg font-semibold">
          {t('myRequestsAll.title', 'Your requests')}
        </h2>
        {rows.length === 0 ? (
          <div className="rounded border p-card text-sm text-[rgb(var(--color-text-600))]">
            {t('myRequests.empty')}
          </div>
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
      </section>
    </ListPage>
  );
}
