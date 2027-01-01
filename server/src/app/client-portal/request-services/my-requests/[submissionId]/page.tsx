import type { Metadata } from 'next';
import React from 'react';
import { notFound } from 'next/navigation';
import { formatDate, getServerLocale, getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import type { SupportedLocale } from '@alga-psa/core/i18n/config';
import { SYSTEM_DATE_FORMAT, type CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import { getDateFormatPreference } from '@alga-psa/clients/actions/countryActions';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Badge } from '@alga-psa/ui/components/Badge';
import { getMyServiceRequestSubmissionDetailAction } from '../actions';
import { ServiceRequestTicketLink } from '../../ServiceRequestTicketLink';
import { getSubmissionStatusPresentation } from '../../submissionStatusPresentation';
import { SubmissionAnswerList } from '../../../../../components/service-requests/SubmissionAnswerList';
import { RecordHeading, RecordPage } from '@alga-psa/ui/components/RecordPage';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.requestServices.myRequests.detail.title', { defaultValue: 'Request details' }),
  };
}

interface MyRequestDetailPageProps {
  params: Promise<{
    submissionId: string;
  }>;
}

// Module scope has no hook to read the locale or the country pattern from, so
// both are passed in rather than omitted — omitting them silently means the
// browser's language and the language's own digit order.
function formatDateTime(
  value: Date | string,
  locale: SupportedLocale,
  dateFormat: CountryDateFormat,
  unknownLabel: string,
): string {
  const date = typeof value === 'string' ? new Date(value) : value;
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return unknownLabel;
  }
  return formatDate(date, locale, { dateStyle: 'medium', timeStyle: 'short' }, dateFormat);
}

export default async function MyRequestDetailPage(props: MyRequestDetailPageProps) {
  const { submissionId } = await props.params;
  const [submission, { t }, { t: tCommon }, locale, dateFormat] = await Promise.all([
    getMyServiceRequestSubmissionDetailAction(submissionId),
    getServerTranslation(undefined, 'client-portal/service-requests'),
    getServerTranslation(undefined, 'common'),
    getServerLocale(),
    getDateFormatPreference().catch(() => SYSTEM_DATE_FORMAT),
  ]);

  if (!submission) {
    notFound();
  }

  const unknownLabel = t('myRequests.unknownDate');
  const status = getSubmissionStatusPresentation(submission.execution_status, {
    pending: t('myRequests.statuses.pending'),
    succeeded: t('myRequests.statuses.succeeded'),
    failed: t('myRequests.statuses.failed'),
    cancelled: t('myRequests.statuses.cancelled'),
    awaiting_payment: t('myRequests.statuses.awaiting_payment'),
    unpaid: t('myRequests.statuses.unpaid'),
  });
  // What an unfinished order means for the customer; the badge alone does not say.
  const paymentNote = submission.execution_status === 'awaiting_payment'
    ? t('submittedBanner.awaitingPaymentBody')
    : submission.execution_status === 'unpaid'
      ? t('submittedBanner.unpaidBody')
      : null;
  const unnamedAttachmentLabel = t('submissionDetail.unnamedAttachment');
  // Answers read back in the client's own language, the way the ticket this request created
  // already renders them: a checked box is "Ja" in German, not "Yes".
  const answerFormat = {
    locale,
    yes: tCommon('yes', { defaultValue: 'Yes' }),
    no: tCommon('no', { defaultValue: 'No' }),
    // A lookup answer is an id; the server resolved its name, and one that no longer resolves says so.
    referenceLabels: submission.lookup_labels,
    unresolved: t('submissionDetail.lookupUnavailable'),
  };

  return (
    <RecordPage edge="shell">
      <RecordHeading
        back={<BackNav href="/client-portal/request-services/my-requests" backTo="myRequests" />}
        title={submission.request_name ?? t('myRequests.unnamedRequest')}
        badges={status ? <Badge variant={status.tone}>{status.label}</Badge> : undefined}
      />

      <div className="space-y-block">
      <section className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-card">
        <h2 className="text-base font-semibold mb-head">{t('submissionDetail.statusSection')}</h2>
        {submission.submitted_at !== undefined && (
          <p className="text-sm">
            {t('submissionDetail.submittedAt', {
              date: formatDateTime(submission.submitted_at, locale, dateFormat, unknownLabel),
            })}
          </p>
        )}
        {status && (
          <p className="text-sm">
            <Badge variant={status.tone}>{status.label}</Badge>
          </p>
        )}
        {paymentNote && <p className="text-sm">{paymentNote}</p>}
        {submission.created_ticket_id && (
          <p className="text-sm">
            {t('ticketReference.label')}{' '}
            <ServiceRequestTicketLink
              ticketId={submission.created_ticket_id}
              ticketNumber={submission.ticket_number}
              labels={{ viewTicket: t('ticketReference.viewTicket') }}
            />
          </p>
        )}
      </section>

      <section className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-card">
        <h2 className="text-base font-semibold mb-head">{t('submissionDetail.submittedAnswersTitle')}</h2>
        <SubmissionAnswerList
          formSchemaSnapshot={submission.form_schema_snapshot}
          answerFieldsWithoutSnapshot={submission.answer_fields_without_snapshot}
          payload={submission.submitted_payload}
          withheldAnswerKeys={submission.withheld_answer_keys}
          attachments={submission.attachments}
          format={answerFormat}
          labels={{ noResponse: t('submissionDetail.noResponse'), unnamedAttachment: unnamedAttachmentLabel }}
        />
      </section>

      {submission.attachments !== undefined && (
        <section className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-card">
          <h2 className="text-base font-semibold mb-title">{t('submissionDetail.attachmentsTitle')}</h2>
          {submission.attachments.length === 0 ? (
            <p className="text-sm text-[rgb(var(--color-text-600))]">{t('submissionDetail.noAttachments')}</p>
          ) : (
            <ul className="space-y-board-card">
              {submission.attachments.map((attachment) => (
                <li key={attachment.submission_attachment_id} className="rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-2">
                  <p className="text-sm font-medium">{attachment.file_name ?? unnamedAttachmentLabel}</p>
                  {attachment.mime_type && (
                    <p className="text-xs text-[rgb(var(--color-text-600))]">
                      {t('submissionDetail.fileTypeLabel', { mime: attachment.mime_type })}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {submission.audit_events && (
        <section className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-card">
          <h2 className="text-base font-semibold mb-title">{t('submissionDetail.historyTitle')}</h2>
          {submission.audit_events.length === 0 ? (
            <p className="text-sm text-[rgb(var(--color-text-600))]">{t('submissionDetail.historyEmpty')}</p>
          ) : (
            <ol className="space-y-board-card">
              {submission.audit_events.map((event) => (
                <li key={event.audit_id} className="rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-2">
                  <p className="text-sm font-medium">
                    {t(`submissionDetail.historyOperations.${event.operation}`)}
                  </p>
                  {(event.timestamp !== undefined || event.actor_name) && (
                    <p className="text-xs text-[rgb(var(--color-text-600))]">
                      {event.timestamp !== undefined && formatDateTime(event.timestamp, locale, dateFormat, unknownLabel)}
                      {event.timestamp !== undefined && event.actor_name && ' · '}
                      {event.actor_name && t('submissionDetail.historyActor', { actor: event.actor_name })}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
      </div>
    </RecordPage>
  );
}
