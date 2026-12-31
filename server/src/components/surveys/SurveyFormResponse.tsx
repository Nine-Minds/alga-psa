'use client';

/**
 * The public respond page: the designed form, and nothing else.
 *
 * It is the same `FormRenderer` the MSP author arranged the form with, so what
 * they laid out is literally what the client sees — the form's own measure and
 * colours, no tenant logo, no card chrome of its own. A rating clicked in the
 * invitation email only pre-selects the score here; nothing is recorded until
 * Submit, which is what the notice above the block says in so many words.
 */
import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { getRatingMark } from '@alga-psa/ui/form-fields';
import type { FieldValidationIssue } from '@alga-psa/ui/form-fields';
import {
  collectElementVisibilityRules,
  collectFormFieldIssues,
  computeVisibleFieldKeys,
  formAccentButtonStyle,
  normalizeRatingConfig,
  type BasicFormSchema,
} from '@alga-psa/forms';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { interpolateFallback } from '@alga-psa/ui/lib/i18n/interpolateFallback';
import { submitSurveyResponse } from '@alga-psa/surveys/actions/surveyResponseActions';
import {
  getSurveyCommentElement,
  getSurveyRatingElement,
} from '@alga-psa/surveys/lib/surveyFormSchema';
import {
  getErrorMessage,
  isActionMessageError,
  type ActionMessageError,
} from '@alga-psa/ui/lib/errorHandling';

import { FormRenderer } from '../forms/FormRenderer';

export interface SurveyFormResponseProps {
  token: string;
  /** The version the invitation pinned, with its placeholders already filled. */
  schema: BasicFormSchema;
  /** `?rating=N` from the invitation email; pre-selects, never saves. */
  initialRating?: number | null;
}

type SubmissionState = 'idle' | 'submitting' | 'success' | 'error';

const isSurveyResponseActionError = (value: unknown): value is ActionMessageError =>
  isActionMessageError(value);

/** Interpolates `{{min}}`-style placeholders in a localized validation message. */
function applyIssueParams(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    params[name] !== undefined ? String(params[name]) : match
  );
}

export function SurveyFormResponse({
  token,
  schema,
  initialRating,
}: SurveyFormResponseProps): React.ReactElement {
  const { t } = useTranslation('msp/surveys');
  const ratingElement = React.useMemo(() => getSurveyRatingElement(schema.fields), [schema.fields]);
  const commentElement = React.useMemo(
    () => getSurveyCommentElement(schema.fields),
    [schema.fields]
  );
  const ratingConfig = React.useMemo(
    () => normalizeRatingConfig(ratingElement?.rating),
    [ratingElement]
  );

  const ratingScale = ratingConfig.scale ?? 5;
  const prefilledRating =
    typeof initialRating === 'number' &&
    Number.isInteger(initialRating) &&
    initialRating >= 1 &&
    initialRating <= ratingScale
      ? initialRating
      : null;

  const [values, setValues] = React.useState<Record<string, unknown>>(() =>
    ratingElement && prefilledRating ? { [ratingElement.key]: prefilledRating } : {}
  );
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  const [status, setStatus] = React.useState<SubmissionState>('idle');
  const [error, setError] = React.useState<string | null>(null);
  const ratingNoticeRef = React.useRef<HTMLDivElement | null>(null);

  // A rating block the author moved to the bottom must not be missed: the page
  // opens on the score the visitor already picked in their inbox.
  React.useEffect(() => {
    if (!prefilledRating) return;
    ratingNoticeRef.current?.scrollIntoView({ block: 'center' });
  }, [prefilledRating]);

  const submitLabel =
    schema.settings?.submitLabel?.trim() ||
    t('response.submitButton', { defaultValue: 'Submit feedback' });

  const visibleFieldKeys = React.useMemo(
    () =>
      new Set(
        computeVisibleFieldKeys(
          schema.fields,
          collectElementVisibilityRules(schema.fields),
          values,
          { requesterUserId: null, clientId: '', contactId: null }
        )
      ),
    [schema.fields, values]
  );

  const issueMessage = (issue: FieldValidationIssue): string => {
    if (issue.customMessage) return issue.customMessage;
    if (issue.rule === 'required') {
      return t('response.validation.required', { defaultValue: 'This question needs an answer.' });
    }
    return applyIssueParams(
      t(`response.validation.${issue.rule}`, {
        defaultValue: t('response.validation.invalid', {
          defaultValue: 'Please review this answer.',
        }),
      }),
      issue.params
    );
  };

  const setValue = (key: string, value: unknown) => {
    if (status === 'submitting' || status === 'success') return;
    setValues((previous) => ({ ...previous, [key]: value }));
    setFieldErrors((previous) => {
      if (!(key in previous)) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (status === 'submitting') return;

    const issues = collectFormFieldIssues({
      fields: schema.fields,
      values,
      visibleFieldKeys,
    });
    if (issues.length > 0) {
      setFieldErrors(
        Object.fromEntries(issues.map((entry) => [entry.fieldKey, issueMessage(entry.issue)]))
      );
      setError(null);
      return;
    }

    const rating = ratingElement ? Number(values[ratingElement.key]) : NaN;
    if (!Number.isInteger(rating)) {
      setError(t('response.selectRatingError', { defaultValue: 'Select a rating before submitting.' }));
      return;
    }

    const commentValue = commentElement ? values[commentElement.key] : undefined;
    const answers: Record<string, unknown> = {};
    for (const key of Object.keys(values)) {
      if (visibleFieldKeys.has(key)) answers[key] = values[key];
    }

    setStatus('submitting');
    setError(null);
    try {
      const result = await submitSurveyResponse({
        token,
        rating,
        comment: typeof commentValue === 'string' && commentValue.trim() ? commentValue.trim() : undefined,
        answers,
      });
      if (isSurveyResponseActionError(result)) {
        setError(getErrorMessage(result));
        setStatus('error');
        return;
      }
      setStatus('success');
    } catch (submitError) {
      console.error('[SurveyFormResponse] Failed to submit survey response', submitError);
      setError(
        t('response.errorMessage', {
          defaultValue: 'We could not record your feedback. Please try again.',
        })
      );
      setStatus('error');
    }
  };

  if (status === 'success') {
    const thankYou = schema.settings?.successMessage?.trim();
    return (
      <div id="survey-response-success" className="mx-auto w-full max-w-2xl space-y-head">
        <h1 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
          {t('response.submittedTitle', { defaultValue: 'Thank you for your response!' })}
        </h1>
        {thankYou ? (
          <p className="text-sm text-[rgb(var(--color-text-700))]">{thankYou}</p>
        ) : null}
      </div>
    );
  }

  const renderElement = (
    element: { key: string },
    _index: number,
    content: React.ReactNode
  ): React.ReactNode => {
    if (!prefilledRating || !ratingElement || element.key !== ratingElement.key) {
      return content;
    }
    const mark = getRatingMark(prefilledRating, ratingConfig.type ?? 'emojis', ratingScale);
    const label = ratingConfig.labels?.[String(prefilledRating)] ?? String(prefilledRating);
    return (
      <div className="space-y-2">
        <div ref={ratingNoticeRef}>
          <Alert id="survey-response-prefill-notice" variant="info">
            <AlertDescription>
              {interpolateFallback(
                t('response.prefillNotice', {
                  defaultValue:
                    'You picked {{mark}} {{label}}. It is not sent yet: press {{submit}} to send it.',
                  mark,
                  label,
                  submit: submitLabel,
                }),
                { mark, label, submit: submitLabel }
              )}
            </AlertDescription>
          </Alert>
        </div>
        {content}
      </div>
    );
  };

  return (
    <form id="survey-response-form" onSubmit={handleSubmit} noValidate>
      <FormRenderer
        fields={schema.fields}
        settings={schema.settings}
        values={values}
        onValueChange={setValue}
        errors={fieldErrors}
        visibleFieldKeys={visibleFieldKeys}
        disabled={status === 'submitting'}
        idPrefix="survey-response-field"
        renderElement={renderElement}
        labels={{
          selectPlaceholder: t('response.selectPlaceholder', { defaultValue: 'Select an option' }),
          datePlaceholder: t('response.datePlaceholder', { defaultValue: 'Pick a date' }),
        }}
      >
        <div className="space-y-block">
          {status === 'submitting' ? (
            <LoadingIndicator
              layout="inline"
              text={t('response.submitting', { defaultValue: 'Submitting feedback...' })}
            />
          ) : null}
          {error ? (
            <Alert id="survey-response-error" variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          <div className="flex justify-end">
            <Button
              id="survey-response-submit"
              type="submit"
              disabled={status === 'submitting'}
              style={formAccentButtonStyle(schema.settings?.appearance)}
            >
              {submitLabel}
            </Button>
          </div>
        </div>
      </FormRenderer>
    </form>
  );
}

export default SurveyFormResponse;
