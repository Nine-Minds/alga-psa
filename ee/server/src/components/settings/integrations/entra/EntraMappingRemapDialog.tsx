'use client';

import React from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Label } from '@alga-psa/ui/components/Label';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { ClientPicker, type PickerClientOption } from '@alga-psa/ui/components/ClientPicker';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  inspectEntraMappingAffectedLinks,
  remapEntraTenant,
  type EntraInspectMappingAffectedLinksResponse,
  type EntraMappingAffectedLink,
  type EntraMappingAmbiguousTransferItem,
  type EntraRemapLinkReconciliation,
} from '@alga-psa/integrations/actions';
import type { EntraMappingLifecycleTarget } from './EntraMappingUnmapDialog';

interface EntraMappingRemapDialogProps {
  isOpen: boolean;
  onClose: () => void;
  mapping: EntraMappingLifecycleTarget | null;
  siblingClientIds: string[];
  knownClients?: readonly PickerClientOption[];
  onCompleted: () => void | Promise<void>;
}

const MAX_VISIBLE_LINKS = 10;

function readableContactLabel(
  contact: { fullName?: string | null; email?: string | null },
  fallback: string
): string {
  return contact.fullName?.trim() || contact.email?.trim() || fallback;
}

export function EntraMappingRemapDialog({
  isOpen,
  onClose,
  mapping,
  siblingClientIds,
  knownClients = [],
  onCompleted,
}: EntraMappingRemapDialogProps): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [inspecting, setInspecting] = React.useState(false);
  const [inspection, setInspection] =
    React.useState<EntraInspectMappingAffectedLinksResponse | null>(null);
  const [targetClientId, setTargetClientId] = React.useState<string | null>(null);
  const [strategy, setStrategy] = React.useState<EntraRemapLinkReconciliation | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [errorCode, setErrorCode] = React.useState<string | null>(null);
  const [ambiguousLinks, setAmbiguousLinks] = React.useState<EntraMappingAmbiguousTransferItem[]>(
    []
  );

  const disabledClientIds = React.useMemo(() => {
    const ids = new Set<string>(siblingClientIds);
    if (mapping?.clientId) {
      ids.add(mapping.clientId);
    }
    return ids;
  }, [mapping?.clientId, siblingClientIds]);

  const loadInspection = React.useCallback(async () => {
    if (!mapping?.mappingId) {
      return;
    }
    setInspecting(true);
    setError(null);
    setErrorCode(null);
    setAmbiguousLinks([]);
    setStrategy(null);
    try {
      const result = await inspectEntraMappingAffectedLinks({
        mappingId: mapping.mappingId,
        managedTenantId: mapping.managedTenantId,
      });
      if ('error' in result) {
        const code = 'code' in result ? (result.code ?? null) : null;
        setInspection(null);
        setError(result.error || t('integrations.entra.sharedDirectory.remap.inspectFailed'));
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
      setTargetClientId(null);
      void loadInspection();
    } else if (!isOpen) {
      setInspection(null);
      setTargetClientId(null);
      setStrategy(null);
      setError(null);
      setErrorCode(null);
      setAmbiguousLinks([]);
    }
  }, [isOpen, loadInspection, mapping?.mappingId]);

  const affectedLinks = inspection?.affectedLinks ?? [];
  const affectedCount = inspection?.affectedLinkCount ?? affectedLinks.length;
  const requiresChoice = affectedCount > 0;
  const hasPendingLinks = affectedLinks.some(
    (link) => link.linkStatus === 'pending_reconciliation'
  );

  const targetValidationError = React.useMemo(() => {
    if (!targetClientId) return null;
    if (mapping?.clientId && targetClientId === mapping.clientId) {
      return t('integrations.entra.sharedDirectory.remap.errors.sameClient');
    }
    if (siblingClientIds.includes(targetClientId)) {
      return t('integrations.entra.sharedDirectory.remap.errors.alreadyMappedSibling');
    }
    return null;
  }, [mapping?.clientId, siblingClientIds, t, targetClientId]);

  const clientDisplay =
    mapping?.clientName?.trim() || t('integrations.entra.tenantMapping.picker.unknownClient');
  const directoryDisplay =
    mapping?.displayName?.trim() ||
    mapping?.primaryDomain?.trim() ||
    t('integrations.entra.sharedDirectory.unnamedDirectory');

  const handleConfirm = React.useCallback(async () => {
    if (!mapping?.mappingId || !targetClientId || targetValidationError) return;
    if (requiresChoice && !strategy) return;

    setSubmitting(true);
    setError(null);
    setErrorCode(null);
    setAmbiguousLinks([]);
    try {
      const result = await remapEntraTenant({
        mappingId: mapping.mappingId,
        managedTenantId: mapping.managedTenantId,
        targetClientId,
        expectedRevision: inspection?.revision ?? mapping.revision ?? null,
        linkReconciliation: requiresChoice ? strategy : null,
      });

      if ('error' in result) {
        const code = 'code' in result ? (result.code ?? null) : null;
        setError(result.error || t('integrations.entra.sharedDirectory.remap.failed'));
        setErrorCode(code);
        const conflictData = ('data' in result ? result.data : undefined) as
          | {
              ambiguousLinks?: EntraMappingAmbiguousTransferItem[];
              affectedLinks?: EntraMappingAffectedLink[];
              affectedLinkCount?: number;
            }
          | undefined;
        if (Array.isArray(conflictData?.ambiguousLinks)) {
          setAmbiguousLinks(conflictData.ambiguousLinks);
        }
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
  }, [
    inspection?.revision,
    mapping,
    onClose,
    onCompleted,
    requiresChoice,
    strategy,
    t,
    targetClientId,
    targetValidationError,
  ]);

  const canConfirm =
    !inspecting &&
    !submitting &&
    Boolean(mapping?.mappingId) &&
    Boolean(inspection) &&
    Boolean(targetClientId) &&
    !targetValidationError &&
    !hasPendingLinks &&
    (!requiresChoice || strategy !== null);

  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-toolbar">
      <Button
        id="entra-remap-dialog-cancel"
        type="button"
        variant="ghost"
        onClick={onClose}
        disabled={submitting}
      >
        {t('integrations.entra.settings.actions.cancel')}
      </Button>
      {errorCode === 'STALE_REVISION' || errorCode === 'REVISION_CONFLICT' ? (
        <Button
          id="entra-remap-dialog-reload"
          type="button"
          variant="outline"
          onClick={() => void loadInspection()}
          disabled={inspecting || submitting}
        >
          {t('integrations.entra.sharedDirectory.actions.reloadLatest')}
        </Button>
      ) : null}
      <Button
        id="entra-remap-dialog-confirm"
        type="button"
        onClick={() => void handleConfirm()}
        disabled={!canConfirm}
      >
        {submitting
          ? t('integrations.entra.sharedDirectory.remap.confirming')
          : t('integrations.entra.sharedDirectory.remap.confirm')}
      </Button>
    </div>
  );

  return (
    <Dialog
      id="entra-mapping-remap-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('integrations.entra.sharedDirectory.remap.title', { client: clientDisplay })}
      className="max-w-xl"
      footer={footer}
    >
      <DialogContent>
        <div className="space-y-field">
          <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile text-sm">
            <p className="font-medium text-[rgb(var(--color-text-700))]">{clientDisplay}</p>
            <p className="text-xs text-muted-foreground">{directoryDisplay}</p>
            <p className="mt-fact text-xs text-muted-foreground">
              {t('integrations.entra.sharedDirectory.remap.siblingNotice')}
            </p>
          </div>

          <div className="space-y-label">
            <Label htmlFor="entra-remap-target-client-picker">
              {t('integrations.entra.sharedDirectory.remap.targetClientLabel')}
            </Label>
            <ClientPicker
              id="entra-remap-target-client-picker"
              searchClients={searchClientsForPicker}
              knownClients={knownClients}
              selectedClientId={targetClientId}
              onSelect={(val) => {
                setTargetClientId(val || null);
                setAmbiguousLinks([]);
                setError(null);
              }}
              disabledClientIds={disabledClientIds}
              disabledTooltip={t(
                'integrations.entra.sharedDirectory.remap.errors.alreadyMappedSibling'
              )}
              filterState="active"
              onFilterStateChange={() => {}}
              clientTypeFilter="all"
              onClientTypeFilterChange={() => {}}
              triggerButtonClassName="w-full bg-[rgb(var(--color-background))] font-normal"
              placeholder={t('integrations.entra.tenantMapping.picker.placeholder')}
              modal={true}
              fitContent={false}
            />
            {targetValidationError ? (
              <p className="text-xs text-destructive" id="entra-remap-target-validation-error">
                {targetValidationError}
              </p>
            ) : null}
          </div>

          {inspecting ? (
            <div
              id="entra-remap-dialog-loading"
              className="flex items-center gap-toolbar text-sm text-muted-foreground"
            >
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>{t('integrations.entra.sharedDirectory.remap.inspecting')}</span>
            </div>
          ) : null}

          {!inspecting && inspection ? (
            affectedCount === 0 ? (
              <p className="text-sm text-muted-foreground" id="entra-remap-no-links">
                {t('integrations.entra.sharedDirectory.remap.noAffectedLinks')}
              </p>
            ) : (
              <div className="space-y-field" id="entra-remap-affected-links">
                <div className="flex items-center justify-between gap-toolbar">
                  <p className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('integrations.entra.sharedDirectory.remap.affectedCount', {
                      count: affectedCount,
                    })}
                  </p>
                  <Badge variant="warning" size="sm">
                    {affectedCount}
                  </Badge>
                </div>

                {hasPendingLinks ? (
                  <div
                    id="entra-remap-pending-warning"
                    className="flex items-start gap-toolbar rounded-md border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] p-tile text-xs text-[rgb(var(--badge-warning-text))]"
                  >
                    <AlertTriangle className="mt-title h-4 w-4 flex-shrink-0" aria-hidden="true" />
                    <span>{t('integrations.entra.sharedDirectory.errors.pendingReconciliation')}</span>
                  </div>
                ) : null}

                <ul className="max-h-36 space-y-fact overflow-y-auto rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-inset text-sm">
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
                  <Label>{t('integrations.entra.sharedDirectory.remap.chooseStrategy')}</Label>
                  <RadioGroup
                    id="entra-remap-strategy"
                    name="entra-remap-strategy"
                    label={t('integrations.entra.sharedDirectory.remap.chooseStrategy')}
                    value={strategy ?? undefined}
                    onChange={(next) => setStrategy(next as EntraRemapLinkReconciliation)}
                    disabled={hasPendingLinks || submitting}
                    options={[
                      {
                        value: 'transfer_to_target',
                        label: t(
                          'integrations.entra.sharedDirectory.reconciliation.transferTitle'
                        ),
                        description: t(
                          'integrations.entra.sharedDirectory.reconciliation.transferDescription'
                        ),
                      },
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

          {ambiguousLinks.length > 0 ? (
            <div
              id="entra-remap-ambiguous-conflicts"
              className="space-y-head rounded-md border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] p-tile text-xs text-[rgb(var(--badge-warning-text))]"
            >
              <p className="font-semibold">
                {t('integrations.entra.sharedDirectory.remap.ambiguousTitle', {
                  count: ambiguousLinks.length,
                })}
              </p>
              <p>{t('integrations.entra.sharedDirectory.remap.ambiguousHint')}</p>
              <ul className="space-y-board-card pt-fact">
                {ambiguousLinks.map((item) => (
                  <li
                    key={item.linkId}
                    className="rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-inset text-[rgb(var(--color-text-700))]"
                  >
                    <p className="font-medium">
                      {readableContactLabel(
                        item,
                        t('integrations.entra.sharedDirectory.unnamedContact')
                      )}
                      {item.email && item.fullName ? (
                        <span className="ml-toolbar font-normal text-muted-foreground">
                          ({item.email})
                        </span>
                      ) : null}
                    </p>
                    <p className="mt-fact text-muted-foreground">
                      {t('integrations.entra.sharedDirectory.remap.ambiguousCandidates', {
                        candidates: item.candidates
                          .map((candidate) => {
                            const label = readableContactLabel(
                              candidate,
                              t('integrations.entra.sharedDirectory.unnamedContact')
                            );
                            return candidate.isInactive
                              ? `${label} (${t('integrations.entra.sharedDirectory.inactiveLabel')})`
                              : label;
                          })
                          .join(', '),
                      })}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {error ? (
            <p className="text-sm text-destructive" id="entra-remap-dialog-error">
              {error}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
