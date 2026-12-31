'use client';

/**
 * Which namespace the designer reads its copy from.
 *
 * The builder's panes are deep and numerous, so the namespace travels in
 * context rather than through every prop list. A host declares it once
 * (`FormBuilderHost.i18nNamespace`) and `FormBuilder` provides it; a pane that
 * renders outside a host falls back to the namespace the designer's strings
 * ship in today.
 */
import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export const DESIGNER_I18N_NAMESPACE = 'msp/service-requests';

export const FormBuilderNamespaceContext = React.createContext<string>(DESIGNER_I18N_NAMESPACE);

export function useFormBuilderTranslation() {
  return useTranslation(React.useContext(FormBuilderNamespaceContext));
}
