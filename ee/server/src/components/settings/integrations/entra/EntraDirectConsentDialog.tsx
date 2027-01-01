'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import React from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@alga-psa/ui/components/Dialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ENTRA_SCOPE_DISCLOSURES } from './entraSetupModel';

interface EntraDirectConsentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  busy?: boolean;
  appRegistrationName?: string | null;
}

/**
 * The last screen before a full-page redirect to Microsoft. It exists because
 * the redirect is irreversible from the operator's point of view: they leave
 * Alga, sign in, and are asked to approve permissions with no statement of what
 * was requested or who has to approve it. This says both, plus the fact that
 * the connection then runs as a service principal rather than as the person who
 * happened to click.
 */
export function EntraDirectConsentDialog({
  open,
  onOpenChange,
  onConfirm,
  busy = false,
  appRegistrationName,
}: EntraDirectConsentDialogProps): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');

  const footer = (
    <FormActions
      id="entra-direct-consent-dialog"
      form="entra-direct-consent-dialog-form"
      mode="create"
      cancelId="entra-direct-consent-cancel"
      saveId="entra-direct-consent-continue"
      saveLabel={busy
          ? t('integrations.entra.setup.directConsent.redirecting')
          : t('integrations.entra.setup.directConsent.continue')}
      onCancel={() => onOpenChange(false)}
      isSaving={busy}
    />
  );

  return (
    <Dialog title={t('integrations.entra.setup.directConsent.title')}
      isOpen={open}
      onClose={() => onOpenChange(false)}
      id="entra-direct-consent-dialog"
      footer={footer}
    >
      <DialogContent>
        <Form id="entra-direct-consent-dialog-form" onSubmit={() => { if (busy) return; void onConfirm(); }}>
        <DialogHeader>

          <DialogDescription>
            {t('integrations.entra.setup.directConsent.intro')}
            {appRegistrationName
              ? ` ${t('integrations.entra.setup.directConsent.appRegistration', { defaultValue: 'App registration: {{name}}.', name: appRegistrationName })}`
              : ''}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-block">
          <ul className="space-y-fact" id="entra-direct-consent-scopes">
            {ENTRA_SCOPE_DISCLOSURES.map((entry) => (
              <li key={entry.scope} className="min-w-0 text-sm">
                <p className="truncate font-identifier text-xs text-foreground">{entry.scope}</p>
                <p className="text-sm text-muted-foreground">{t(entry.glossKey)}</p>
              </li>
            ))}
          </ul>

          <p className="text-sm text-muted-foreground">
            {t('integrations.entra.setup.directConsent.adminNote')}
          </p>
          <p className="text-sm text-muted-foreground">
            {t('integrations.entra.setup.directConsent.servicePrincipalNote')}
          </p>
        </div>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

export default EntraDirectConsentDialog;
