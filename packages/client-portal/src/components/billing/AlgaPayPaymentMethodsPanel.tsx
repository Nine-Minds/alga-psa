'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { ExternalLink, ShieldCheck, Ban, Save } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  UserFacingError,
  userFacingErrorMessage,
} from '@alga-psa/ui/lib/errorHandling';
import { currencyFractionDigits } from '@alga-psa/core';
import {
  getClientPortalAlgaPayOverviewAction,
  revokeClientPortalAlgaPayConsentAction,
  startClientPortalAlgaPaySessionAction,
  updateClientPortalAlgaPayPolicyAction,
} from '../../actions';
import { usePortalDateFormatter } from './usePortalDateFormatter';

export interface AlgaPayPortalProfileItem {
  billingProfileId: string;
  profileName: string;
  isDefault: boolean;
  hasDirectMandate: boolean;
  consentStatus: 'none' | 'pending' | 'active' | 'revoked';
  method: 'ach_debit' | 'card' | null;
  maskedLabel: string | null;
  maxAmountMinor: number | null;
  currencyCode: string;
  scheduleTiming: 'due_date' | 'finalization';
  advanceNoticeDays: number;
  nextAttemptAt: string | null;
  authorizedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  canManage: boolean;
  canAuthorizeAutopay: boolean;
}

interface PolicyDraft {
  maxAmountMajor: number | undefined;
  scheduleTiming: 'due_date' | 'finalization';
  advanceNoticeDays: string;
}

const isActionErr = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

function minorToMajor(minor: number | null, currencyCode: string): number | undefined {
  if (minor === null || !Number.isFinite(minor)) return undefined;
  const digits = currencyFractionDigits(currencyCode || undefined);
  return minor / Math.pow(10, digits);
}

function majorToMinor(major: number | undefined, currencyCode: string): number | null {
  if (major === undefined || !Number.isFinite(major) || major <= 0) return null;
  const digits = currencyFractionDigits(currencyCode || undefined);
  return Math.round(major * Math.pow(10, digits));
}

function consentBadgeVariant(
  status: AlgaPayPortalProfileItem['consentStatus'],
): 'success' | 'warning' | 'error' | 'secondary' {
  switch (status) {
    case 'active':
      return 'success';
    case 'pending':
      return 'warning';
    case 'revoked':
      return 'error';
    default:
      return 'secondary';
  }
}

export interface AlgaPayPaymentMethodsPanelAvailability {
  resolved: boolean;
  available: boolean;
  coveredProfileIds: string[];
}

export interface AlgaPayPaymentMethodsPanelProps {
  onAvailabilityChange?: (state: AlgaPayPaymentMethodsPanelAvailability) => void;
}

export default function AlgaPayPaymentMethodsPanel({
  onAvailabilityChange,
}: AlgaPayPaymentMethodsPanelProps = {}) {
  const { t } = useTranslation('client-portal');
  const { t: tCommon } = useTranslation('common');
  const { money, currencyCode: tenantCurrency } = useCurrencyFormat();
  const { formatDate } = usePortalDateFormatter();

  const [available, setAvailable] = useState(false);
  const [profiles, setProfiles] = useState<AlgaPayPortalProfileItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, PolicyDraft>>({});
  const [loading, setLoading] = useState(true);
  const [busyProfileId, setBusyProfileId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<AlgaPayPortalProfileItem | null>(null);
  const [hostedSessionDialog, setHostedSessionDialog] = useState<{
    profileName: string;
    hostedUrl: string;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const result = await getClientPortalAlgaPayOverviewAction();
      if (isActionErr(result)) {
        setAvailable(false);
        setProfiles([]);
        onAvailabilityChange?.({ resolved: true, available: false, coveredProfileIds: [] });
        return;
      }
      setAvailable(result.available);
      setProfiles(result.profiles);
      const coveredProfileIds = result.available
        ? result.profiles.filter((p) => !p.hasDirectMandate).map((p) => p.billingProfileId)
        : [];
      onAvailabilityChange?.({
        resolved: true,
        available: result.available,
        coveredProfileIds,
      });
      setDrafts(
        Object.fromEntries(
          result.profiles.map((p) => {
            const effCurrency = p.currencyCode || result.defaultCurrency || tenantCurrency;
            return [
              p.billingProfileId,
              {
                maxAmountMajor: minorToMajor(p.maxAmountMinor, effCurrency),
                scheduleTiming: p.scheduleTiming,
                advanceNoticeDays: String(p.advanceNoticeDays),
              },
            ];
          }),
        ),
      );
    } catch (error) {
      setAvailable(false);
      setProfiles([]);
      onAvailabilityChange?.({ resolved: true, available: false, coveredProfileIds: [] });
      setErrorMessage(
        userFacingErrorMessage(
          error,
          t('account.billing.algapay.loadError', { defaultValue: 'Unable to load AlgaPay payment settings.' }),
        ),
      );
    } finally {
      setLoading(false);
    }
  }, [tenantCurrency, onAvailabilityChange]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleStartHostedSession = async (
    profile: AlgaPayPortalProfileItem,
    purpose: 'manage_methods' | 'autopay_authorization',
  ) => {
    setBusyProfileId(profile.billingProfileId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result = await startClientPortalAlgaPaySessionAction({
        billingProfileId: profile.billingProfileId,
        purpose,
      });
      if (isActionErr(result)) {
        throw new UserFacingError(getErrorMessage(result));
      }
      setHostedSessionDialog({
        profileName: profile.profileName,
        hostedUrl: result.hostedUrl,
      });
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(result.hostedUrl, '_blank', 'noopener,noreferrer');
      }
      await load();
    } catch (error) {
      setErrorMessage(
        userFacingErrorMessage(
          error,
          t('account.billing.algapay.sessionError', {
            defaultValue: 'Could not open hosted payment method management. Please try again.',
          }),
        ),
      );
    } finally {
      setBusyProfileId(null);
    }
  };

  const handleSavePolicy = async (profile: AlgaPayPortalProfileItem) => {
    const draft = drafts[profile.billingProfileId];
    if (!draft) return;
    const effCurrency = profile.currencyCode || tenantCurrency;
    const parsedNotice = Number.parseInt(draft.advanceNoticeDays, 10);
    if (!Number.isInteger(parsedNotice) || parsedNotice < 0 || parsedNotice > 30) {
      setErrorMessage(
        t('account.billing.algapay.invalidNoticeDays', {
          defaultValue: 'Advance notice must be between 0 and 30 days.',
        }),
      );
      return;
    }

    setBusyProfileId(profile.billingProfileId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result = await updateClientPortalAlgaPayPolicyAction({
        billingProfileId: profile.billingProfileId,
        maxAmountMinor: majorToMinor(draft.maxAmountMajor, effCurrency),
        scheduleTiming: draft.scheduleTiming,
        advanceNoticeDays: parsedNotice,
      });
      if (isActionErr(result)) {
        throw new UserFacingError(getErrorMessage(result));
      }
      setStatusMessage(
        t('account.billing.algapay.policySaved', {
          profile: profile.profileName,
          defaultValue: 'Auto-pay preferences updated for {{profile}}.',
        }),
      );
      await load();
    } catch (error) {
      setErrorMessage(
        userFacingErrorMessage(
          error,
          t('account.billing.algapay.policyError', {
            defaultValue: 'Could not update auto-pay preferences.',
          }),
        ),
      );
    } finally {
      setBusyProfileId(null);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget) return;
    setBusyProfileId(revokeTarget.billingProfileId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result = await revokeClientPortalAlgaPayConsentAction({
        billingProfileId: revokeTarget.billingProfileId,
        reason: 'Payer revoked consent in client portal',
      });
      if (isActionErr(result)) {
        throw new UserFacingError(getErrorMessage(result));
      }
      setStatusMessage(
        t('account.billing.algapay.revokedSuccess', {
          profile: revokeTarget.profileName,
          defaultValue: 'Auto-pay consent revoked for {{profile}}.',
        }),
      );
      setRevokeTarget(null);
      await load();
    } catch (error) {
      setErrorMessage(
        userFacingErrorMessage(
          error,
          t('account.billing.algapay.revokeError', {
            defaultValue: 'Could not revoke auto-pay consent.',
          }),
        ),
      );
    } finally {
      setBusyProfileId(null);
    }
  };

  if (loading) {
    return (
      <p className="text-sm text-muted-foreground">
        {t('account.billing.algapay.loading', {
          defaultValue: 'Loading AlgaPay payment settings…',
        })}
      </p>
    );
  }

  // Only render AlgaPay cards for profiles without an existing direct-provider mandate.
  const algaPayProfiles = profiles.filter((p) => !p.hasDirectMandate);
  if (!available || algaPayProfiles.length === 0) {
    return null;
  }

  return (
    <div id="portal-algapay-payment-methods" className="space-y-block">
      {statusMessage && (
        <Alert id="portal-algapay-status-alert">
          <AlertDescription>{statusMessage}</AlertDescription>
        </Alert>
      )}
      {errorMessage && (
        <Alert id="portal-algapay-error-alert" variant="destructive">
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      )}

      {algaPayProfiles.map((profile) => {
        const draft = drafts[profile.billingProfileId] ?? {
          maxAmountMajor: minorToMajor(profile.maxAmountMinor, profile.currencyCode || tenantCurrency),
          scheduleTiming: profile.scheduleTiming,
          advanceNoticeDays: String(profile.advanceNoticeDays),
        };
        const effCurrency = profile.currencyCode || tenantCurrency;
        const isBusy = busyProfileId === profile.billingProfileId;

        const consentLabel =
          profile.consentStatus === 'active'
            ? t('account.billing.algapay.status.active', { defaultValue: 'Active' })
            : profile.consentStatus === 'pending'
              ? t('account.billing.algapay.status.pending', { defaultValue: 'Pending authorization' })
              : profile.consentStatus === 'revoked'
                ? t('account.billing.algapay.status.revoked', { defaultValue: 'Revoked' })
                : t('account.billing.algapay.status.none', { defaultValue: 'Not enrolled' });

        const methodKindLabel =
          profile.method === 'ach_debit'
            ? t('account.billing.algapay.method.achDebit', { defaultValue: 'ACH bank debit' })
            : profile.method === 'card'
              ? t('account.billing.algapay.method.card', { defaultValue: 'Card' })
              : null;

        return (
          <Card key={profile.billingProfileId} className="border-border">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-toolbar">
                <CardTitle className="flex items-center gap-toolbar text-base">
                  <ShieldCheck className="h-4 w-4 text-primary" />
                  <span>
                    {t('account.billing.algapay.cardTitle', {
                      profile: profile.profileName,
                      defaultValue: 'Saved methods & auto-pay · {{profile}}',
                    })}
                  </span>
                </CardTitle>
                <Badge variant={consentBadgeVariant(profile.consentStatus)}>{consentLabel}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('account.billing.algapay.hostedNotice', {
                  defaultValue:
                    'Payment details are entered and stored exclusively on AlgaPay’s secure hosted surface.',
                })}
              </p>
            </CardHeader>

            <CardContent className="space-y-field">
              <dl className="grid grid-cols-1 gap-field rounded-md border border-border bg-muted/30 p-tile text-sm sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('account.billing.algapay.fields.savedMethod', { defaultValue: 'Saved method' })}
                  </dt>
                  <dd className="font-medium text-foreground">
                    {profile.maskedLabel
                      ? `${profile.maskedLabel}${methodKindLabel ? ` (${methodKindLabel})` : ''}`
                      : t('account.billing.algapay.fields.noMethod', { defaultValue: 'None saved' })}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('account.billing.algapay.fields.approvalCap', { defaultValue: 'Approval cap' })}
                  </dt>
                  <dd className="font-medium text-foreground">
                    {profile.maxAmountMinor !== null
                      ? money(profile.maxAmountMinor, effCurrency)
                      : t('account.billing.algapay.fields.noCap', { defaultValue: 'No cap' })}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('account.billing.algapay.fields.schedule', { defaultValue: 'Schedule & notice' })}
                  </dt>
                  <dd className="font-medium text-foreground">
                    {profile.scheduleTiming === 'finalization'
                      ? t('account.billing.algapay.timing.finalizationSummary', {
                          days: profile.advanceNoticeDays,
                          defaultValue: 'On finalization ({{days}}d notice)',
                        })
                      : t('account.billing.algapay.timing.dueDateSummary', {
                          days: profile.advanceNoticeDays,
                          defaultValue: 'On due date ({{days}}d notice)',
                        })}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('account.billing.algapay.fields.nextAttempt', { defaultValue: 'Next scheduled attempt' })}
                  </dt>
                  <dd className="font-medium text-foreground">
                    {profile.nextAttemptAt
                      ? formatDate(profile.nextAttemptAt)
                      : t('account.billing.algapay.fields.noScheduledAttempt', { defaultValue: 'None scheduled' })}
                  </dd>
                </div>
              </dl>

              <div className="grid grid-cols-1 gap-field sm:grid-cols-3">
                <div>
                  <CurrencyInput
                    id={`portal-algapay-cap-${profile.billingProfileId}`}
                    label={t('account.billing.algapay.controls.approvalCap', {
                      defaultValue: 'Approval cap (optional)',
                    })}
                    value={draft.maxAmountMajor}
                    currencyCode={effCurrency || undefined}
                    disabled={isBusy}
                    placeholder={t('account.billing.algapay.fields.noCap', { defaultValue: 'No cap' })}
                    onChange={(val) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [profile.billingProfileId]: { ...draft, maxAmountMajor: val },
                      }))
                    }
                  />
                  <p className="mt-help text-xs text-muted-foreground">
                    {t('account.billing.algapay.controls.approvalCapHelp', {
                      defaultValue: 'Invoices above this amount require explicit payer approval.',
                    })}
                  </p>
                </div>

                <div>
                  <Label htmlFor={`portal-algapay-timing-${profile.billingProfileId}`}>
                    {t('account.billing.algapay.controls.scheduleTiming', {
                      defaultValue: 'Charge timing',
                    })}
                  </Label>
                  <CustomSelect
                    id={`portal-algapay-timing-${profile.billingProfileId}`}
                    value={draft.scheduleTiming}
                    disabled={isBusy}
                    onValueChange={(value) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [profile.billingProfileId]: {
                          ...draft,
                          scheduleTiming: value === 'finalization' ? 'finalization' : 'due_date',
                        },
                      }))
                    }
                    options={[
                      {
                        value: 'due_date',
                        label: t('account.billing.algapay.timing.dueDate', {
                          defaultValue: 'On invoice due date',
                        }),
                      },
                      {
                        value: 'finalization',
                        label: t('account.billing.algapay.timing.finalization', {
                          defaultValue: 'Upon finalization',
                        }),
                      },
                    ]}
                  />
                </div>

                <div>
                  <NumericInput
                    id={`portal-algapay-notice-${profile.billingProfileId}`}
                    label={t('account.billing.algapay.controls.advanceNotice', {
                      defaultValue: 'Advance notice (days)',
                    })}
                    disabled={isBusy}
                    maxDecimals={0}
                    min={0}
                    max={30}
                    value={textToNumber(draft.advanceNoticeDays)}
                    onChange={(value) => setDrafts((prev) => ({
                      ...prev,
                      [profile.billingProfileId]: { ...draft, advanceNoticeDays: numberToText(value) },
                    }))
                    }
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-toolbar">
                {profile.canManage && (
                  <Button
                    id={`portal-algapay-launch-hosted-${profile.billingProfileId}`}
                    variant="default"
                    disabled={isBusy}
                    onClick={() =>
                      void handleStartHostedSession(
                        profile,
                        profile.canAuthorizeAutopay ? 'autopay_authorization' : 'manage_methods',
                      )
                    }
                  >
                    <ExternalLink className="mr-toolbar h-4 w-4" />
                    {profile.consentStatus === 'active'
                      ? t('account.billing.algapay.actions.manageHosted', {
                          defaultValue: 'Manage saved method on AlgaPay',
                        })
                      : t('account.billing.algapay.actions.setupHosted', {
                          defaultValue: 'Set up saved method & auto-pay',
                        })}
                  </Button>
                )}

                <Button
                  id={`portal-algapay-save-policy-${profile.billingProfileId}`}
                  variant="outline"
                  disabled={isBusy}
                  onClick={() => void handleSavePolicy(profile)}
                >
                  <Save className="mr-toolbar h-4 w-4" />
                  {t('account.billing.algapay.actions.savePolicy', {
                    defaultValue: 'Save auto-pay settings',
                  })}
                </Button>

                {profile.consentStatus === 'active' && (
                  <Button
                    id={`portal-algapay-revoke-${profile.billingProfileId}`}
                    variant="outline"
                    disabled={isBusy}
                    onClick={() => setRevokeTarget(profile)}
                  >
                    <Ban className="mr-toolbar h-4 w-4" />
                    {t('account.billing.algapay.actions.revokeConsent', {
                      defaultValue: 'Revoke consent',
                    })}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        );
      })}

      <Dialog
        id="portal-algapay-revoke-dialog"
        isOpen={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        title={t('account.billing.algapay.revokeDialog.title', {
          defaultValue: 'Revoke auto-pay consent',
        })}
        className="max-w-md"
      >
        <DialogContent>
          <p className="text-sm text-muted-foreground">
            {t('account.billing.algapay.revokeDialog.body', {
              profile: revokeTarget?.profileName ?? '',
              defaultValue:
                'Revoking auto-pay consent for {{profile}} stops future automatic debits immediately. You can still pay invoices manually through the hosted payment link.',
            })}
          </p>
        </DialogContent>
        <DialogFooter>
          <Button
            id="portal-algapay-revoke-cancel"
            variant="outline"
            disabled={Boolean(busyProfileId)}
            onClick={() => setRevokeTarget(null)}
          >
            {tCommon('common.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id="portal-algapay-revoke-confirm"
            variant="destructive"
            disabled={Boolean(busyProfileId)}
            onClick={() => void handleConfirmRevoke()}
          >
            {t('account.billing.algapay.actions.revokeConsent', {
              defaultValue: 'Revoke consent',
            })}
          </Button>
        </DialogFooter>
      </Dialog>

      <Dialog
        id="portal-algapay-hosted-session-dialog"
        isOpen={Boolean(hostedSessionDialog)}
        onClose={() => setHostedSessionDialog(null)}
        title={t('account.billing.algapay.hostedDialog.title', {
          defaultValue: 'AlgaPay hosted setup link',
        })}
        className="max-w-lg"
      >
        <DialogContent className="space-y-field">
          <p className="text-sm text-muted-foreground">
            {t('account.billing.algapay.hostedDialog.body', {
              profile: hostedSessionDialog?.profileName ?? '',
              defaultValue:
                'Continue on AlgaPay’s hosted surface to manage saved payment methods and auto-pay authorization for {{profile}}.',
            })}
          </p>
          <Input
            id="portal-algapay-hosted-url-input"
            readOnly
            value={hostedSessionDialog?.hostedUrl ?? ''}
            onFocus={(event) => event.currentTarget.select()}
          />
        </DialogContent>
        <DialogFooter>
          <Button
            id="portal-algapay-hosted-close"
            variant="outline"
            onClick={() => setHostedSessionDialog(null)}
          >
            {tCommon('common.close', { defaultValue: 'Close' })}
          </Button>
          {hostedSessionDialog && (
            <Button
              id="portal-algapay-hosted-open"
              onClick={() => {
                window.open(hostedSessionDialog.hostedUrl, '_blank', 'noopener,noreferrer');
              }}
            >
              <ExternalLink className="mr-toolbar h-4 w-4" />
              {t('account.billing.algapay.hostedDialog.open', {
                defaultValue: 'Open hosted page',
              })}
            </Button>
          )}
        </DialogFooter>
      </Dialog>
    </div>
  );
}
