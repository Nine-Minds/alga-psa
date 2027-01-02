'use client';

import React from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Label } from '@alga-psa/ui/components/Label';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  inspectEntraMappingAffectedLinks,
  unmapEntraTenant,
  type EntraInspectMappingAffectedLinksResponse,
  type EntraMappingAffectedLink,
  type EntraUnmapLinkReconciliation,
} from '@alga-psa/integrations/actions';

export interface EntraMappingLifecycleTarget {
  mappingId: string;
  managedTenantId: string;
  clientId: string;
  clientName: string | null;
  displayName: string | null;
  primaryDomain: string | null;
  revision?: number;
}

interface EntraMappingUnmapDialogProps {
  isOpen: boolean;
  onClose: () => void;
  mapping: EntraMappingLifecycleTarget | null;
  onCompleted: () => void | Promise<void>;
}

const MAX_VISIBLE_LINKS = 10;

function readableContactLabel(link: EntraMappingAffectedLink, fallback: string): string {
  return link.fullName?.trim() || link.email?.trim() || fallback;
}

function readableDirectoryLabel(
  mapping: EntraMappingLifecycleTarget | null,
  fallback: string
): string {
  if (!mapping) return fallback;
  return mapping.displayName?.trim() || mapping.primaryDomain?.trim() || fallback;
}

export function EntraMappingUnmapDialog({
  isOpen,
  onClose,
  mapping,
  onCompleted,
}: EntraMappingUnmapDialogProps): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [inspecting, setInspecting] = React.useState(false);
  const [inspection, setInspection] =
    React.useState<EntraInspectMappingAffectedLinksResponse | null>(null);
  const [strategy, setStrategy] = React.useState<EntraUnmapLinkReconciliation | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [errorCode, setErrorCode] = React.useState<string | null>(null);

  const loadInspection = React.useCallback(async () => {
    if (!mapping?.mappingId) {
      return;
    }
    setInspecting(true);
    setError(null);
    setErrorCode(null);
    setStrategy(null);
    try {
      const result = await inspectEntraMappingAffectedLinks({
        mappingId: mapping.mappingId,
        managedTenantId: mapping.managedTenantId,
      });
      if ('error' in result) {
        const code = 'code' in result ? (result.code ?? null) : null;
        setInspection(null);
        setError(result.error || t('integrations.entra.sharedDirectory.unmap.inspectFailed'));
        setErrorCode(code);
        return;
      }
      setInspection(result.data ?? null);
    } finally {
      setInspecting(false);
    }
  }, [mapping?.managedTenantId, mapping?.mappingId, t]);

  React.useEffect(() => {
    if (isOpen && mapping?.mappingId) {
      void loadInspection();
    } else if (!isOpen) {
      setInspection(null);
      setStrategy(null);
      setError(null);
      setErrorCode(null);
    }
  }, [isOpen, loadInspection, mapping?.mappingId]);

  const affectedLinks = inspection?.affectedLinks ?? [];
  const affectedCount = inspection?.affectedLinkCount ?? affectedLinks.length;
  const requiresChoice = affectedCount > 0;
  const hasPendingLinks = affectedLinks.some(
    (link) => link.linkStatus === 'pending_reconciliation'
  );

  const clientDisplay =
    mapping?.clientName?.trim() || t('integrations.entra.tenantMapping.picker.unknownClient');
  const directoryDisplay = readableDirectoryLabel(
    mapping,
    t('integrations.entra.sharedDirectory.unnamedDirectory')
  );

  const handleConfirm = React.useCallback(async () => {
    if (!mapping?.mappingId) return;
    if (requiresChoice && !strategy) return;

    setSubmitting(true);
    setError(null);
    setErrorCode(null);
    try {
      const result = await unmapEntraTenant({
        mappingId: mapping.mappingId,
        managedTenantId: mapping.managedTenantId,
        expectedRevision: inspection?.revision ?? mapping.revision ?? null,
        linkReconciliation: requiresChoice ? strategy : null,
      });

      if ('error' in result) {
        const code = 'code' in result ? (result.code ?? null) : null;
        setError(result.error || t('integrations.entra.console.clients.unlinkFailed'));
        setErrorCode(code);
        const conflictData = ('data' in result ? result.data : undefined) as
          | { affectedLinks?: EntraMappingAffectedLink[]; affectedLinkCount?: number }
          | undefined;
        if (
          code === 'ORPHANED_LINKS_RECONCILIATION_REQUIRED' &&
          Array.isArray(conflictData?.affectedLinks)
        ) {
          setInspection((current) =>
            current
              ? {
                  ...current,
                  affectedLinkCount:
                    conflictData.affectedLinkCount ?? conflictData.affectedLinks!.length,
                  affectedLinks: conflictData.affectedLinks!,
                }
              : null
          );
        }
        return;
      }

      await onCompleted();
      onClose();
    } finally {
      setSubmitting(false);
    }
  }, [inspection?.revision, mapping, onClose, onCompleted, requiresChoice, strategy, t]);

  const canConfirm =
    !inspecting &&
    !submitting &&
    Boolean(mapping?.mappingId) &&
    Boolean(inspection) &&
    !hasPendingLinks &&
    (!requiresChoice || strategy !== null);

  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-toolbar">
      <Button
        id="entra-unmap-dialog-cancel"
        type="button"
        variant="ghost"
        onClick={onClose}
        disabled={submitting}
      >
        {t('integrations.entra.settings.actions.cancel')}
      </Button>
      {errorCode === 'STALE_REVISION' || errorCode === 'REVISION_CONFLICT' ? (
        <Button
          id="entra-unmap-dialog-reload"
          type="button"
          variant="outline"
          onClick={() => void loadInspection()}
          disabled={inspecting || submitting}
        >
          {t('integrations.entra.sharedDirectory.actions.reloadLatest')}
        </Button>
      ) : null}
      <Button
        id="entra-unmap-dialog-confirm"
        type="button"
        variant="destructive"
        onClick={() => void handleConfirm()}
        disabled={!canConfirm}
      >
        {submitting
          ? t('integrations.entra.sharedDirectory.unmap.confirming')
          : t('integrations.entra.sharedDirectory.unmap.confirm')}
      </Button>
    </div>
  );

  return (
    <Dialog
      id="entra-mapping-unmap-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('integrations.entra.sharedDirectory.unmap.title', { client: clientDisplay })}
      className="max-w-xl"
      footer={footer}
    >
      <DialogContent>
        <div className="space-y-field">
          <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile text-sm">
            <p className="font-medium text-[rgb(var(--color-text-700))]">{clientDisplay}</p>
            <p className="text-xs text-muted-foreground">{directoryDisplay}</p>
            <p className="mt-fact text-xs text-muted-foreground">
              {t('integrations.entra.sharedDirectory.unmap.siblingNotice')}
            </p>
          </div>

          {inspecting ? (
            <div
              id="entra-unmap-dialog-loading"
              className="flex items-center gap-toolbar text-sm text-muted-foreground"
            >
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>{t('integrations.entra.sharedDirectory.unmap.inspecting')}</span>
            </div>
          ) : null}

          {!inspecting && inspection ? (
            affectedCount === 0 ? (
              <p className="text-sm text-muted-foreground" id="entra-unmap-no-links">
                {t('integrations.entra.sharedDirectory.unmap.noAffectedLinks')}
              </p>
            ) : (
              <div className="space-y-field" id="entra-unmap-affected-links">
                <div className="flex items-center justify-between gap-toolbar">
                  <p className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('integrations.entra.sharedDirectory.unmap.affectedCount', {
                      count: affectedCount,
                    })}
                  </p>
                  <Badge variant="warning" size="sm">
                    {affectedCount}
                  </Badge>
                </div>

                {hasPendingLinks ? (
                  <div
                    id="entra-unmap-pending-warning"
                    className="flex items-start gap-toolbar rounded-md border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] p-tile text-xs text-[rgb(var(--badge-warning-text))]"
                  >
                    <AlertTriangle className="mt-title h-4 w-4 flex-shrink-0" aria-hidden="true" />
                    <span>{t('integrations.entra.sharedDirectory.errors.pendingReconciliation')}</span>
                  </div>
                ) : null}

                <ul className="max-h-40 space-y-fact overflow-y-auto rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-inset text-sm">
                  {affectedLinks.slice(0, MAX_VISIBLE_LINKS).map((link) => (
                    <li
                      key={link.linkId}
                      className="flex items-center justify-between gap-toolbar rounded px-inset-x py-fact"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-[rgb(var(--color-text-700))]">
                          {readableContactLabel(
                            link,
                            t('integrations.entra.sharedDirectory.unnamedContact')
                          )}
                        </span>
                        {link.email && link.fullName ? (
                          <span className="ml-toolbar text-xs text-muted-foreground">{link.email}</span>
                        ) : null}
                      </div>
                      {link.linkStatus === 'pending_reconciliation' ? (
                        <Badge variant="warning" size="sm">
                          {t('integrations.entra.sharedDirectory.pendingBadge')}
                        </Badge>
                      ) : null}
                    </li>
                  ))}
                  {affectedLinks.length > MAX_VISIBLE_LINKS ? (
                    <li className="px-inset-x py-fact text-xs text-muted-foreground">
                      {t('integrations.entra.sharedDirectory.moreContacts', {
                        count: affectedLinks.length - MAX_VISIBLE_LINKS,
                      })}
                    </li>
                  ) : null}
                </ul>

                <div className="space-y-label">
                  <Label>{t('integrations.entra.sharedDirectory.unmap.chooseStrategy')}</Label>
                  <RadioGroup
                    id="entra-unmap-strategy"
                    name="entra-unmap-strategy"
                    label={t('integrations.entra.sharedDirectory.unmap.chooseStrategy')}
                    value={strategy ?? undefined}
                    onChange={(next) => setStrategy(next as EntraUnmapLinkReconciliation)}
                    disabled={hasPendingLinks || submitting}
                    options={[
                      {
                        value: 'deactivate_links_and_contacts',
                        label: t(
                          'integrations.entra.sharedDirectory.reconciliation.deactivateTitle'
                        ),
                        description: t(
                          'integrations.entra.sharedDirectory.reconciliation.deactivateDescription'
                        ),
                      },
                      {
                        value: 'retain_contacts_release_links',
                        label: t('integrations.entra.sharedDirectory.reconciliation.retainTitle'),
                        description: t(
                          'integrations.entra.sharedDirectory.reconciliation.retainDescription'
                        ),
                      },
                    ]}
                  />
                </div>
              </div>
            )
          ) : null}

          {error ? (
            <p className="text-sm text-destructive" id="entra-unmap-dialog-error">
              {error}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
