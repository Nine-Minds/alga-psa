'use client';

import { useMemo } from 'react';

import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import type { SurveyResponseListItem } from '@alga-psa/types';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

type ResponseDetailModalProps = {
  response: SurveyResponseListItem | null;
  isOpen: boolean;
  onClose: () => void;
};

export default function ResponseDetailModal({
  response,
  isOpen,
  onClose,
}: ResponseDetailModalProps) {
  const { t } = useTranslation('msp/surveys');
  const { formatDate } = useFormatters();

  const metadata = useMemo(() => {
    if (!response) {
      return null;
    }

    return [
      {
        label: t('responses.detail.labels.submittedAt', { defaultValue: 'Submitted at' }),
        value: formatDate(response.submittedAt, { dateStyle: 'medium', timeStyle: 'short' }),
      },
      {
        label: t('responses.detail.labels.client', { defaultValue: 'Client' }),
        value: response.clientName ?? t('responses.detail.fallbacks.unknown', { defaultValue: 'Unknown' }),
      },
      {
        label: t('responses.detail.labels.contact', { defaultValue: 'Contact' }),
        value: response.contactName ?? t('responses.detail.fallbacks.none', { defaultValue: '-' }),
      },
      {
        label: t('responses.detail.labels.technician', { defaultValue: 'Technician' }),
        value: response.technicianName ?? t('responses.detail.fallbacks.unassigned', { defaultValue: 'Unassigned' }),
      },
      response.projectId
        ? { label: t('responses.detail.labels.project', { defaultValue: 'Project' }), value: response.projectNumber ?? response.projectId }
        : { label: t('responses.detail.labels.ticket', { defaultValue: 'Ticket' }), value: response.ticketNumber ?? response.ticketId },
      { label: t('responses.detail.labels.rating', { defaultValue: 'Rating' }), value: `${response.rating} ★` },
    ];
  }, [formatDate, response, t]);

  return (
    <Dialog
      id="survey-response-detail-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('responses.detail.title', { defaultValue: 'Survey response detail' })}
      className="max-w-xl"
      hideCloseButton={false}
    >
      <DialogContent className="space-y-block">
        {!response ? (
          <div className="text-sm text-muted-foreground">
            {t('responses.detail.empty', { defaultValue: 'No response selected.' })}
          </div>
        ) : (
          <>
            <div className="space-y-fact">
              {metadata?.map((item) => (
                <div key={item.label} className="flex text-sm">
                  <span className="w-32 font-medium text-gray-700">{item.label}</span>
                  <span className="text-gray-900">{item.value}</span>
                </div>
              ))}
            </div>
            <div className="rounded-lg bg-muted p-tile">
              <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t('responses.detail.labels.comment', { defaultValue: 'Comment' })}
              </div>
              <p className="mt-head text-sm text-gray-800">
                {response.comment?.trim()
                  ? response.comment
                  : t('responses.detail.fallbacks.noComment', { defaultValue: 'No comment provided.' })}
              </p>
            </div>
            {/* Whatever else the designed form asked, against the version this
                response actually answered. A response from before the designer
                has none, and its rating and comment say everything it said. */}
            {response.answers && response.answers.length > 0 ? (
              <div className="space-y-head" id="survey-response-detail-answers">
                <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('responses.detail.labels.answers', { defaultValue: 'Answers' })}
                </div>
                {response.answers.map((answer) => (
                  <div key={answer.key} className="flex text-sm">
                    <span className="w-32 font-medium text-[rgb(var(--color-text-700))]">
                      {answer.label}
                    </span>
                    <span className="text-[rgb(var(--color-text-900))]">{answer.value}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
