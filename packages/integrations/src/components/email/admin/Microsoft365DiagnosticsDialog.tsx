/**
 * Microsoft 365 Inbound Email Diagnostics Dialog
 * Runs a checklist against Microsoft Graph to help troubleshoot mailbox/folder/subscription issues.
 */

'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Dialog, DialogContent, DialogDescription, DialogHeader } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { CodeBlock } from '@alga-psa/ui/components/Code';
import { CheckCircle, AlertCircle, XCircle, Clock, Copy } from 'lucide-react';
import type { PublicEmailProvider } from '../types';
import { runMicrosoft365Diagnostics } from '@alga-psa/integrations/actions';
import type { Microsoft365DiagnosticsReport, Microsoft365DiagnosticsStep } from '@alga-psa/shared/interfaces/microsoft365-diagnostics.interfaces';

function statusIcon(status: Microsoft365DiagnosticsStep['status']) {
  switch (status) {
    case 'pass':
      return <CheckCircle className="h-4 w-4 text-green-600" />;
    case 'warn':
      return <AlertCircle className="h-4 w-4 text-yellow-600" />;
    case 'fail':
      return <XCircle className="h-4 w-4 text-red-600" />;
    case 'skip':
    default:
      return <Clock className="h-4 w-4 text-muted-foreground" />;
  }
}

export function Microsoft365DiagnosticsDialog({
  isOpen,
  onClose,
  provider,
}: {
  isOpen: boolean;
  onClose: () => void;
  provider: PublicEmailProvider | null;
}) {
  const { t } = useTranslation('msp/admin');
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [report, setReport] = React.useState<Microsoft365DiagnosticsReport | null>(null);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (!isOpen || !provider) return;
      if (provider.providerType !== 'microsoft') return;

      setLoading(true);
      setError(null);
      setReport(null);
      setCopied(false);

      try {
        const result = await runMicrosoft365Diagnostics(provider.id);
        if (cancelled) return;
        if (!result.success || !result.report) {
          setError(result.error || t('microsoft365.states.diagnosticsFailed', { defaultValue: 'Diagnostics failed' }));
          return;
        }
        setReport(result.report);
      } catch (e: any) {
        if (cancelled) return;
        setError(e?.message || t('microsoft365.states.diagnosticsFailed', { defaultValue: 'Diagnostics failed' }));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    run();
    return () => {
      cancelled = true;
    };
  }, [isOpen, provider?.id]);

  const copySupportBundle = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(report.supportBundle, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      setCopied(false);
    }
  };

  const title = provider?.providerType === 'microsoft'
    ? t('microsoft365.title.microsoft', { defaultValue: 'Microsoft 365 diagnostics' })
    : t('microsoft365.title.default', { defaultValue: 'Diagnostics' });

  const renderStatusBadge = (status: Microsoft365DiagnosticsStep['status']) => {
    switch (status) {
      case 'pass':
        return <Badge variant="success">{t('microsoft365.statuses.pass', { defaultValue: 'Pass' })}</Badge>;
      case 'warn':
        return <Badge variant="warning">{t('microsoft365.statuses.warn', { defaultValue: 'Warn' })}</Badge>;
      case 'fail':
        return <Badge variant="error">{t('microsoft365.statuses.fail', { defaultValue: 'Fail' })}</Badge>;
      case 'skip':
      default:
        return <Badge variant="secondary">{t('microsoft365.statuses.skip', { defaultValue: 'Skip' })}</Badge>;
    }
  };

  const overallStatusKey = `microsoft365.statuses.${report?.summary.overallStatus ?? 'skip'}`;

  const footer = (
    <div className="flex justify-end space-x-toolbar">
      <Button id="m365-diag-close" variant="outline" onClick={onClose}>
        {t('common.actions.close', { defaultValue: 'Close' })}
      </Button>
    </div>
  );

  return (
    <Dialog isOpen={isOpen} onClose={onClose} title={title} id="microsoft-365-diagnostics" footer={footer}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogDescription>
            {t('microsoft365.description', {
              defaultValue: 'Runs a live Graph check (including create+delete subscription) to diagnose mailbox, folder, and permission issues.'
            })}
          </DialogDescription>
        </DialogHeader>

        <Alert>
          <AlertDescription>
            <span className="font-medium">{t('microsoft365.note.label', { defaultValue: 'Note:' })}</span>{' '}
            {t('microsoft365.note.body', {
              defaultValue: 'Diagnostics will create a temporary Microsoft Graph subscription and then delete it. If deletion fails, you may need to manually remove the subscription in Microsoft 365.'
            })}
          </AlertDescription>
        </Alert>

        {provider && (
          <div className="text-sm text-muted-foreground mb-block">
            {t('microsoft365.labels.provider', { defaultValue: 'Provider:' })}{' '}
            <span className="font-medium text-foreground">{provider.providerName}</span> ·{' '}
            {t('microsoft365.labels.mailbox', { defaultValue: 'Mailbox:' })}{' '}
            <span className="font-medium text-foreground">{provider.mailbox}</span>
          </div>
        )}

        {loading && (
          <div className="flex items-center justify-center p-empty">
            <LoadingIndicator
              layout="stacked"
              text={t('microsoft365.states.running', { defaultValue: 'Running diagnostics...' })}
              spinnerProps={{ size: 'md' }}
            />
          </div>
        )}

        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {report && (
          <div className="space-y-block">
            {report.diagnosticSource === 'oauth_callback' && (
              <Alert>
                <AlertDescription>
                  {t('microsoft365.states.callbackDiagnosticsCaptured', {
                    defaultValue: 'Callback-time diagnostics captured at {{timestamp}}.',
                    timestamp: report.diagnosticCreatedAt ? new Date(report.diagnosticCreatedAt).toLocaleString() : report.createdAt,
                  })}
                </AlertDescription>
              </Alert>
            )}
            <div className="flex items-center justify-between gap-toolbar">
              <div className="text-sm">
                {t('microsoft365.labels.overall', { defaultValue: 'Overall:' })}{' '}
                <span className="font-medium">
                  {t(overallStatusKey, {
                    defaultValue: report.summary.overallStatus.toUpperCase(),
                  })}
                </span>{' '}
                {report.summary.targetResource && (
                  <span className="text-muted-foreground">
                    ·{' '}
                    {t('microsoft365.labels.resource', {
                      defaultValue: 'Resource: {{resource}}',
                      resource: report.summary.targetResource,
                    })}
                  </span>
                )}
              </div>
              <Button id="m365-diag-copy-bundle" variant="outline" size="sm" onClick={copySupportBundle}>
                <Copy className="h-4 w-4" />
                {copied
                  ? t('microsoft365.actions.copied', { defaultValue: 'Copied' })
                  : t('microsoft365.actions.copySupportBundle', { defaultValue: 'Copy support bundle' })}
              </Button>
            </div>

            {report.recommendations?.length > 0 && (
              <Alert>
                <AlertDescription>
                  <div className="font-medium mb-label">
                    {t('microsoft365.labels.recommendations', { defaultValue: 'Recommendations' })}
                  </div>
                  <ul className="list-disc pl-indent space-y-fact">
                    {report.recommendations.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            <div className="border rounded-md divide-y">
              {report.steps.map((step) => (
                <details key={step.id} className="p-tile">
                  <summary className="cursor-pointer select-none flex items-center justify-between gap-block">
                    <div className="flex items-center gap-toolbar min-w-0">
                      {statusIcon(step.status)}
                      <span className="font-medium truncate">{step.title}</span>
                      <span className="text-xs text-muted-foreground">({step.durationMs}ms)</span>
                    </div>
                    <div className="shrink-0">{renderStatusBadge(step.status)}</div>
                  </summary>
                  <div className="mt-head text-sm space-y-head">
                    {step.http && (
                      <div className="text-xs text-muted-foreground">
                        {step.http.method} {step.http.path || step.http.url || ''}{' '}
                        {typeof step.http.status === 'number' ? `· ${step.http.status}` : ''}
                        {step.http.requestId ? ` · request-id: ${step.http.requestId}` : ''}
                        {step.http.clientRequestId ? ` · client-request-id: ${step.http.clientRequestId}` : ''}
                      </div>
                    )}
                    {step.error && (
                      <div className="text-destructive bg-destructive/10 border border-destructive/30 rounded p-inset">
                        <div className="font-medium">
                          {t('microsoft365.labels.error', { defaultValue: 'Error' })}
                        </div>
                        <div>{step.error.message}</div>
                        <div className="text-xs mt-fact">
                          {step.error.status ? `status: ${step.error.status}` : ''}
                          {step.error.code ? ` · code: ${step.error.code}` : ''}
                          {step.error.requestId ? ` · request-id: ${step.error.requestId}` : ''}
                        </div>
                      </div>
                    )}
                    {step.data && (
                      <CodeBlock>
                        {JSON.stringify(step.data, null, 2)}
                      </CodeBlock>
                    )}
                  </div>
                </details>
              ))}
            </div>
          </div>
        )}

      </DialogContent>
    </Dialog>
  );
}
