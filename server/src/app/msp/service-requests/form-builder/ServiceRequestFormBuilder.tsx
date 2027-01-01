'use client';

/**
 * The service-request face of the shared Form Studio.
 *
 * The designer itself moved to `components/forms/builder` when surveys became
 * its second consumer. Everything service requests own stays here: the four
 * actions, the EE form-behavior config whose legacy visibility rules are
 * adopted onto elements on the way in, and the ticket text templates whose
 * placeholders a rename can break.
 */
import React, { useCallback, useMemo, useRef } from 'react';
import { listTokens } from '@alga-psa/tickets/lib/titleTokens';
import { normalizeBasicFormSchema } from '@alga-psa/forms';
import { FormBuilder } from '../../../../components/forms/builder/FormBuilder';
import type { FormBuilderHost } from '../../../../components/forms/builder/host';
import type { FormBuilderDocument } from '../../../../components/forms/builder/formBuilderState';
import {
  publishServiceRequestDefinitionAction,
  replaceServiceRequestFormSchemaAction,
  updateServiceRequestFormBehaviorConfigAction,
  validateServiceRequestDefinitionForPublishAction,
} from '../actions';
import { adoptLegacyVisibilityRules } from './legacyVisibilityRules';

export interface ServiceRequestFormBuilderProps {
  definitionId: string;
  definitionName: string;
  initialSchema: Record<string, unknown>;
  /**
   * The EE advanced form-behavior provider's own rule list, when that provider is on. The
   * builder never writes it — conditions it authors live on the elements — but Try it reads it
   * so a definition carrying legacy rules behaves here exactly as it does in the portal.
   */
  initialFormBehaviorConfig?: Record<string, unknown>;
  /**
   * The ticket subject and description-prefix templates. The builder never edits them — they
   * belong to the definition page — but it reads their placeholders so renaming an answer key
   * can say which of them will stop resolving.
   */
  ticketTextTemplates?: string[];
  /** Where the back link goes; the definition page owns basics, execution, mapping and publish. */
  backHref: string;
}

/**
 * A service-request form is rendered inside the client portal, which owns the
 * page and its dark mode, so a page background here would do nothing: the host
 * offers the three controls it can honour.
 */
const SERVICE_REQUEST_APPEARANCE = ['accent', 'cardBackground', 'text'] as const;

export function ServiceRequestFormBuilder({
  definitionId,
  definitionName,
  initialSchema,
  initialFormBehaviorConfig,
  ticketTextTemplates,
  backHref,
}: ServiceRequestFormBuilderProps): React.ReactElement {
  // A definition configured before the builder keeps its conditions in the advanced provider's
  // config. Those are adopted onto their elements here, so the author edits them like any other
  // condition; what no element can express stays in the config and keeps being evaluated.
  const adoption = useMemo(
    () =>
      adoptLegacyVisibilityRules(
        normalizeBasicFormSchema(initialSchema).fields,
        initialFormBehaviorConfig
      ),
    [initialSchema, initialFormBehaviorConfig]
  );

  const adopted = useMemo(
    () => ({
      elements: adoption.elements,
      unadoptedRuleKeys: new Set(adoption.unadoptedRules.map((rule) => rule.fieldKey)),
    }),
    [adoption]
  );

  const hasAdoptedLegacyRules = adoption.remainingConfig !== null;
  const legacyConfigWritten = useRef(false);

  const persist = useCallback(
    async (document: FormBuilderDocument) => {
      await replaceServiceRequestFormSchemaAction(
        definitionId,
        document.elements,
        Object.keys(document.settings).length > 0 ? document.settings : undefined
      );
      // The adopted rules now live on the elements, so the config copy must go in the same
      // save; leaving it would evaluate every adopted rule twice.
      if (hasAdoptedLegacyRules && !legacyConfigWritten.current) {
        await updateServiceRequestFormBehaviorConfigAction(
          definitionId,
          adoption.remainingConfig ?? {}
        );
        legacyConfigWritten.current = true;
      }
    },
    [definitionId, hasAdoptedLegacyRules, adoption.remainingConfig]
  );

  const ticketTemplateKeys = useMemo(
    () => new Set((ticketTextTemplates ?? []).flatMap((template) => listTokens(template ?? ''))),
    [ticketTextTemplates]
  );

  const host = useMemo<FormBuilderHost>(
    () => ({
      i18nNamespace: 'msp/service-requests',
      storageNamespace: 'serviceRequestFormBuilder',
      backHref,
      backTo: 'serviceRequest',
      persist,
      publish: {
        validate: () => validateServiceRequestDefinitionForPublishAction(definitionId),
        run: () => publishServiceRequestDefinitionAction(definitionId),
      },
      tokenKeys: ticketTemplateKeys,
      appearanceControls: SERVICE_REQUEST_APPEARANCE,
    }),
    [backHref, persist, definitionId, ticketTemplateKeys]
  );

  return (
    <FormBuilder
      host={host}
      documentId={definitionId}
      documentName={definitionName}
      initialSchema={initialSchema}
      adopted={adopted}
      externalVisibilityConfig={initialFormBehaviorConfig}
    />
  );
}

export default ServiceRequestFormBuilder;
