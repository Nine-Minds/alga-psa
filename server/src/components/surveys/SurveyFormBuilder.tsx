'use client';

/**
 * The survey face of the shared Form Studio.
 *
 * Everything the designer does is the same as for a service request; what
 * surveys own is here: the actions a save and a publish go through, the rating
 * block's invariants (one, always asked, never conditional, movable anywhere),
 * and a palette without the two element kinds a public, unauthenticated page
 * cannot serve — a file upload and options drawn from the tenant's own data.
 *
 * The respond page is the whole page, so this host offers the page background
 * as well as the other colours.
 */
import React, { useCallback, useMemo } from 'react';
import {
  publishSurveyFormAction,
  replaceSurveyFormSchemaAction,
  validateSurveyFormForPublishAction,
} from '@alga-psa/surveys/actions/surveyFormActions';
import { surveyElementConstraints } from '@alga-psa/surveys/lib/surveyFormSchema';
import { isActionMessageError, isActionPermissionError, getErrorMessage } from '@alga-psa/ui/lib/errorHandling';

import { FormBuilder } from '../forms/builder/FormBuilder';
import { FORM_PALETTE_ENTRIES } from '../forms/builder/formBuilderPalette';
import type { FormBuilderDocument } from '../forms/builder/formBuilderState';
import type { FormBuilderHost } from '../forms/builder/host';

export interface SurveyFormBuilderProps {
  templateId: string;
  templateName: string;
  initialSchema: Record<string, unknown>;
  backHref: string;
}

/** The respond page is the form's own page, so every colour here does something. */
const SURVEY_APPEARANCE = ['accent', 'pageBackground', 'cardBackground', 'text'] as const;

/** A public page has no session and no tenant lookups: these two cannot be served. */
const SURVEY_PALETTE = FORM_PALETTE_ENTRIES.filter((entry) => entry.id !== 'file-upload');

function unwrap(result: unknown): void {
  if (isActionMessageError(result) || isActionPermissionError(result)) {
    throw new Error(getErrorMessage(result));
  }
}

export function SurveyFormBuilder({
  templateId,
  templateName,
  initialSchema,
  backHref,
}: SurveyFormBuilderProps): React.ReactElement {
  const persist = useCallback(
    async (document: FormBuilderDocument) => {
      unwrap(
        await replaceSurveyFormSchemaAction(
          templateId,
          document.elements,
          Object.keys(document.settings).length > 0 ? document.settings : undefined
        )
      );
    },
    [templateId]
  );

  const host = useMemo<FormBuilderHost>(
    () => ({
      i18nNamespace: 'msp/service-requests',
      storageNamespace: 'surveyFormBuilder',
      backHref,
      persist,
      publish: {
        validate: () => validateSurveyFormForPublishAction(templateId),
        run: async () => unwrap(await publishSurveyFormAction(templateId)),
      },
      paletteEntries: SURVEY_PALETTE,
      constraintsFor: surveyElementConstraints,
      appearanceControls: SURVEY_APPEARANCE,
    }),
    [backHref, persist, templateId]
  );

  return (
    <FormBuilder
      host={host}
      documentId={templateId}
      documentName={templateName}
      initialSchema={initialSchema}
    />
  );
}

export default SurveyFormBuilder;
