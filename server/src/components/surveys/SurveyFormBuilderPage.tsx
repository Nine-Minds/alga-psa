'use client';

/**
 * The route shell for a survey template's response form: load the draft, then
 * hand the content area to the shared designer. The template's name, default
 * flag and enabled switch stay on the settings screen, which the back link
 * returns to.
 */
import React, { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { DesignerFocusSurface } from '@alga-psa/ui/components/designer';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useDesignerFocusPreference } from '@alga-psa/user-composition/hooks/useDesignerFocusPreference';
import { getSurveyFormEditorDataAction } from '@alga-psa/surveys/actions/surveyFormActions';

import { SurveyFormBuilder } from './SurveyFormBuilder';

interface BuilderData {
  templateId: string;
  templateName: string;
  schema: Record<string, unknown>;
}

export default function SurveyFormBuilderPage(): React.ReactElement {
  const { t } = useTranslation('msp/surveys');
  const params = useParams();
  const focus = useDesignerFocusPreference('survey_response_form');
  const templateId = String(params?.templateId ?? '');
  const [data, setData] = useState<BuilderData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!templateId) return;
    void (async () => {
      try {
        const editorData = await getSurveyFormEditorDataAction(templateId);
        if (cancelled) return;
        if (isActionMessageError(editorData) || isActionPermissionError(editorData)) {
          setError(getErrorMessage(editorData));
          return;
        }
        if (!editorData) {
          setError(
            t('settings.form.notFound', {
              defaultValue: 'This survey template no longer exists.',
            })
          );
          return;
        }
        setData({
          templateId: editorData.templateId,
          templateName: editorData.templateName,
          schema: editorData.schema as unknown as Record<string, unknown>,
        });
      } catch (loadError) {
        if (!cancelled) {
          setError(getErrorMessage(loadError));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [templateId, t]);

  if (error) {
    return (
      <Alert id="survey-form-builder-error" variant="destructive">
        <AlertTitle>
          {t('settings.form.loadFailedTitle', { defaultValue: 'Could not open this form' })}
        </AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  }

  if (!data) {
    return (
      <p id="survey-form-builder-loading" className="text-sm text-[rgb(var(--color-text-600))]">
        {t('settings.form.loading', { defaultValue: 'Loading the response form…' })}
      </p>
    );
  }

  return (
    <DesignerFocusSurface
      id="survey-form-builder-surface"
      focused={focus.isFocused}
      onFocusedChange={focus.setFocused}
      className="flex min-h-0 flex-1 flex-col"
      focusedClassName="p-card"
    >
      <SurveyFormBuilder
        templateId={data.templateId}
        templateName={data.templateName}
        initialSchema={data.schema}
        backHref="/msp/surveys/settings"
      />
    </DesignerFocusSurface>
  );
}
