'use client';

import { useId, useMemo, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { submitSurveyResponse } from '@alga-psa/surveys/actions/surveyResponseActions';
import type { SurveyInvitationView } from '@alga-psa/surveys/actions/surveyResponseActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { interpolateFallback } from '@alga-psa/ui/lib/i18n/interpolateFallback';
import { RatingButton, RatingDisplay, type RatingType } from '../shared/RatingDisplay';
import {
  getErrorMessage,
  isActionMessageError,
  type ActionMessageError,
} from '@alga-psa/ui/lib/errorHandling';

interface SurveyResponsePageProps {
  token: string;
  invitation: SurveyInvitationView;
  initialRating?: number | null;
}

type SubmissionState = 'idle' | 'submitting' | 'success' | 'error';
const isSurveyResponseActionError = (value: unknown): value is ActionMessageError =>
  isActionMessageError(value);

export function SurveyResponsePage({ token, invitation, initialRating }: SurveyResponsePageProps) {
  const { t } = useTranslation('msp/surveys');
  const ratingScale = invitation.template.ratingScale;
  const initialRatingIsValid =
    typeof initialRating === 'number' &&
    Number.isInteger(initialRating) &&
    initialRating >= 1 &&
    initialRating <= ratingScale;
  const formInstanceId = useId();
  const [selectedRating, setSelectedRating] = useState<number | null>(
    initialRatingIsValid ? initialRating : null
  );
  const [comment, setComment] = useState('');
  const [status, setStatus] = useState<SubmissionState>('idle');
  const [error, setError] = useState<string | null>(null);
  const ratingOptions = useMemo(() => {
    return Array.from({ length: ratingScale }, (_, index) => {
      const rating = index + 1;
      const label = invitation.template.ratingLabels?.[String(rating)];
      return { rating, label };
    });
  }, [invitation.template.ratingLabels, ratingScale]);

  const thankYouMessage = invitation.template.thankYouText;

  const submitResponse = async (rating: number, commentText: string) => {
    setStatus('submitting');
    setError(null);
    try {
      const result = await submitSurveyResponse({
        token,
        rating,
        comment: commentText.trim() || undefined,
      });
      if (isSurveyResponseActionError(result)) {
        setError(getErrorMessage(result));
        setStatus('error');
        return;
      }
      setStatus('success');
    } catch (err) {
      console.error('[SurveyResponsePage] Failed to submit survey response', err);
      setError(
        err instanceof Error && err.message
          ? err.message
          : t('response.errorMessage', { defaultValue: 'We could not record your feedback. Please try again.' })
      );
      setStatus('error');
    }
  };

  const handleRatingSelect = (rating: number) => {
    if (status === 'success') {
      return;
    }
    setSelectedRating(rating);
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedRating) {
      setError(t('response.selectRatingError', { defaultValue: 'Select a rating before submitting.' }));
      return;
    }
    await submitResponse(selectedRating, comment);
  };

  if (status === 'success') {
    return (
      <Card className="shadow-lg" id="survey-response-success-card">
        <CardHeader>
          <CardTitle>{t('response.submittedTitle', { defaultValue: 'Thank you for your response!' })}</CardTitle>
          <CardDescription>{invitation.template.promptText}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-block">
          <p>
            {interpolateFallback(
              t('response.submittedMessage', { defaultValue: '{{thankYouText}}', thankYouText: thankYouMessage }),
              { thankYouText: thankYouMessage }
            )}
          </p>
          <div className="flex items-center gap-block rounded-lg bg-gray-50 p-tile">
            <span className="text-sm font-medium text-gray-600">
              {t('response.ratingSubmitted', { defaultValue: 'Feedback submitted' })}:
            </span>
            {selectedRating && (
              <RatingDisplay
                rating={selectedRating}
                type={invitation.template.ratingType as RatingType}
                scale={ratingScale}
                size="md"
              />
            )}
            <span className="text-sm text-gray-500">
              ({selectedRating} / {ratingScale})
            </span>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="shadow-lg" id="survey-response-card">
      <form onSubmit={handleSubmit} className="space-y-block">
        <CardHeader>
          <CardTitle>{invitation.template.promptText}</CardTitle>
          <CardDescription>
            {t('response.ratingPrompt', { defaultValue: 'How was your experience?' })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-field">
          {status === 'submitting' && (
            <div className="rounded-md border border-blue-100 bg-blue-50 px-tile-x py-tile-y">
              <LoadingIndicator layout="inline" text={t('response.submitting', { defaultValue: 'Submitting feedback...' })} />
            </div>
          )}

          {error && (
            <Alert variant="destructive" id={`${formInstanceId}-error`}>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <div className="space-y-field">
            <p className="text-sm text-gray-600">
              {interpolateFallback(
                t('response.ratingAssistive', {
                  defaultValue: 'Select a score from 1 to {{scale}}',
                  scale: ratingScale,
                }),
                { scale: ratingScale }
              )}
            </p>
            <div className="grid grid-cols-2 gap-field sm:grid-cols-3 md:grid-cols-5">
              {ratingOptions.map(({ rating, label }) => {
                const isSelected = selectedRating === rating;
                return (
                  <RatingButton
                    key={rating}
                    rating={rating}
                    type={invitation.template.ratingType as RatingType}
                    scale={ratingScale}
                    label={label}
                    selected={isSelected}
                    disabled={status === 'submitting'}
                    onClick={() => handleRatingSelect(rating)}
                  />
                );
              })}
            </div>
          </div>

          <div className="space-y-label">
            <label className="text-sm font-medium text-gray-700" htmlFor={`${formInstanceId}-comment`}>
              {/* The template's own prompt, which the fixed label used to bury. */}
              {invitation.template.commentPrompt?.trim()
                || t('response.commentLabel', { defaultValue: 'Additional comments (optional)' })}
            </label>
            <TextArea
              id={`${formInstanceId}-comment`}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              className="min-h-[120px]"
              disabled={status === 'submitting'}
            />
          </div>

          <div className="flex justify-end">
            <Button
              id={`${formInstanceId}-submit`}
              type="submit"
              disabled={status === 'submitting' || !selectedRating}
            >
              {status === 'submitting'
                ? t('response.submitting', { defaultValue: 'Submitting feedback...' })
                : t('response.submitButton', { defaultValue: 'Submit feedback' })}
            </Button>
          </div>
        </CardContent>
      </form>
    </Card>
  );
}

export default SurveyResponsePage;
