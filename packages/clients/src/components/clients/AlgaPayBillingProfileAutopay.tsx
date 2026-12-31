'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Ban, Copy, ExternalLink, Save, ShieldCheck } from 'lucide-react';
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
} from '@alga-psa/ui/lib/errorHandling';
import { currencyFractionDigits } from '@alga-psa/core/formatters';
import { toast } from 'react-hot-toast';
import {
  getMspBillingProfileAlgaPaySettingsAction,
  revokeMspBillingProfileAlgaPayConsentAction,
  startMspBillingProfileAlgaPaySessionAction,
  updateMspBillingProfileAlgaPayPolicyAction,
} from '../../actions/algapayBillingProfileActions';
import type { MspAlgaPayBillingProfileOverview } from '../../lib/algapayProfileHelper';

interface AlgaPayBillingProfileAutopayProps {
  clientId: string;
  billingProfileId: string;
  profileName: string;
}

const isReturnedError = (value: unknown) =>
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

function statusBadgeVariant(
  status: MspAlgaPayBillingProfileOverview['consentStatus'],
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

export function AlgaPayBillingProfileAutopay({
  clientId,
  billingProfileId,
  profileName,
}: AlgaPayBillingProfileAutopayProps) {
  const { t } = useTranslation('msp/clients');
  const { money, currencyCode: tenantCurrency } = useCurrencyFormat();

  const [overview, setOverview] = useState<MspAlgaPayBillingProfileOverview | null>(null);
  const [maxAmountMajor, setMaxAmountMajor] = useState<number | undefined>(undefined);
  const [scheduleTiming, setScheduleTiming] = useState<'due_date' | 'finalization'>('due_date');
  const [advanceNoticeDays, setAdvanceNoticeDays] = useState('3');
  const [busy, setBusy] = useState(false);
  const [setupUrl, setSetupUrl] = useState<string | null>(null);
  const [revokeDialogOpen, setRevokeDialogOpen] = useState(false);

  const syncForm = useCallback(
    (data: MspAlgaPayBillingProfileOverview) => {
      const effCurrency = data.currencyCode || tenantCurrency;
      setMaxAmountMajor(minorToMajor(data.maxAmountMinor, effCurrency));
      setScheduleTiming(data.scheduleTiming);
      setAdvanceNoticeDays(String(data.advanceNoticeDays));
    },
    [tenantCurrency],
  );

  const reload = useCallback(async () => {
    try {
      const result = await getMspBillingProfileAlgaPaySettingsAction({
        clientId,
        billingProfileId,
      });
      if (isReturnedError(result)) {
        setOverview(null);
        return;
      }
      setOverview(result);
      syncForm(result);
    } catch {
      setOverview(null);
    }
  }, [clientId, billingProfileId, syncForm]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Keep existing direct-provider mandates untouched (ClientAutopaySettings owns them).
  if (!overview || !overview.available || overview.hasDirectMandate) {
    return null;
  }

  const effCurrency = overview.currencyCode || tenantCurrency;

  const handleCopyHostedLink = async () => {
    setBusy(true);
    try {
      const result = await startMspBillingProfileAlgaPaySessionAction({
        clientId,
        billingProfileId,
        purpose: overview.canAuthorizeAutopay ? 'autopay_authorization' : 'manage_methods',
      });
      if (isReturnedError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(result.hostedUrl);
        toast.success(
          t('clientAlgaPayAutopay.linkCopied', {
            defaultValue: 'AlgaPay hosted setup link copied',
          }),
        );
      } catch {
        setSetupUrl(result.hostedUrl);
      }
      await reload();
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handleSavePolicy = async () => {
    const parsedNotice = Number.parseInt(advanceNoticeDays, 10);
    if (!Number.isInteger(parsedNotice) || parsedNotice < 0 || parsedNotice > 30) {
      toast.error(
        t('clientAlgaPayAutopay.invalidNoticeDays', {
          defaultValue: 'Advance notice must be between 0 and 30 days.',
        }),
      );
      return;
    }
    setBusy(true);
    try {
      const result = await updateMspBillingProfileAlgaPayPolicyAction({
        clientId,
        billingProfileId,
        maxAmountMinor: majorToMinor(maxAmountMajor, effCurrency),
        scheduleTiming,
        advanceNoticeDays: parsedNotice,
      });
      if (isReturnedError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      setOverview(result);
      syncForm(result);
      toast.success(
        t('clientAlgaPayAutopay.policySaved', {
          defaultValue: 'AlgaPay auto-pay policy saved',
        }),
      );
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeConsent = async () => {
    setBusy(true);
    try {
      const result = await revokeMspBillingProfileAlgaPayConsentAction({
        clientId,
        billingProfileId,
        reason: 'Revoked from MSP billing profile',
      });
      if (isReturnedError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      setOverview(result);
      syncForm(result);
      setRevokeDialogOpen(false);
      toast.success(
        t('clientAlgaPayAutopay.revoked', {
          defaultValue: 'AlgaPay auto-pay consent revoked',
        }),
      );
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const statusLabel =
    overview.consentStatus === 'active'
      ? t('clientAlgaPayAutopay.status.active', { defaultValue: 'Active' })
      : overview.consentStatus === 'pending'
        ? t('clientAlgaPayAutopay.status.pending', { defaultValue: 'Pending authorization' })
        : overview.consentStatus === 'revoked'
          ? t('clientAlgaPayAutopay.status.revoked', { defaultValue: 'Revoked' })
          : t('clientAlgaPayAutopay.status.none', { defaultValue: 'Not enrolled' });

  return (
    <>
      <Card className="mt-block border-border">
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-toolbar">
            <CardTitle className="flex items-center gap-toolbar text-base">
              <ShieldCheck className="h-4 w-4 text-primary" />
              <span>
                {t('clientAlgaPayAutopay.title', {
                  profile: profileName,
                  defaultValue: 'AlgaPay saved methods & auto-pay · {{profile}}',
                })}
              </span>
            </CardTitle>
            <Badge variant={statusBadgeVariant(overview.consentStatus)}>{statusLabel}</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-field">
          <dl className="grid grid-cols-1 gap-field rounded-md border border-border bg-muted/30 p-tile text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">
                {t('clientAlgaPayAutopay.fields.method', { defaultValue: 'Saved method' })}
              </dt>
              <dd className="font-medium text-foreground">
                {overview.maskedLabel ??
                  t('clientAlgaPayAutopay.fields.noMethod', { defaultValue: 'None saved' })}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                {t('clientAlgaPayAutopay.fields.cap', { defaultValue: 'Approval cap' })}
              </dt>
              <dd className="font-medium text-foreground">
                {overview.maxAmountMinor !== null
                  ? money(overview.maxAmountMinor, effCurrency)
                  : t('clientAlgaPayAutopay.fields.noCap', { defaultValue: 'No cap' })}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                {t('clientAlgaPayAutopay.fields.schedule', { defaultValue: 'Schedule & notice' })}
              </dt>
              <dd className="font-medium text-foreground">
                {overview.scheduleTiming === 'finalization'
                  ? t('clientAlgaPayAutopay.timing.finalizationSummary', {
                      days: overview.advanceNoticeDays,
                      defaultValue: 'On finalization ({{days}}d notice)',
                    })
                  : t('clientAlgaPayAutopay.timing.dueDateSummary', {
                      days: overview.advanceNoticeDays,
                      defaultValue: 'On due date ({{days}}d notice)',
                    })}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                {t('clientAlgaPayAutopay.fields.nextAttempt', { defaultValue: 'Next attempt' })}
              </dt>
              <dd className="font-medium text-foreground">
                {overview.nextAttemptAt
                  ? new Date(overview.nextAttemptAt).toLocaleDateString()
                  : t('clientAlgaPayAutopay.fields.noAttempt', { defaultValue: 'None scheduled' })}
              </dd>
            </div>
          </dl>

          <div className="grid grid-cols-1 gap-field sm:grid-cols-3">
            <CurrencyInput
              id={`msp-algapay-cap-${billingProfileId}`}
              label={t('clientAlgaPayAutopay.controls.cap', { defaultValue: 'Approval cap (optional)' })}
              value={maxAmountMajor}
              currencyCode={effCurrency || undefined}
              disabled={busy}
              placeholder={t('clientAlgaPayAutopay.fields.noCap', { defaultValue: 'No cap' })}
              onChange={setMaxAmountMajor}
            />
            <div>
              <Label htmlFor={`msp-algapay-timing-${billingProfileId}`}>
                {t('clientAlgaPayAutopay.controls.timing', { defaultValue: 'Charge timing' })}
              </Label>
              <CustomSelect
                id={`msp-algapay-timing-${billingProfileId}`}
                value={scheduleTiming}
                disabled={busy}
                onValueChange={(value) =>
                  setScheduleTiming(value === 'finalization' ? 'finalization' : 'due_date')
                }
                options={[
                  {
                    value: 'due_date',
                    label: t('clientAlgaPayAutopay.timing.dueDate', { defaultValue: 'On due date' }),
                  },
                  {
                    value: 'finalization',
                    label: t('clientAlgaPayAutopay.timing.finalization', {
                      defaultValue: 'Upon finalization',
                    }),
                  },
                ]}
              />
            </div>
            <NumericInput
              id={`msp-algapay-notice-${billingProfileId}`}
              label={t('clientAlgaPayAutopay.controls.noticeDays', {
                defaultValue: 'Advance notice (days)',
              })}
              disabled={busy}
              maxDecimals={0}
              min={0}
              max={30}
              value={textToNumber(advanceNoticeDays)}
              onChange={(value) => setAdvanceNoticeDays(numberToText(value))}
            />
          </div>

          <div className="flex flex-wrap items-center gap-toolbar">
            {overview.canManage && (
              <Button
                id={`msp-algapay-copy-setup-${billingProfileId}`}
                variant="outline"
                disabled={busy}
                onClick={() => void handleCopyHostedLink()}
              >
                <Copy className="mr-toolbar h-4 w-4" />
                {t('clientAlgaPayAutopay.actions.copyHostedLink', {
                  defaultValue: 'Copy hosted setup link',
                })}
              </Button>
            )}
            <Button
              id={`msp-algapay-save-policy-${billingProfileId}`}
              variant="secondary"
              disabled={busy}
              onClick={() => void handleSavePolicy()}
            >
              <Save className="mr-toolbar h-4 w-4" />
              {t('clientAlgaPayAutopay.actions.savePolicy', {
                defaultValue: 'Save policy',
              })}
            </Button>
            {overview.consentStatus === 'active' && (
              <Button
                id={`msp-algapay-revoke-${billingProfileId}`}
                variant="outline"
                disabled={busy}
                onClick={() => setRevokeDialogOpen(true)}
              >
                <Ban className="mr-toolbar h-4 w-4" />
                {t('clientAlgaPayAutopay.actions.revokeConsent', {
                  defaultValue: 'Revoke consent',
                })}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      <Dialog
        id={`msp-algapay-setup-dialog-${billingProfileId}`}
        isOpen={Boolean(setupUrl)}
        onClose={() => setSetupUrl(null)}
        title={t('clientAlgaPayAutopay.setupDialog.title', {
          defaultValue: 'AlgaPay hosted setup link',
        })}
        className="max-w-lg"
      >
        <DialogContent className="space-y-field">
          <p className="text-sm text-muted-foreground">
            {t('clientAlgaPayAutopay.setupDialog.body', {
              defaultValue:
                'Share this revocable AlgaPay hosted link so your client can manage saved methods and authorize auto-pay.',
            })}
          </p>
          <Input
            id={`msp-algapay-setup-link-input-${billingProfileId}`}
            readOnly
            value={setupUrl ?? ''}
            onFocus={(event) => event.currentTarget.select()}
          />
        </DialogContent>
        <DialogFooter>
          <Button
            id={`msp-algapay-setup-close-${billingProfileId}`}
            variant="outline"
            onClick={() => setSetupUrl(null)}
          >
            {t('common.actions.close', { defaultValue: 'Close' })}
          </Button>
          {setupUrl && (
            <Button
              id={`msp-algapay-setup-open-${billingProfileId}`}
              onClick={() => window.open(setupUrl, '_blank', 'noopener,noreferrer')}
            >
              <ExternalLink className="mr-toolbar h-4 w-4" />
              {t('clientAlgaPayAutopay.setupDialog.open', { defaultValue: 'Open link' })}
            </Button>
          )}
        </DialogFooter>
      </Dialog>

      <Dialog
        id={`msp-algapay-revoke-dialog-${billingProfileId}`}
        isOpen={revokeDialogOpen}
        onClose={() => setRevokeDialogOpen(false)}
        title={t('clientAlgaPayAutopay.revokeDialog.title', {
          defaultValue: 'Revoke AlgaPay auto-pay consent',
        })}
        className="max-w-md"
      >
        <DialogContent>
          <p className="text-sm text-muted-foreground">
            {t('clientAlgaPayAutopay.revokeDialog.body', {
              profile: profileName,
              defaultValue:
                'Revoking auto-pay consent for {{profile}} stops future automatic debits immediately.',
            })}
          </p>
        </DialogContent>
        <DialogFooter>
          <Button
            id={`msp-algapay-revoke-cancel-${billingProfileId}`}
            variant="outline"
            disabled={busy}
            onClick={() => setRevokeDialogOpen(false)}
          >
            {t('common.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id={`msp-algapay-revoke-confirm-${billingProfileId}`}
            variant="destructive"
            disabled={busy}
            onClick={() => void handleRevokeConsent()}
          >
            {t('clientAlgaPayAutopay.actions.revokeConsent', {
              defaultValue: 'Revoke consent',
            })}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
