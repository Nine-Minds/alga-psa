'use client';

import React, { useState } from 'react';
import { Copy } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Label } from '@alga-psa/ui/components/Label';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code } from '@alga-psa/ui/components/Code';
import { getSalesbuildrWebhookSecret, type SalesbuildrStatus } from '../../../../lib/actions/integrations/salesbuildrActions';

interface Props {
  webhook: SalesbuildrStatus['webhook'];
  describeError: (result: { error: string; detail?: string }) => string;
  formatTime: (value: string) => string;
  onChanged: () => Promise<void>;
}

/** What the admin types into the webhook form in Salesbuildr, and whether deliveries arrive. */
export function SalesbuildrWebhookCard({ webhook, describeError, formatTime, onChanged }: Props): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reveal(replace: boolean) {
    setConfirmReplace(false);
    setBusy(true);
    setError(null);
    try {
      const result = await getSalesbuildrWebhookSecret({ replace });
      if (result.success === false) setError(describeError(result));
      else {
        setSecret(result.data.secret);
        await onChanged();
      }
    } catch {
      setError(t('integrations.salesbuildr.errors.internal'));
    } finally {
      setBusy(false);
    }
  }

  async function copy(field: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(field);
    } catch {
      // The value is on screen and can be selected by hand.
    }
  }

  const { enabled, lastReceivedAt, lastRefusedAt } = webhook;
  const refusedLast = lastRefusedAt !== null && (lastReceivedAt === null || lastRefusedAt > lastReceivedAt);
  const fields = [
    { field: 'url', label: t('integrations.salesbuildr.webhook.url'), value: webhook.url },
    { field: 'events', label: t('integrations.salesbuildr.webhook.events'), value: webhook.events.join(', ') },
    { field: 'header', label: t('integrations.salesbuildr.webhook.header'), value: webhook.header },
    ...(secret ? [{ field: 'secret', label: t('integrations.salesbuildr.webhook.secret'), value: secret }] : []),
  ];

  return (
    <SettingsSection
      id="salesbuildr-webhook-card"
      title={t('integrations.salesbuildr.webhook.title')}
      description={t('integrations.salesbuildr.webhook.description')}
    >
      {error && <Alert variant="destructive" id="salesbuildr-webhook-error"><AlertDescription>{error}</AlertDescription></Alert>}
      {!enabled ? (
        <Button id="salesbuildr-webhook-enable" disabled={busy} onClick={() => void reveal(false)}>
          {t('integrations.salesbuildr.webhook.enable')}
        </Button>
      ) : (
        <>
          {refusedLast ? (
            <Alert variant="warning" id="salesbuildr-webhook-refused">
              <AlertDescription>{t('integrations.salesbuildr.webhook.refused', { time: formatTime(lastRefusedAt) })}</AlertDescription>
            </Alert>
          ) : (
            <p id="salesbuildr-webhook-state" className="text-sm text-muted-foreground">
              {lastReceivedAt
                ? t('integrations.salesbuildr.webhook.received', { time: formatTime(lastReceivedAt), event: webhook.lastEvent || '—' })
                : t('integrations.salesbuildr.webhook.waiting')}
            </p>
          )}
          <p className="text-sm">{t('integrations.salesbuildr.webhook.help')}</p>
          <div className="max-w-3xl space-y-field">
            {fields.map(({ field, label, value }) => (
              <div key={field} className="space-y-fact">
                <Label>{label}</Label>
                <div className="flex items-center gap-toolbar">
                  <Code id={`salesbuildr-webhook-${field}`} className="min-w-0 flex-1 break-all rounded-md border border-[rgb(var(--color-border-200))] p-inset text-sm">{value}</Code>
                  <Button
                    id={`salesbuildr-webhook-copy-${field}`}
                    variant="outline"
                    size="sm"
                    aria-label={t('integrations.salesbuildr.webhook.copyField', { field: label })}
                    onClick={() => void copy(field, value)}
                  >
                    <Copy className="h-4 w-4" />
                    {t(copied === field ? 'integrations.salesbuildr.webhook.copied' : 'integrations.salesbuildr.webhook.copy')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-toolbar">
            {!secret && (
              <Button id="salesbuildr-webhook-show-secret" variant="outline" disabled={busy} onClick={() => void reveal(false)}>
                {t('integrations.salesbuildr.webhook.showSecret')}
              </Button>
            )}
            <Button id="salesbuildr-webhook-replace-secret" variant="outline" disabled={busy} onClick={() => setConfirmReplace(true)}>
              {t('integrations.salesbuildr.webhook.replaceSecret')}
            </Button>
          </div>
        </>
      )}
      <ConfirmationDialog
        id="salesbuildr-webhook-replace-dialog"
        isOpen={confirmReplace}
        onClose={() => setConfirmReplace(false)}
        onConfirm={() => reveal(true)}
        title={t('integrations.salesbuildr.webhook.replaceTitle')}
        message={t('integrations.salesbuildr.webhook.replaceMessage')}
        confirmLabel={t('integrations.salesbuildr.webhook.replaceSecret')}
        cancelLabel={t('common:actions.cancel', { defaultValue: 'Cancel' })}
      />
    </SettingsSection>
  );
}
