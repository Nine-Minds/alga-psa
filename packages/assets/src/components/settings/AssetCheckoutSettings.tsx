'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import type { AssetCheckoutSettings as AssetCheckoutSettingsData } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { SwitchWithLabel } from '@alga-psa/ui/components/SwitchWithLabel';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  canManageAssetCheckoutSettings,
  getAssetCheckoutSettings,
  updateAssetCheckoutSettings,
} from '../../actions/assetCheckoutSettingsActions';
import { assetActionErrorMessage, isAssetActionError } from '../../actions/assetActionErrors';

const MAX_DEFAULT_CHECKOUT_PERIOD_DAYS = 3650;
const MAX_REMINDER_LEAD_DAYS = 365;
const MAX_AGREEMENT_TEXT_LENGTH = 50_000;

interface FormState {
  defaultCheckoutPeriodDays: string;
  reminderLeadDays: string;
  defaultRequiresAcceptance: boolean;
  emailHoldersOnCheckout: boolean;
  emailHoldersOnCheckin: boolean;
  notifyEffectiveHolder: boolean;
  agreementText: string;
  agreementVersion: number;
  agreementUpdatedAt: string | null;
}

const INITIAL_FORM_STATE: FormState = {
  defaultCheckoutPeriodDays: '',
  reminderLeadDays: '3',
  defaultRequiresAcceptance: false,
  emailHoldersOnCheckout: true,
  emailHoldersOnCheckin: true,
  notifyEffectiveHolder: false,
  agreementText: '',
  agreementVersion: 1,
  agreementUpdatedAt: null,
};

function toFormState(settings: AssetCheckoutSettingsData): FormState {
  return {
    defaultCheckoutPeriodDays:
      settings.default_checkout_period_days != null
        ? String(settings.default_checkout_period_days)
        : '',
    reminderLeadDays:
      settings.reminder_lead_days != null ? String(settings.reminder_lead_days) : '',
    defaultRequiresAcceptance: settings.default_requires_acceptance,
    emailHoldersOnCheckout: settings.email_holders_on_checkout,
    emailHoldersOnCheckin: settings.email_holders_on_checkin,
    notifyEffectiveHolder: settings.notify_effective_holder,
    agreementText: settings.agreement_text,
    agreementVersion: settings.agreement_version,
    agreementUpdatedAt: settings.agreement_updated_at,
  };
}

function parseOptionalPositiveInteger(
  raw: string,
  max: number,
  invalidMessage: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: invalidMessage };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    return { ok: false, error: invalidMessage };
  }
  return { ok: true, value: parsed };
}

function formatUpdatedDate(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toLocaleDateString();
}

export default function AssetCheckoutSettings() {
  const { t } = useTranslation(['msp/settings', 'common']);
  const assetCheckoutFlag = useFeatureFlag('asset-checkout', { defaultValue: false });
  // Match AssetBentoLayout: treat both loading and disabled as off so /msp/settings/assets is unchanged.
  const assetCheckoutEnabled = !assetCheckoutFlag.loading && assetCheckoutFlag.enabled;

  const [form, setForm] = useState<FormState>(INITIAL_FORM_STATE);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [settingsResult, manageAllowed] = await Promise.all([
        getAssetCheckoutSettings(),
        canManageAssetCheckoutSettings(),
      ]);

      if (isAssetActionError(settingsResult)) {
        setError(assetActionErrorMessage(settingsResult));
        setCanManage(false);
        return;
      }

      setForm(toFormState(settingsResult));
      setCanManage(Boolean(manageAllowed));
    } catch {
      setError(
        t('assets.checkout.loadFailed', {
          defaultValue: 'Could not load asset checkout settings.',
        }),
      );
      setCanManage(false);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!assetCheckoutEnabled) return;
    void loadSettings();
  }, [assetCheckoutEnabled, loadSettings]);

  if (!assetCheckoutEnabled) {
    return null;
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage || saving) return;

    const periodResult = parseOptionalPositiveInteger(
      form.defaultCheckoutPeriodDays,
      MAX_DEFAULT_CHECKOUT_PERIOD_DAYS,
      t('assets.checkout.validation.defaultPeriodRange', {
        defaultValue: 'Default checkout period must be a whole number between 1 and 3650 days, or left blank.',
      }),
    );
    if (!periodResult.ok) {
      setError(periodResult.error);
      return;
    }

    const reminderResult = parseOptionalPositiveInteger(
      form.reminderLeadDays,
      MAX_REMINDER_LEAD_DAYS,
      t('assets.checkout.validation.reminderLeadRange', {
        defaultValue: 'Reminder lead time must be a whole number between 1 and 365 days, or left blank.',
      }),
    );
    if (!reminderResult.ok) {
      setError(reminderResult.error);
      return;
    }

    if (form.agreementText.length > MAX_AGREEMENT_TEXT_LENGTH) {
      setError(
        t('assets.checkout.validation.agreementTooLong', {
          defaultValue: 'Acceptance agreement text cannot exceed 50,000 characters.',
        }),
      );
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const result = await updateAssetCheckoutSettings({
        default_checkout_period_days: periodResult.value,
        reminder_lead_days: reminderResult.value,
        default_requires_acceptance: form.defaultRequiresAcceptance,
        email_holders_on_checkout: form.emailHoldersOnCheckout,
        email_holders_on_checkin: form.emailHoldersOnCheckin,
        notify_effective_holder: form.notifyEffectiveHolder,
        agreement_text: form.agreementText,
      });

      if (isAssetActionError(result)) {
        const message = assetActionErrorMessage(result);
        setError(message);
        toast.error(message);
        return;
      }

      setForm(toFormState(result));
      toast.success(
        t('assets.checkout.saved', {
          defaultValue: 'Checkout settings saved',
        }),
      );
    } catch {
      const message = t('assets.checkout.saveFailed', {
        defaultValue: 'Could not save asset checkout settings.',
      });
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const disabled = loading || saving || !canManage;
  const formattedUpdatedDate = formatUpdatedDate(form.agreementUpdatedAt);

  return (
    <section
      id="asset-checkout-settings-section"
      className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-5"
    >
      <div className="mb-4">
        <h2 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
          {t('assets.checkout.title', { defaultValue: 'Checkout settings' })}
        </h2>
        <p className="mt-1 text-sm text-[rgb(var(--color-text-600))]">
          {t('assets.checkout.description', {
            defaultValue:
              'Configure default return periods, holder notifications, and the versioned acceptance agreement for asset checkouts.',
          })}
        </p>
      </div>

      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {!loading && !error && !canManage && (
        <Alert className="mb-4">
          <AlertDescription>
            {t('assets.checkout.readOnly', {
              defaultValue:
                'You can view checkout settings. Changing them requires permission to update system settings.',
            })}
          </AlertDescription>
        </Alert>
      )}

      <form id="asset-checkout-settings-form" onSubmit={handleSubmit} className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <Input
              id="asset-checkout-settings-default-period"
              type="number"
              min={1}
              max={MAX_DEFAULT_CHECKOUT_PERIOD_DAYS}
              step={1}
              label={t('assets.checkout.defaultPeriodLabel', {
                defaultValue: 'Default checkout period (days)',
              })}
              placeholder={t('assets.checkout.defaultPeriodPlaceholder', {
                defaultValue: 'Open-ended',
              })}
              value={form.defaultCheckoutPeriodDays}
              disabled={disabled}
              onChange={(event) => {
                setForm((prev) => ({
                  ...prev,
                  defaultCheckoutPeriodDays: event.target.value,
                }));
                setError(null);
              }}
            />
            <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
              {t('assets.checkout.defaultPeriodHelp', {
                defaultValue: 'Leave blank for open-ended checkouts with no default return date.',
              })}
            </p>
          </div>

          <div>
            <Input
              id="asset-checkout-settings-reminder-lead"
              type="number"
              min={1}
              max={MAX_REMINDER_LEAD_DAYS}
              step={1}
              label={t('assets.checkout.reminderLeadLabel', {
                defaultValue: 'Reminder lead time (days before due)',
              })}
              placeholder={t('assets.checkout.reminderLeadPlaceholder', {
                defaultValue: 'Disabled',
              })}
              value={form.reminderLeadDays}
              disabled={disabled}
              onChange={(event) => {
                setForm((prev) => ({
                  ...prev,
                  reminderLeadDays: event.target.value,
                }));
                setError(null);
              }}
            />
            <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
              {t('assets.checkout.reminderLeadHelp', {
                defaultValue:
                  'Send check-in reminders this many days before the due date. Leave blank to disable reminders.',
              })}
            </p>
          </div>
        </div>

        <div className="space-y-4 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-4">
          <div className="space-y-1">
            <SwitchWithLabel
              id="asset-checkout-settings-default-requires-acceptance"
              label={t('assets.checkout.defaultRequiresAcceptanceLabel', {
                defaultValue: 'Default "Requires acceptance"',
              })}
              checked={form.defaultRequiresAcceptance}
              disabled={disabled}
              onCheckedChange={(checked) =>
                setForm((prev) => ({ ...prev, defaultRequiresAcceptance: checked }))
              }
            />
            <p className="text-xs text-[rgb(var(--color-text-500))]">
              {t('assets.checkout.defaultRequiresAcceptanceHelp', {
                defaultValue:
                  'When enabled, new checkouts default to requiring the holder to accept the agreement.',
              })}
            </p>
          </div>

          <div className="space-y-1">
            <SwitchWithLabel
              id="asset-checkout-settings-email-on-checkout"
              label={t('assets.checkout.emailOnCheckoutLabel', {
                defaultValue: 'Email holders on checkout',
              })}
              checked={form.emailHoldersOnCheckout}
              disabled={disabled}
              onCheckedChange={(checked) =>
                setForm((prev) => ({ ...prev, emailHoldersOnCheckout: checked }))
              }
            />
            <p className="text-xs text-[rgb(var(--color-text-500))]">
              {t('assets.checkout.emailOnCheckoutHelp', {
                defaultValue: 'Send a receipt email to contact and staff holders when an item is checked out.',
              })}
            </p>
          </div>

          <div className="space-y-1">
            <SwitchWithLabel
              id="asset-checkout-settings-email-on-checkin"
              label={t('assets.checkout.emailOnCheckinLabel', {
                defaultValue: 'Email holders on check-in',
              })}
              checked={form.emailHoldersOnCheckin}
              disabled={disabled}
              onCheckedChange={(checked) =>
                setForm((prev) => ({ ...prev, emailHoldersOnCheckin: checked }))
              }
            />
            <p className="text-xs text-[rgb(var(--color-text-500))]">
              {t('assets.checkout.emailOnCheckinHelp', {
                defaultValue: 'Send a receipt email to contact and staff holders when an item is checked back in.',
              })}
            </p>
          </div>

          <div className="space-y-1">
            <SwitchWithLabel
              id="asset-checkout-settings-notify-effective-holder"
              label={t('assets.checkout.notifyEffectiveHolderLabel', {
                defaultValue: 'Notify effective holder',
              })}
              checked={form.notifyEffectiveHolder}
              disabled={disabled}
              onCheckedChange={(checked) =>
                setForm((prev) => ({ ...prev, notifyEffectiveHolder: checked }))
              }
            />
            <p className="text-xs text-[rgb(var(--color-text-500))]">
              {t('assets.checkout.notifyEffectiveHolderHelp', {
                defaultValue:
                  'Applies to asset- and location-held items: also notify the resolved effective contact when one exists.',
              })}
            </p>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="asset-checkout-settings-agreement-text">
              {t('assets.checkout.agreementTextLabel', {
                defaultValue: 'Acceptance agreement text',
              })}
            </Label>
            <div className="flex items-center gap-2 text-xs text-[rgb(var(--color-text-500))]">
              <Badge id="asset-checkout-settings-agreement-version" variant="secondary">
                {t('assets.checkout.agreementVersion', {
                  defaultValue: 'v{{version}}',
                  version: form.agreementVersion,
                })}
              </Badge>
              {formattedUpdatedDate && (
                <span id="asset-checkout-settings-agreement-updated-at">
                  {t('assets.checkout.agreementUpdatedAt', {
                    defaultValue: 'Updated {{date}}',
                    date: formattedUpdatedDate,
                  })}
                </span>
              )}
            </div>
          </div>

          <TextArea
            id="asset-checkout-settings-agreement-text"
            value={form.agreementText}
            disabled={disabled}
            rows={5}
            maxLength={MAX_AGREEMENT_TEXT_LENGTH}
            placeholder={t('assets.checkout.agreementTextPlaceholder', {
              defaultValue: 'Enter the agreement wording shown to holders when acceptance is required...',
            })}
            onChange={(event) => {
              setForm((prev) => ({ ...prev, agreementText: event.target.value }));
              setError(null);
            }}
          />
          <p className="text-xs text-[rgb(var(--color-text-500))]">
            {t('assets.checkout.agreementTextHelp', {
              defaultValue:
                'Editing the agreement text increments its version. Each acceptance request records the exact version and wording shown.',
            })}
          </p>
        </div>

        <div className="flex justify-end">
          <Button id="asset-checkout-settings-save" type="submit" disabled={disabled}>
            {saving
              ? t('actions.saving', { ns: 'common', defaultValue: 'Saving...' })
              : t('actions.save', { ns: 'common', defaultValue: 'Save' })}
          </Button>
        </div>
      </form>
    </section>
  );
}
