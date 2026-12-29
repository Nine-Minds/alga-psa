'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { isValidEmail } from '@alga-psa/core';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { toast } from 'react-hot-toast';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatYmd } from '@alga-psa/ui/lib/i18n/useFormatYmd';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { BILLING_CYCLES, profileBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { paymentTermIdSchema } from '@alga-psa/shared/billingClients/paymentTermRules';
import {
  DEFAULT_PAYMENT_TERMS,
  normalizePreferredPaymentMethod,
} from '@alga-psa/shared/billingClients/paymentPreferences';
import {
  getClientBillingProfileCardOnFile,
  getClientBillingProfileSettings,
  previewClientBillingProfileCadenceChange,
  updateClientBillingProfileSettings,
  type ClientBillingProfileCardOnFile,
  type ClientBillingProfileInheritedValues,
  type ClientBillingProfileSettingsInput,
} from '../../actions/clientBillingProfileActions';
import {
  paymentMethodLabels,
  paymentMethodOptions,
  paymentTermsLabels,
  paymentTermsOptions,
} from '@alga-psa/shared/billingClients/paymentPreferenceOptions';
import {
  getInvoiceCopyRecipients,
  saveInvoiceCopyRecipients,
  type InvoiceCopyRecipientsState,
} from '../../actions/invoiceCopyRecipientActions';
import BillingProfileContacts from './BillingProfileContacts';
import InvoiceCopyRecipientsField, { toCopyRecipientInputs } from './InvoiceCopyRecipientsField';
import { loadInvoiceCopyGroups, type InvoiceCopyGroup } from './loadInvoiceCopyGroups';

/**
 * A billing profile's own bill-to identity, tax, PO, and delivery settings
 * (F088).
 *
 * Every field is optional and blank means **inherit from the client**. The
 * placeholder on each input shows what would be inherited, so an admin can see
 * the value in force without filling anything in — the difference between "this
 * profile bills as ACME Corp because I typed it" and "…because the client is
 * called that" is exactly the thing that is otherwise invisible.
 *
 * Tax *region* is deliberately absent. Region follows where the work was
 * delivered, not who is billed for it, so a profile does not participate in the
 * region chain (decision D9). Exemption, certificate, and tax ID do, because
 * those are properties of a legal entity and one client can hold several.
 */

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ClientBillingProfileSettingsProps {
  clientId: string;
  billingProfileId: string;
  onSaved?: () => void;
}

type CadenceImpact = NonNullable<Exclude<
  Awaited<ReturnType<typeof previewClientBillingProfileCadenceChange>>,
  ActionMessageError | ActionPermissionError
>>;

type Draft = Record<string, string | boolean | null>;

/** Select value standing for "store NULL and inherit the client's value". */
const INHERIT_VALUE = '__inherit__';

export function ClientBillingProfileSettings({
  clientId,
  billingProfileId,
  onSaved,
}: ClientBillingProfileSettingsProps) {
  const { t } = useTranslation('msp/clients');
  // Option labels live in `features/billing`, shared with tenant billing settings.
  const { t: tBilling } = useTranslation('features/billing');
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [draft, setDraft] = useState<Draft>({});
  const [effective, setEffective] = useState<Record<string, unknown>>({});
  const [clientValues, setClientValues] = useState<ClientBillingProfileInheritedValues>({
    paymentTerms: null,
    preferredPaymentMethod: null,
    tenantDefaultPaymentTerms: DEFAULT_PAYMENT_TERMS,
    billingCycle: 'monthly',
  });
  const [cardOnFile, setCardOnFile] = useState<ClientBillingProfileCardOnFile | null>();
  const [legacyPaymentTerms, setLegacyPaymentTerms] = useState<string | null>(null);
  const [legacyBillingCycle, setLegacyBillingCycle] = useState<string | null>(null);
  const [copyRecipients, setCopyRecipients] = useState<InvoiceCopyRecipientsState | null>(null);
  const [copyRecipientsChanged, setCopyRecipientsChanged] = useState(false);
  const [copyGroups, setCopyGroups] = useState<InvoiceCopyGroup[]>([]);
  const [storedNoCopies, setStoredNoCopies] = useState(false);
  /** What decides the billing cycle of the client's lines, as stored. */
  const [storedCadence, setStoredCadence] = useState<{ billingCycle: string | null; billsSeparately: boolean }>();
  /** Set while the change of what those lines are charged waits for a confirmation. */
  const [cadenceImpact, setCadenceImpact] = useState<CadenceImpact | null>(null);
  const formatYmd = useFormatYmd();
  const { formatNumber } = useFormatters();

  const cardLoadError = t('clientBillingProfileSettings.cardLoadError', { defaultValue: 'Could not load the saved card.' });
  const settingsLoadError = t('common:messages.loadError', { defaultValue: 'Failed to load data' });
  const load = useCallback(async () => {
    setIsLoading(true);
    try {
      const [result, card, copies] = await Promise.all([
        getClientBillingProfileSettings({ clientId, billingProfileId }),
        getClientBillingProfileCardOnFile({ clientId, billingProfileId }).catch((error: unknown) => {
          handleError(error, cardLoadError);
          return undefined;
        }),
        getInvoiceCopyRecipients({ clientId, billingProfileId }),
      ]);
      if (isReturnedActionError(result)) {
        handleError(result, settingsLoadError);
        return;
      }
      // Payment terms used to be free text here. A value that is not one of
      // the known terms never took effect, so it is shown as inheriting and
      // is cleared on the next save rather than being re-sent and rejected.
      const storedTerms = result.stored.payment_terms ?? null;
      const unrecognizedTerms =
        storedTerms !== null && storedTerms.trim() !== '' && !paymentTermIdSchema.safeParse(storedTerms).success
          ? storedTerms
          : null;
      setLegacyPaymentTerms(unrecognizedTerms);
      // The billing cycle was free text too.
      const storedCycle = result.stored.billing_cycle?.trim() || null;
      const billingCycle = profileBillingCycle(storedCycle);
      setLegacyBillingCycle(billingCycle ? null : storedCycle);
      setStoredCadence({ billingCycle, billsSeparately: Boolean(result.stored.bills_separately) });
      setDraft({
        ...(result.stored as Draft),
        billing_cycle: billingCycle,
        payment_terms: unrecognizedTerms ? null : storedTerms || null,
        preferred_payment_method: normalizePreferredPaymentMethod(
          result.stored.preferred_payment_method,
        ),
      });
      setEffective(result.effective as unknown as Record<string, unknown>);
      setClientValues(result.clientValues);
      if (isReturnedActionError(card)) {
        handleError(card, cardLoadError);
        setCardOnFile(undefined);
      } else {
        setCardOnFile(card);
      }
      setStoredNoCopies(Boolean(result.stored.no_invoice_copies));
      setCopyRecipientsChanged(false);
      if (isReturnedActionError(copies)) {
        // Without billing:read the list is left out, like the client's other billing fields.
        if (!isActionPermissionError(copies)) toast.error(getErrorMessage(copies));
        setCopyRecipients(null);
        setCopyGroups([]);
      } else {
        setCopyRecipients(copies);
        // Not awaited: the settings need not wait for an optional way to fill the list.
        void loadInvoiceCopyGroups(clientId).then(setCopyGroups);
      }
    } catch (error) {
      handleError(error, settingsLoadError);
    } finally {
      setIsLoading(false);
    }
  }, [clientId, billingProfileId, cardLoadError, settingsLoadError]);

  useEffect(() => {
    void load();
  }, [load]);

  const set = (field: string, value: string | boolean | null) =>
    setDraft((prev) => ({ ...prev, [field]: value }));

  const noCopies = Boolean(draft.no_invoice_copies);

  // The rate of a line does not scale with its cycle, so a change of cycle
  // changes what the client pays. It is confirmed first, like a change of the
  // client's own schedule, and only when a line is really affected.
  const reviewAndSave = async () => {
    const settings = {
      billing_cycle: draft.billing_cycle as string | null,
      bills_separately: Boolean(draft.bills_separately),
    };
    if (
      storedCadence?.billingCycle !== settings.billing_cycle
      || storedCadence?.billsSeparately !== settings.bills_separately
    ) {
      setIsSaving(true);
      try {
        const impact = await previewClientBillingProfileCadenceChange({ clientId, billingProfileId, settings });
        if (isReturnedActionError(impact)) {
          toast.error(getErrorMessage(impact));
          return;
        }
        if (impact) {
          setCadenceImpact(impact as CadenceImpact);
          return;
        }
      } catch (error) {
        handleError(error, t('clientBillingSchedule.reviewError', { defaultValue: 'Failed to check the impact of this change' }));
        return;
      } finally {
        setIsSaving(false);
      }
    }
    await save();
  };

  const save = async () => {
    setIsSaving(true);
    try {
      // First, because the server can refuse it: nothing else is saved when it does. Only when it was
      // edited: the server checks the list against today's contacts, and one that has gone stale must
      // not block a change to another setting.
      if (copyRecipients && (copyRecipientsChanged || noCopies !== storedNoCopies)) {
        const saved = await saveInvoiceCopyRecipients({
          clientId,
          billingProfileId,
          recipients: noCopies ? [] : toCopyRecipientInputs(copyRecipients.recipients),
          noCopies,
        });
        if (isReturnedActionError(saved)) {
          toast.error(getErrorMessage(saved));
          return;
        }
      }

      // Blank strings are sent as null, not as "": clearing a field must mean
      // "go back to inheriting", not "override with empty".
      const settings: ClientBillingProfileSettingsInput = Object.fromEntries(
        Object.entries(draft).map(([key, value]) => [
          key,
          typeof value === 'string' && value.trim() === '' ? null : value,
        ]),
      ) as ClientBillingProfileSettingsInput;

      const result = await updateClientBillingProfileSettings({
        clientId,
        billingProfileId,
        settings,
      });
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(
        t('clientBillingProfileSettings.saved', { defaultValue: 'Billing profile settings saved' }),
      );
      onSaved?.();
      await load();
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setIsSaving(false);
    }
  };

  if (isLoading) {
    return <Skeleton className="h-40 w-full" />;
  }

  const textField = (
    field: string,
    label: string,
    inheritedFrom: string | null | undefined,
  ) => (
    <div key={field}>
      <Label htmlFor={`profile-setting-${field}`}>{label}</Label>
      <Input
        id={`profile-setting-${field}`}
        value={(draft[field] as string | null) ?? ''}
        placeholder={
          inheritedFrom
            ? t('clientBillingProfileSettings.inherited', {
                value: inheritedFrom,
                defaultValue: 'Inherited: {{value}}',
              })
            : t('clientBillingProfileSettings.notSet', { defaultValue: 'Not set' })
        }
        onChange={(event) => set(field, event.target.value)}
      />
    </div>
  );

  const notSetLabel = t('clientBillingProfileSettings.notSet', { defaultValue: 'Not set' });

  const selectField = (
    field: 'billing_cycle' | 'payment_terms' | 'preferred_payment_method',
    label: string,
    options: Array<{ value: string; label: string }>,
    inheritLabel: string,
    hint?: string | null,
  ) => (
    <div key={field}>
      <CustomSelect
        id={`profile-setting-${field}`}
        label={label}
        value={(draft[field] as string | null) ?? INHERIT_VALUE}
        onValueChange={(value) => set(field, value === INHERIT_VALUE ? null : value)}
        options={[
          {
            value: INHERIT_VALUE,
            label: inheritLabel,
          },
          ...options,
        ]}
      />
      {hint ? <p className="mt-1 text-xs text-gray-500">{hint}</p> : null}
    </div>
  );

  const cycleLabel = (cycle: string) =>
    t(`clientBillingSchedule.cycleOptions.${cycle}`, { defaultValue: cycle });
  const cycleInText = (cycle: string) => cycleLabel(cycle).toLowerCase();
  const lastDayOf = (endExclusive: string) => {
    const day = new Date(`${endExclusive.slice(0, 10)}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() - 1);
    return day.toISOString().slice(0, 10);
  };
  const methodLabels = paymentMethodLabels(tBilling);
  const termsLabels = paymentTermsLabels(tBilling, clientValues.terms);

  const cardOnFileText = cardOnFile
    ? t('clientBillingProfileSettings.cardOnFile', {
        type: cardOnFile.type === 'credit_card'
          ? t('clientBillingProfileSettings.cardType.card', { defaultValue: 'Card' })
          : t('clientBillingProfileSettings.cardType.bankAccount', { defaultValue: 'Bank account' }),
        last4: cardOnFile.last4 ?? '????',
        expiry:
          cardOnFile.exp_month && cardOnFile.exp_year
            ? t('clientBillingProfileSettings.cardExpiry', {
                month: String(cardOnFile.exp_month).padStart(2, '0'),
                year: String(cardOnFile.exp_year).slice(-2),
                defaultValue: ', exp {{month}}/{{year}}',
              })
            : '',
        defaultValue: '{{type}} ending in {{last4}}{{expiry}}',
      })
    : t('clientBillingProfileSettings.noCardOnFile', { defaultValue: 'No card on file' });

  return (
    <div className="space-y-4 rounded-md border border-gray-200 p-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Label htmlFor="profile-bills-separately">
            {t('clientBillingProfileSettings.billsSeparately', {
              defaultValue: 'Bills separately',
            })}
          </Label>
          <p className="text-sm text-gray-500">
            {t('clientBillingProfileSettings.billsSeparatelyHint', {
              defaultValue:
                'Produce a separate invoice for this profile, with its own bill-to, payment method, and balance.',
            })}
          </p>
        </div>
        <Switch
          id="profile-bills-separately"
          checked={Boolean(draft.bills_separately)}
          onCheckedChange={(checked) => set('bills_separately', checked)}
        />
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {textField(
          'bill_to_name',
          t('clientBillingProfileSettings.billToName', { defaultValue: 'Bill-to name' }),
          effective.billToName as string,
        )}
        {textField(
          'billing_email',
          t('clientBillingProfileSettings.billingEmail', { defaultValue: 'Billing email' }),
          effective.billingEmail as string,
        )}
        {textField(
          'po_number',
          t('clientBillingProfileSettings.poNumber', { defaultValue: 'PO number' }),
          null,
        )}
        {textField(
          'tax_id_number',
          t('clientBillingProfileSettings.taxIdNumber', { defaultValue: 'Tax ID' }),
          effective.taxIdNumber as string,
        )}
        {textField(
          'tax_exemption_certificate',
          t('clientBillingProfileSettings.taxExemptionCertificate', {
            defaultValue: 'Tax exemption certificate',
          }),
          effective.taxExemptionCertificate as string,
        )}
        {textField(
          'invoice_delivery_method',
          t('clientBillingProfileSettings.invoiceDeliveryMethod', {
            defaultValue: 'Invoice delivery method',
          }),
          effective.invoiceDeliveryMethod as string,
        )}
        {selectField(
          'billing_cycle',
          t('clientBillingProfileSettings.billingCycle', { defaultValue: 'Billing cycle' }),
          BILLING_CYCLES.map((cycle) => ({ value: cycle, label: cycleLabel(cycle) })),
          t('clientBillingProfileSettings.inheritFromClient', {
            value: cycleLabel(clientValues.billingCycle),
            defaultValue: 'Inherit from client ({{value}})',
          }),
          legacyBillingCycle
            ? t('clientBillingProfileSettings.legacyBillingCycle', {
                value: legacyBillingCycle,
                defaultValue:
                  '"{{value}}" is not a recognized billing cycle and was never applied. Saving clears it.',
              })
            : t('clientBillingProfileSettings.billingCycleHint', {
                defaultValue:
                  'Contract lines invoiced on this profile charge their rate once per cycle. Takes effect when the profile bills separately or is the default.',
              }),
        )}
        {selectField(
          'payment_terms',
          t('clientBillingProfileSettings.paymentTerms', { defaultValue: 'Payment terms' }),
          paymentTermsOptions(tBilling, clientValues.terms, typeof draft.payment_terms === 'string' ? draft.payment_terms : null),
          // With no client terms an invoice under this profile falls back to
          // the tenant default (Billing Settings), then Net 30.
          t('clientBillingProfileSettings.inheritFromClient', {
            value: clientValues.paymentTerms
              ? termsLabels[clientValues.paymentTerms]
              : t('clientBillingProfileSettings.tenantDefaultValue', {
                  value: termsLabels[clientValues.tenantDefaultPaymentTerms],
                  defaultValue: 'Tenant default: {{value}}',
                }),
            defaultValue: 'Inherit from client ({{value}})',
          }),
          legacyPaymentTerms
            ? t('clientBillingProfileSettings.legacyPaymentTerms', {
                value: legacyPaymentTerms,
                defaultValue:
                  '"{{value}}" is not a recognized payment term and was never applied. Saving clears it.',
              })
            : null,
        )}
        {selectField(
          'preferred_payment_method',
          t('clientBillingProfileSettings.paymentMethod', { defaultValue: 'Payment method' }),
          paymentMethodOptions(tBilling),
          t('clientBillingProfileSettings.inheritFromClient', {
            value: clientValues.preferredPaymentMethod
              ? methodLabels[clientValues.preferredPaymentMethod]
              : notSetLabel,
            defaultValue: 'Inherit from client ({{value}})',
          }),
          t('clientBillingProfileSettings.paymentMethodHint', {
            defaultValue:
              'Invoices for check or bank transfer do not include an online "Pay now" link.',
          }),
        )}
      </div>

      {copyRecipients && (
        <div className="space-y-3">
          {!noCopies && (
            <InvoiceCopyRecipientsField
              id={`profile-invoice-copies-${billingProfileId}`}
              clientId={clientId}
              recipients={copyRecipients.recipients}
              candidates={copyRecipients.candidates}
              groups={copyGroups}
              noMainRecipient={!copyRecipients.hasOtherMainRecipient
                && !isValidEmail(draft.billing_email as string | null)}
              onChange={(recipients) => {
                setCopyRecipients({ ...copyRecipients, recipients });
                setCopyRecipientsChanged(true);
              }}
              emptyHint={t('clientBillingProfileSettings.usingClientCopyList', {
                defaultValue: "Using the client's list. Add someone here to use a separate list for this profile.",
              })}
            />
          )}
          <div className="flex items-start gap-2">
            <Switch
              id="profile-no-invoice-copies"
              checked={noCopies}
              onCheckedChange={(checked) => set('no_invoice_copies', checked)}
            />
            <div>
              <Label htmlFor="profile-no-invoice-copies">
                {t('clientBillingProfileSettings.noInvoiceCopies', { defaultValue: 'Do not send copies for this profile' })}
              </Label>
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('clientBillingProfileSettings.noInvoiceCopiesHint', {
                  defaultValue: 'Invoices on this profile go only to their main recipient. Saving clears the list for this profile.',
                })}
              </p>
            </div>
          </div>
        </div>
      )}

      {cardOnFile !== undefined && (
        <div>
          <Label>
            {t('clientBillingProfileSettings.cardOnFileLabel', { defaultValue: 'Saved card on file' })}
          </Label>
          <p id="profile-card-on-file" className="text-sm">
            {cardOnFileText}
          </p>
          <p className="text-xs text-gray-500">
            {t('clientBillingProfileSettings.cardOnFileHint', {
              defaultValue: 'Saved cards are managed by the client in the client portal.',
            })}
          </p>
        </div>
      )}

      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <Switch
            id="profile-tax-exempt"
            checked={draft.is_tax_exempt === true}
            onCheckedChange={(checked) => set('is_tax_exempt', checked ? true : null)}
          />
          <Label htmlFor="profile-tax-exempt">
            {t('clientBillingProfileSettings.taxExempt', {
              defaultValue: 'Tax exempt',
            })}
          </Label>
          <span className="text-xs text-gray-500">
            {draft.is_tax_exempt === null || draft.is_tax_exempt === undefined
              ? t('clientBillingProfileSettings.taxExemptInherited', {
                  value: effective.isTaxExempt
                    ? t('common.yes', { defaultValue: 'Yes' })
                    : t('common.no', { defaultValue: 'No' }),
                  defaultValue: 'Inheriting from the client ({{value}})',
                })
              : ''}
          </span>
        </div>
        <FormActions
          id="billing-profile-settings"
          saveId="save-billing-profile-settings"
          mode="edit"
          isSaving={isSaving}
          onSave={() => void reviewAndSave()}
        />
      </div>

      <ConfirmationDialog
        id="billing-profile-cadence-impact"
        isOpen={cadenceImpact !== null}
        onClose={() => setCadenceImpact(null)}
        onConfirm={async () => {
          setCadenceImpact(null);
          await save();
        }}
        title={t('clientBillingSchedule.impact.title', { defaultValue: 'Review before you apply' })}
        confirmLabel={t('clientBillingSchedule.confirmSave', { defaultValue: 'Confirm & save' })}
        message={cadenceImpact ? (
          <ul className="list-disc space-y-1 pl-5">
            <li>
              {t('clientBillingProfileSettings.cadenceImpact.lines', {
                count: cadenceImpact.linesAffected,
                cycle: cycleInText(cadenceImpact.billingCycle),
                previousCycle: cycleInText(cadenceImpact.previousBillingCycle),
                defaultValue: '{{count}} contract line(s) will change their billing cycle from {{previousCycle}} to {{cycle}}.',
              })}
            </li>
            {cadenceImpact.clientCadenceLineCount > 0 ? (
              <li>
                {t('clientBillingProfileSettings.cadenceImpact.perPeriodRates', {
                  count: cadenceImpact.clientCadenceLineCount,
                  cycle: cycleInText(cadenceImpact.billingCycle),
                  defaultValue:
                    '{{count}} of them charge a rate per period. Their rate does not scale: each will now bill its full amount every {{cycle}} period.',
                })}
                {cadenceImpact.exampleLinePeriodCents != null
                  ? ' ' + t('clientBillingSchedule.impact.perPeriodExample', {
                      amount: formatNumber(cadenceImpact.exampleLinePeriodCents / 100, {
                        minimumFractionDigits: 2, maximumFractionDigits: 2,
                      }),
                      cycle: cycleInText(cadenceImpact.billingCycle),
                      defaultValue: 'For example, a {{amount}} line will bill {{amount}} every {{cycle}} period.',
                    })
                  : null}
              </li>
            ) : null}
            {cadenceImpact.shortFirstPeriod ? (
              <li>
                {t('clientBillingProfileSettings.cadenceImpact.shortFirstPeriod', {
                  count: cadenceImpact.shortFirstPeriod.lineCount,
                  start: formatYmd(cadenceImpact.shortFirstPeriod.start.slice(0, 10)),
                  end: formatYmd(lastDayOf(cadenceImpact.shortFirstPeriod.end)),
                  defaultValue:
                    '{{count}} contract line(s) get a shorter first period at the full rate. The first one is {{start}} – {{end}}.',
                })}
              </li>
            ) : null}
            <li>
              {t('clientBillingSchedule.impact.billedPreserved', {
                defaultValue: 'Charges that were already invoiced are preserved and will not change.',
              })}
            </li>
          </ul>
        ) : ''}
      />

      <BillingProfileContacts billingProfileId={billingProfileId} />

      <p className="text-xs text-gray-500">
        {t('clientBillingProfileSettings.regionNote', {
          defaultValue:
            'Tax region is not set here. It follows where the work was delivered — the service, then the contract line’s location, then the client default.',
        })}
      </p>
    </div>
  );
}

export default ClientBillingProfileSettings;
