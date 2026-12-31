'use client';

import React, { FormEvent, useCallback, useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';

import { SettingsField, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

import {
  confirmPortalDomainRedirectUrisAction,
  disablePortalDomainAction,
  getPortalDomainStatusAction,
  refreshPortalDomainStatusAction,
  requestPortalDomainRegistrationAction,
  retryPortalDomainRegistrationAction,
} from '@/lib/actions/tenant-actions/portalDomainActions';
import type { PortalDomainStatusResponse } from '@alga-psa/tenancy/actions/tenant-actions/portalDomain.types';
import {
  DEFAULT_PORTAL_DOMAIN_SURFACE,
  PORTAL_DOMAIN_SURFACES,
  normalizePortalDomainSurface,
  type PortalDomainSurface,
} from '@alga-psa/shared/core/portalDomainSurface';
import type { PortalDomainStatus } from '@/models/PortalDomainModel';

// Operator-facing reverse-proxy setup guide for direct-mode (self-hosted) deployments.
const PROXY_SETUP_DOC_URL = 'https://github.com/Nine-Minds/alga-psa/blob/main/docs/features/client-portal/custom-domain-reverse-proxy.md';

interface StatusBadgeConfig {
  label: string;
  variant: BadgeVariant;
}

interface ClientPortalDomainSettingsProps {
  headerAction?: React.ReactNode;
}

type PortalDomainActionError = ActionMessageError | ActionPermissionError;

const STATUS_BADGE_VARIANTS: Record<PortalDomainStatus, BadgeVariant> = {
  pending_dns: 'warning',
  verifying_dns: 'warning',
  dns_failed: 'error',
  pending_certificate: 'warning',
  certificate_issuing: 'warning',
  certificate_failed: 'error',
  pending_redirect_uri: 'warning',
  deploying: 'secondary',
  active: 'success',
  disabled: 'default',
};

function formatTimestamp(value: string | null | undefined): string {
  if (!value) {
    return '—';
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function useStatusBadge() {
  const { t } = useTranslation('msp/settings');
  return (status: PortalDomainStatus | undefined): StatusBadgeConfig => {
    if (!status) {
      return { label: t('clientPortal.domain.badges.unknown'), variant: 'default' };
    }
    const variant = STATUS_BADGE_VARIANTS[status];
    if (!variant) {
      return { label: status.replace(/_/g, ' '), variant: 'default' };
    }
    return {
      label: t(`clientPortal.domain.badges.${status}` as const),
      variant,
    };
  };
}

function resolveErrorMessage(error: unknown, fallback: string): string {
  if (isPortalDomainActionError(error)) {
    return getErrorMessage(error) || fallback;
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return error;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim().length > 0) {
      return message;
    }
  }
  return fallback;
}

function isPortalDomainActionError(value: unknown): value is PortalDomainActionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

const ClientPortalDomainSettings = ({ headerAction }: ClientPortalDomainSettingsProps) => {
  const { t } = useTranslation('msp/settings');
  const getStatusBadge = useStatusBadge();
  const [portalStatus, setPortalStatus] = useState<PortalDomainStatusResponse | null>(null);
  const [portalLoading, setPortalLoading] = useState(true);
  const [domainInput, setDomainInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [confirmingUris, setConfirmingUris] = useState(false);
  const [surfaceInput, setSurfaceInput] = useState<PortalDomainSurface>(DEFAULT_PORTAL_DOMAIN_SURFACE);
  const [portalError, setPortalError] = useState<string | null>(null);

  const onEditDomainIntent = useCallback((_details: { previous: string; next: string }) => {
    // Placeholder – wired once edit workflow is implemented
  }, []);

  const syncPortalStatus = useCallback(async () => {
    setPortalLoading(true);
    try {
      const status = await getPortalDomainStatusAction();
      if (isPortalDomainActionError(status)) {
        const message = resolveErrorMessage(status, t('clientPortal.domain.messages.loadFailed'));
        setPortalError(message);
        toast.error(message);
        return;
      }

      setPortalStatus(status);
      setDomainInput(status.domain ?? '');
      setSurfaceInput(normalizePortalDomainSurface(status.surface));
      setPortalError(null);
    } catch (error) {
      const message = resolveErrorMessage(error, t('clientPortal.domain.messages.loadFailed'));
      setPortalError(message);
      console.error('Failed to load portal domain status:', error);
      toast.error(message);
    } finally {
      setPortalLoading(false);
    }
  }, [t]);

  useEffect(() => {
    syncPortalStatus();
  }, [syncPortalStatus]);

  const handleDomainSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!domainInput.trim()) {
      const message = t('clientPortal.domain.messages.enterDomainFirst');
      setPortalError(message);
      toast.error(message);
      return;
    }

    setSubmitting(true);
    try {
      const result = await requestPortalDomainRegistrationAction({
        domain: domainInput.trim(),
        surface: surfaceInput,
      });
      if (isPortalDomainActionError(result)) {
        const message = resolveErrorMessage(result, t('clientPortal.domain.messages.registerFailed'));
        setPortalError(message);
        toast.error(message);
        return;
      }

      setPortalStatus(result.status);
      setDomainInput(result.status.domain ?? domainInput.trim());
      setSurfaceInput(normalizePortalDomainSurface(result.status.surface ?? surfaceInput));
      setPortalError(null);
      toast.success(t('clientPortal.domain.messages.requestSubmitted'));
    } catch (error: any) {
      const message = resolveErrorMessage(error, t('clientPortal.domain.messages.registerFailed'));
      setPortalError(message);
      console.error('Failed to register portal domain:', error);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const status = await refreshPortalDomainStatusAction();
      if (isPortalDomainActionError(status)) {
        const message = resolveErrorMessage(status, t('clientPortal.domain.messages.refreshFailed'));
        setPortalError(message);
        toast.error(message);
        return;
      }

      setPortalStatus(status);
      setDomainInput(status.domain ?? domainInput);
      setPortalError(null);
    } catch (error) {
      const message = resolveErrorMessage(error, t('clientPortal.domain.messages.refreshFailed'));
      setPortalError(message);
      console.error('Failed to refresh portal domain status:', error);
      toast.error(message);
    } finally {
      setRefreshing(false);
    }
  };

  const handleRetry = async () => {
    setRetrying(true);
    try {
      const status = await retryPortalDomainRegistrationAction();
      if (isPortalDomainActionError(status)) {
        const message = resolveErrorMessage(status, t('clientPortal.domain.messages.retryFailed'));
        setPortalError(message);
        toast.error(message);
        return;
      }

      setPortalStatus(status);
      setDomainInput(status.domain ?? domainInput);
      setPortalError(null);
      toast.success(t('clientPortal.domain.messages.retryQueued'));
    } catch (error: any) {
      const message = resolveErrorMessage(error, t('clientPortal.domain.messages.retryFailed'));
      setPortalError(message);
      console.error('Failed to retry custom domain provisioning:', error);
      toast.error(message);
    } finally {
      setRetrying(false);
    }
  };

  const handleConfirmRedirectUris = async () => {
    setConfirmingUris(true);
    try {
      const status = await confirmPortalDomainRedirectUrisAction();
      if (isPortalDomainActionError(status)) {
        const message = resolveErrorMessage(status, t('clientPortal.domain.messages.confirmUrisFailed'));
        setPortalError(message);
        toast.error(message);
        return;
      }

      setPortalStatus(status);
      setDomainInput(status.domain ?? domainInput);
      setSurfaceInput(normalizePortalDomainSurface(status.surface));
      setPortalError(null);
      toast.success(t('clientPortal.domain.messages.urisConfirmed'));
    } catch (error) {
      const message = resolveErrorMessage(error, t('clientPortal.domain.messages.confirmUrisFailed'));
      setPortalError(message);
      console.error('Failed to confirm SSO redirect URIs:', error);
      toast.error(message);
    } finally {
      setConfirmingUris(false);
    }
  };

  const handleDisable = async () => {
    if (!portalStatus?.domain) {
      return;
    }

    const confirmed = typeof window !== 'undefined'
      ? window.confirm(t('clientPortal.domain.messages.confirmRemove'))
      : true;

    if (!confirmed) {
      return;
    }

    setSubmitting(true);
    try {
      const status = await disablePortalDomainAction();
      if (isPortalDomainActionError(status)) {
        const message = resolveErrorMessage(status, t('clientPortal.domain.messages.disableFailed'));
        setPortalError(message);
        toast.error(message);
        return;
      }

      setPortalStatus(status);
      setDomainInput(status.domain ?? '');
      setSurfaceInput(normalizePortalDomainSurface(status.surface));
      setPortalError(null);
      toast.success(t('clientPortal.domain.messages.removalRequested'));
    } catch (error) {
      const message = resolveErrorMessage(error, t('clientPortal.domain.messages.disableFailed'));
      setPortalError(message);
      console.error('Failed to disable custom domain:', error);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  };

  const badge = getStatusBadge(portalStatus?.status);
  const existingDomain = portalStatus?.domain ?? null;
  const normalizedInput = domainInput.trim();
  const editingExistingDomain = Boolean(existingDomain);
  const currentSurface = normalizePortalDomainSurface(portalStatus?.surface);
  const isDirtySurface = editingExistingDomain && surfaceInput !== currentSurface;
  const isDirtyDomain = editingExistingDomain && (normalizedInput !== existingDomain || isDirtySurface);
  const domainTextChanged = editingExistingDomain && normalizedInput !== existingDomain;
  const surfaceOptions = PORTAL_DOMAIN_SURFACES.map((value) => ({
    value,
    label: t(`clientPortal.domain.surface.options.${value}` as const),
  }));
  const redirectUris = portalStatus?.ssoRedirectUris;
  const showRedirectUriPanel = portalStatus?.status === 'pending_redirect_uri';
  const missingRedirectUris = redirectUris?.missing ?? [];

  const isFailureState = portalStatus?.status === 'dns_failed' || portalStatus?.status === 'certificate_failed';

  // Direct-mode deployments (CE, EE appliance) do their own DNS/TLS/routing via an
  // operator-managed reverse proxy, so the UI shows the proxy contract instead
  // of the hosted CNAME-to-canonical instructions.
  // Keep a missing or unrecognized status/mode neutral.
  const isDirectMode = portalStatus?.mode === 'direct';
  const showNeverSeenWarning = isDirectMode && Boolean(portalStatus?.neverSeenOnHost);
  const proxyTargetHost = portalStatus?.domain ?? t('clientPortal.domain.checklist.canonicalHostFallback');

  return (
    <>
      <SettingsSection
        title={(
          <span className="flex flex-wrap items-center gap-2">
            {t('clientPortal.domain.title')}
            <Badge variant={badge.variant}>{badge.label}</Badge>
          </span>
        )}
        description={(
          <>
            {t('clientPortal.domain.description')}
            {portalStatus?.mode === 'temporal' && <> {t('clientPortal.domain.hostedTlsNote')}</>}
            {isDirectMode && <> {t('clientPortal.domain.appliance.tlsNote')}</>}
          </>
        )}
        actions={headerAction}
      >
        {portalError && (
          <Alert
            variant="destructive"
            data-automation-id="client-portal-domain-error"
          >
            <AlertDescription>{portalError}</AlertDescription>
          </Alert>
        )}
        {portalLoading ? (
          <div className="space-y-field">
            <div className="h-5 w-48 animate-pulse rounded skeleton-fill" />
            <div className="h-24 animate-pulse rounded skeleton-fill" />
          </div>
        ) : (
          <>
            <SettingsField label={t('clientPortal.domain.currentStatus')}>
              <div className="space-y-fact">
                <div className="text-sm">
                  {portalStatus?.domain ? (
                    <span className="font-semibold">{portalStatus.domain}</span>
                  ) : (
                    <span className="text-muted-foreground">{t('clientPortal.domain.noDomainConfigured')}</span>
                  )}
                </div>
                {portalStatus?.domain && (
                  <p className="text-sm text-muted-foreground" data-automation-id="client-portal-domain-current-surface">
                    {t('clientPortal.domain.surface.current', {
                      value: t(`clientPortal.domain.surface.options.${currentSurface}` as const),
                    })}
                  </p>
                )}
                <p className="text-sm text-muted-foreground">
                  {portalStatus?.statusMessage || t('clientPortal.domain.defaultStatusMessage')}
                </p>
                <p className="text-sm text-muted-foreground">
                  {t('clientPortal.domain.lastChecked', { value: formatTimestamp(portalStatus?.lastCheckedAt) })}
                </p>
                {editingExistingDomain && (
                  <Alert variant="warning" showIcon={false} className="text-xs">
                    <AlertDescription>
                      {domainTextChanged ? (
                        <span>
                          {t('clientPortal.domain.updatingDomainPrefix')}
                          <strong>{normalizedInput || '—'}</strong>
                          {t('clientPortal.domain.updatingDomainSuffix')}
                        </span>
                      ) : isDirtySurface ? (
                        <span>{t('clientPortal.domain.surface.updatingSurface')}</span>
                      ) : (
                        <span>
                          {t('clientPortal.domain.editInstructions')}
                        </span>
                      )}
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            </SettingsField>

            <SettingsRow>
              <Button
                id="client-portal-domain-refresh"
                variant="outline"
                onClick={handleRefresh}
                disabled={submitting || refreshing || retrying}
              >
                {refreshing ? t('clientPortal.domain.actions.refreshing') : t('clientPortal.domain.actions.refresh')}
              </Button>
              {isFailureState && (
                <Button
                  id="client-portal-domain-retry"
                  variant="outline"
                  onClick={handleRetry}
                  disabled={submitting || retrying}
                >
                  {retrying ? t('clientPortal.domain.actions.retrying') : t('clientPortal.domain.actions.retry')}
                </Button>
              )}
            </SettingsRow>

            <form className="space-y-field" onSubmit={handleDomainSubmit}>
              <SettingsField
                label={t('clientPortal.domain.form.label')}
                htmlFor="client-portal-domain-input"
                help={isDirectMode ? t('clientPortal.domain.appliance.helpText') : (
                  <>
                    {t('clientPortal.domain.form.helpTextPrefix')}
                    <code className="rounded bg-[rgb(var(--color-border-200))] px-1 py-0.5">{portalStatus?.canonicalHost}</code>
                    {t('clientPortal.domain.form.helpTextSuffix')}
                  </>
                )}
              >
                <SettingsRow>
                  <Input
                    id="client-portal-domain-input"
                    value={domainInput}
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      setDomainInput(nextValue);
                      if (editingExistingDomain && existingDomain && nextValue.trim() !== existingDomain) {
                        onEditDomainIntent({ previous: existingDomain, next: nextValue.trim() });
                      }
                    }}
                    placeholder={t('clientPortal.domain.form.placeholder')}
                    disabled={submitting}
                    autoComplete="off"
                    containerClassName="min-w-[12rem] flex-1"
                  />
                  <Button
                    id="client-portal-domain-submit"
                    type="submit"
                    disabled={
                      submitting
                      || (!editingExistingDomain && !normalizedInput)
                      || (editingExistingDomain && !isDirtyDomain)
                    }
                  >
                    {submitting
                      ? t('clientPortal.domain.actions.submitting')
                    : editingExistingDomain
                      ? isDirtyDomain
                        ? t('clientPortal.domain.actions.updateDomain')
                        : t('clientPortal.domain.actions.saveDomain')
                      : t('clientPortal.domain.actions.saveDomain')}
                  </Button>
                  {editingExistingDomain && isDirtyDomain && (
                    <Button
                      id="client-portal-domain-cancel-edit"
                      type="button"
                      variant="ghost"
                      onClick={() => setDomainInput(existingDomain ?? '')}
                      disabled={submitting}
                    >
                      {t('clientPortal.domain.actions.cancelEdit')}
                    </Button>
                  )}
                </SettingsRow>
              </SettingsField>
              <SettingsField
                help={(
                  <span data-automation-id="client-portal-domain-surface-help">
                    {t(`clientPortal.domain.surface.descriptions.${surfaceInput}` as const)}
                  </span>
                )}
              >
                <CustomSelect
                  id="client-portal-domain-surface"
                  label={t('clientPortal.domain.surface.label')}
                  containerClassName="mb-0"
                  options={surfaceOptions}
                  value={surfaceInput}
                  onValueChange={(value) => setSurfaceInput(normalizePortalDomainSurface(value))}
                  disabled={submitting}
                />
              </SettingsField>
            </form>

            {showRedirectUriPanel && (
              <Alert variant="warning" className="text-sm" data-automation-id="client-portal-domain-redirect-uris">
                <AlertDescription>
                  <div className="space-y-2">
                    <div className="font-medium">{t('clientPortal.domain.redirectUris.title')}</div>
                    <p>{t('clientPortal.domain.redirectUris.description')}</p>
                    {missingRedirectUris.length > 0 && (
                      <div>
                        <div className="text-xs font-medium">{t('clientPortal.domain.redirectUris.listLabel')}</div>
                        <ul className="mt-1 space-y-1">
                          {missingRedirectUris.map((uri) => (
                            <li key={uri}>
                              <code className="break-all rounded bg-[rgb(var(--color-border-200))] px-1 py-0.5">{uri}</code>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {redirectUris?.canSelfConfirm ? (
                      <Button
                        id="client-portal-domain-confirm-redirect-uris"
                        type="button"
                        size="sm"
                        onClick={handleConfirmRedirectUris}
                        disabled={submitting || refreshing || retrying || confirmingUris}
                      >
                        {confirmingUris
                          ? t('clientPortal.domain.actions.confirmingUris')
                          : t('clientPortal.domain.actions.confirmUris')}
                      </Button>
                    ) : (
                      <p className="text-xs">{t('clientPortal.domain.redirectUris.contactSupport')}</p>
                    )}
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {showNeverSeenWarning && (
              <Alert variant="warning" className="text-sm" data-automation-id="client-portal-domain-never-seen-warning">
                <AlertDescription>
                  {t('clientPortal.domain.appliance.neverSeenWarning', { domain: portalStatus?.domain ?? '' })}
                </AlertDescription>
              </Alert>
            )}

            {isDirectMode ? (
              <div className="rounded border border-dashed border-border p-tile text-sm text-muted-foreground">
                <div className="font-medium text-foreground">{t('clientPortal.domain.appliance.checklistTitle')}</div>
                <ol className="mt-2 list-decimal space-y-2 pl-4">
                  <li>
                    {t('clientPortal.domain.appliance.step1Prefix')}
                    <code className="rounded bg-[rgb(var(--color-border-200))] px-1 py-0.5">{proxyTargetHost}</code>
                    {t('clientPortal.domain.appliance.step1Suffix')}
                  </li>
                  <li>{t('clientPortal.domain.appliance.step2')}</li>
                  <li>{t('clientPortal.domain.appliance.step3')}</li>
                  <li>{t('clientPortal.domain.appliance.step4')}</li>
                </ol>
                <a
                  href={PROXY_SETUP_DOC_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-3 inline-block text-blue-600 underline"
                  data-automation-id="client-portal-domain-proxy-doc-link"
                >
                  {t('clientPortal.domain.appliance.docLinkText')}
                </a>
              </div>
            ) : (
              <div className="rounded border border-dashed border-border p-tile text-sm text-muted-foreground">
                <div className="font-medium text-foreground">{t('clientPortal.domain.checklist.title')}</div>
                <ol className="mt-2 list-decimal space-y-2 pl-4">
                  <li>
                    {t('clientPortal.domain.checklist.step1Prefix')}
                    <code className="rounded bg-[rgb(var(--color-border-200))] px-1 py-0.5">{portalStatus?.canonicalHost ?? t('clientPortal.domain.checklist.canonicalHostFallback')}</code>
                    {t('clientPortal.domain.checklist.step1Suffix')}
                  </li>
                  <li>{t('clientPortal.domain.checklist.step2')}</li>
                  <li>
                    {t('clientPortal.domain.checklist.step3')}
                  </li>
                </ol>
              </div>
            )}
          </>
        )}
      </SettingsSection>

      {!portalLoading && portalStatus?.domain && (
        <SettingsSection tone="danger" title={t('clientPortal.domain.actions.removeDomain')}>
          <Button
            id="client-portal-domain-remove"
            variant="destructive"
            onClick={handleDisable}
            disabled={submitting}
          >
            {t('clientPortal.domain.actions.removeDomain')}
          </Button>
        </SettingsSection>
      )}
    </>
  );
};

export default ClientPortalDomainSettings;
