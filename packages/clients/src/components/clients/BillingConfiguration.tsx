'use client'

import React, { useState } from 'react';
import type {
  IClient,
  IContact,
  ITaxRate,
  IClientTaxRateAssociation,
} from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { DrawerFooter } from '@alga-psa/ui/components/Drawer';
import {
  getClientTaxRates,
  getClientBillingSetupBundle,
  getInvoiceCopyRecipients,
  type InvoiceCopyRecipientsState,
  type ClientBillingSetupBundle,
  type BillingSetupBundlePart,
  addClientTaxRate,
  updateDefaultClientTaxRate,
  type ClientTaxRateDetails,
} from '@alga-psa/clients/actions';
import { getTaxRatesAsync } from '../../lib/billingHelpers';
import type { InvoiceCopyRecipientInput } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import { useClientBillingUpdatePermission } from './useClientBillingUpdatePermission';
import BillingConfigForm from './BillingConfigForm';
import { toCopyRecipientInputs } from './InvoiceCopyRecipientsField';
import { loadInvoiceCopyGroups, type InvoiceCopyGroup } from './loadInvoiceCopyGroups';
import ClientTaxRates from './ClientTaxRates';
import ClientZeroDollarInvoiceSettings from './ClientZeroDollarInvoiceSettings';
import ClientDefaultTimeEntryServiceSettings from './ClientDefaultTimeEntryServiceSettings';
import ClientCreditExpirationSettings from './ClientCreditExpirationSettings';
import ClientCreditDrawdownSettings from './ClientCreditDrawdownSettings';
import ClientExternalCreditSettings from './ClientExternalCreditSettings';
import ClientPrepaidBalanceAlertSettings from './ClientPrepaidBalanceAlertSettings';
import ClientContractAssignment from './ClientContractAssignment';
import ClientBillingProfiles from './ClientBillingProfiles';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  userFacingErrorMessage,
} from '@alga-psa/ui/lib/errorHandling';
import { ClientBillingSchedule } from './ClientBillingSchedule';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { paymentTermIdSchema } from '@alga-psa/shared/billingClients/paymentTermRules';

interface BillingConfigurationProps {
    client: IClient;
    /** Saves the client fields, and the copy recipients when given, in one transaction. */
    onSave: (
        updatedClient: Partial<IClient>,
        options?: { invoiceCopyRecipients?: InvoiceCopyRecipientInput[] },
    ) => void | Promise<void>;
    contacts?: IContact[];
}

/** The form fields that Save stores, all columns of the client record. */
const SAVED_FIELDS = [
    'payment_terms',
    'preferred_payment_method',
    'auto_invoice',
    'invoice_delivery_method',
    'invoice_template_id',
    'billing_contact_id',
    'billing_email',
    'region_code',
    'default_currency_code',
] as const;

const isReturnedActionError = (value: unknown) =>
    isActionMessageError(value) || isActionPermissionError(value);

const BillingConfiguration: React.FC<BillingConfigurationProps> = ({ client, onSave, contacts = [] }) => {
    const { t } = useTranslation('msp/clients');
    const [activeTab, setActiveTab] = useState('general');
    const [billingConfig, setBillingConfig] = useState({
        // '' = unset: follows the tenant default. Legacy free text is treated as unset,
        // matching due-date calculation. The stored text stays until another term is chosen.
        payment_terms: paymentTermIdSchema.safeParse(client.payment_terms).data ?? '',
        credit_limit: client.credit_limit || 0,
        preferred_payment_method: client.preferred_payment_method || '',
        auto_invoice: client.auto_invoice || false,
        invoice_delivery_method: client.invoice_delivery_method || '',
        invoice_template_id: client.invoice_template_id || '',
        billing_contact_id: client.billing_contact_id || '',
        billing_email: client.billing_email || '',
        region_code: client.region_code || null,
        default_currency_code: client.default_currency_code || 'USD',
    });
    // What the form loaded with, then what it last saved. Only fields that differ from it are sent, so a
    // value the form merely shows differently (a legacy payment term, an unset auto_invoice) is not a change.
    const savedConfigRef = React.useRef(billingConfig);
    const readOnly = !useClientBillingUpdatePermission().canUpdate;

    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [isSavingBillingConfig, setIsSavingBillingConfig] = useState(false);
    const [taxRates, setTaxRates] = useState<ITaxRate[]>([]);
    const [clientTaxRates, setClientTaxRates] = useState<ClientTaxRateDetails[]>([]);

    // One server round trip for everything the Billing setup view reads on mount
    // (server actions run serially per browser). A part that failed in the bundle
    // is handed down as undefined, so its section fetches (and reports) on its own.
    const [bundleState, setBundleState] = useState<'loading' | 'ready' | 'failed'>('loading');
    const [bundle, setBundle] = useState<ClientBillingSetupBundle | null>(null);

    React.useEffect(() => {
        let cancelled = false;
        setBundleState('loading');
        setBundle(null);
        const load = async () => {
            try {
                const result = await getClientBillingSetupBundle(client.client_id);
                if (cancelled) return;
                if (!result || isReturnedActionError(result) || typeof result !== 'object') {
                    setBundleState('failed');
                    return;
                }
                setBundle(result);
                setBundleState('ready');
            } catch (error) {
                if (cancelled) return;
                console.error('Failed to load billing setup bundle, falling back to per-section loads:', error);
                setBundleState('failed');
            }
        };
        void load();
        return () => {
            cancelled = true;
        };
    }, [client.client_id]);

    const part = <T,>(p: BillingSetupBundlePart<T> | undefined): T | undefined =>
        p && p.ok ? p.data : undefined;

    React.useEffect(() => {
        if (bundleState === 'loading') return;
        if (bundle) {
            const bundledTaxRates = part(bundle.taxRates);
            const bundledClientTaxRates = part(bundle.clientTaxRates);
            if (bundledTaxRates && bundledClientTaxRates) {
                setTaxRates(bundledTaxRates);
                setClientTaxRates(bundledClientTaxRates);
                setErrorMessage(null);
                return;
            }
        }
        const fetchData = async () => {
            try {
                // Independent reads: issue together rather than one after the other.
                const [fetchedTaxRates, fetchedClientTaxRates] = await Promise.all([
                    getTaxRatesAsync(),
                    getClientTaxRates(client.client_id),
                ]);
                setTaxRates(fetchedTaxRates);

                if (isReturnedActionError(fetchedClientTaxRates)) {
                    const message = getErrorMessage(fetchedClientTaxRates);
                    setErrorMessage(message);
                    setClientTaxRates([]);
                    handleError(fetchedClientTaxRates);
                    return;
                }

                setClientTaxRates(fetchedClientTaxRates);
                setErrorMessage(null);
            } catch (error) {
                const message = t('billingConfiguration.taxRatesLoadError', { defaultValue: 'Failed to load tax rate configuration.' });
                setErrorMessage(message);
                handleError(error, message);
            }
        };
        fetchData();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [client.client_id, bundleState, bundle]);

    const [copyRecipients, setCopyRecipients] = useState<InvoiceCopyRecipientsState | null>(null);
    const [copyRecipientsChanged, setCopyRecipientsChanged] = useState(false);
    const [copyGroups, setCopyGroups] = useState<InvoiceCopyGroup[]>([]);

    React.useEffect(() => {
        if (bundleState === 'loading') return;
        let cancelled = false;
        setCopyGroups([]);
        const load = async () => {
            try {
                const loaded = part(bundle?.invoiceCopyRecipients)
                    ?? await getInvoiceCopyRecipients({ clientId: client.client_id });
                if (cancelled) return;
                if (isReturnedActionError(loaded)) {
                    // Without billing:read the list is left out, like the client's other billing fields.
                    if (!isActionPermissionError(loaded)) handleError(loaded);
                    return;
                }
                setCopyRecipients(loaded);
                setCopyRecipientsChanged(false);
                const groups = await loadInvoiceCopyGroups(client.client_id);
                if (!cancelled) setCopyGroups(groups);
            } catch (error) {
                if (!cancelled) console.error('Failed to load invoice copy recipients:', error);
            }
        };
        void load();
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [client.client_id, bundleState, bundle]);

    /** Counts saved changes to the billing profiles: they decide what the billing schedule applies to. */
    const [profilesVersion, setProfilesVersion] = useState(0);

    // The default billing profile can hold the main recipient, and it is edited further down this screen.
    // Only that answer is taken over: the list itself may have unsaved changes.
    const refreshMainRecipient = async () => {
        if (!copyRecipients) return;
        try {
            const latest = await getInvoiceCopyRecipients({ clientId: client.client_id });
            if (isReturnedActionError(latest)) return;
            setCopyRecipients((current) => current && { ...current, hasOtherMainRecipient: latest.hasOtherMainRecipient });
        } catch (error) {
            console.error('Failed to refresh the main invoice recipient:', error);
        }
    };

    const handleSelectChange = (name: string) => async (value: string) => {
        setBillingConfig(prev => ({ ...prev, [name]: value }));
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (isSavingBillingConfig) {
            return;
        }
        setIsSavingBillingConfig(true);
        try {
            const submitted = billingConfig;
            const saved = savedConfigRef.current;
            const updates: Partial<IClient> = {};
            for (const field of SAVED_FIELDS) {
                if ((submitted[field] ?? '') !== (saved[field] ?? '')) {
                    Object.assign(updates, { [field]: submitted[field] });
                }
            }
            if ('invoice_template_id' in updates) {
                // '' clears the stored template.
                updates.invoice_template_id = submitted.invoice_template_id?.trim() || '';
            }

            const invoiceCopyRecipients = copyRecipients && copyRecipientsChanged
                ? toCopyRecipientInputs(copyRecipients.recipients)
                : undefined;

            if (invoiceCopyRecipients) {
                await onSave(updates, { invoiceCopyRecipients });
            } else if (Object.keys(updates).length > 0) {
                await onSave(updates);
            }
            savedConfigRef.current = submitted;

            if (invoiceCopyRecipients) {
                setCopyRecipientsChanged(false);
                // Take over the stored rows, with their status.
                try {
                    const latest = await getInvoiceCopyRecipients({ clientId: client.client_id });
                    if (!isReturnedActionError(latest)) setCopyRecipients(latest);
                } catch (error) {
                    console.error('Failed to reload invoice copy recipients:', error);
                }
            }

            toast.success(t('billingConfiguration.saveSuccess', { defaultValue: 'Billing configuration saved successfully' }));
        } catch (error) {
            const fallbackMessage = t('billingConfiguration.saveError', { defaultValue: 'Failed to save billing configuration' });
            setErrorMessage(userFacingErrorMessage(error, fallbackMessage));
            handleError(error, isReturnedActionError(error) ? undefined : fallbackMessage);
        } finally {
            setIsSavingBillingConfig(false);
        }
    };

    const handleAssignDefaultTaxRate = async (taxRateId: string) => {
        if (!taxRateId) return;
        try {
            const newClientTaxRateData: Pick<IClientTaxRateAssociation, 'client_id' | 'tax_rate_id'> = {
                client_id: client.client_id,
                tax_rate_id: taxRateId
            };
            const assignResult = await addClientTaxRate(newClientTaxRateData);
            if (isReturnedActionError(assignResult)) {
                throw assignResult;
            }

            const updatedClientTaxRates = await getClientTaxRates(client.client_id);
            if (isReturnedActionError(updatedClientTaxRates)) {
                throw updatedClientTaxRates;
            }

            setClientTaxRates(updatedClientTaxRates);
            setErrorMessage(null);
            toast.success(t('billingConfiguration.defaultTaxAssignedSuccess', { defaultValue: 'Default tax rate assigned successfully' }));
        } catch (error) {
            const fallbackMessage = t('billingConfiguration.defaultTaxAssignError', { defaultValue: 'Failed to assign default tax rate' });
            const errorMessage = getErrorMessage(error);
            const message = errorMessage === 'An unexpected error occurred' ? fallbackMessage : errorMessage;
            setErrorMessage(message);
            handleError(error, isReturnedActionError(error) ? undefined : fallbackMessage);
            throw error;
        }
    };

    const handleChangeDefaultTaxRate = async (newTaxRateId: string) => {
        if (!newTaxRateId) return;
        try {
            const updateResult = await updateDefaultClientTaxRate(client.client_id, newTaxRateId);
            if (isReturnedActionError(updateResult)) {
                throw updateResult;
            }

            const updatedClientTaxRates = await getClientTaxRates(client.client_id);
            if (isReturnedActionError(updatedClientTaxRates)) {
                throw updatedClientTaxRates;
            }

            setClientTaxRates(updatedClientTaxRates);
            setErrorMessage(null);
            toast.success(t('billingConfiguration.defaultTaxChangedSuccess', { defaultValue: 'Default tax rate changed successfully' }));
        } catch (error) {
            const fallbackMessage = t('billingConfiguration.defaultTaxChangeError', { defaultValue: 'Failed to change default tax rate' });
            const errorMessage = getErrorMessage(error);
            const message = errorMessage === 'An unexpected error occurred' ? fallbackMessage : errorMessage;
            setErrorMessage(message);
            handleError(error, isReturnedActionError(error) ? undefined : fallbackMessage);
            throw error;
        }
    };

    const handleTaxRateCreated = async () => {
        try {
            const updatedTaxRates = await getTaxRatesAsync();
            setTaxRates(updatedTaxRates);
            toast.success(t('billingConfiguration.taxRateCreatedSuccess', { defaultValue: 'Tax rate created successfully' }));
        } catch (error) {
            const message = t('billingConfiguration.taxRatesRefreshError', { defaultValue: 'Failed to refresh tax rates list.' });
            setErrorMessage(message);
            handleError(error, message);
        }
    };

    return (
        <>
            {errorMessage && (
                <Dialog
                    id="billing-config-error"
                    title={t('billingConfiguration.errorDialogTitle', { defaultValue: 'Error' })}
                    isOpen={!!errorMessage}
                    onClose={() => setErrorMessage(null)}
                    draggable={false}
                    footer={
                        <div className="flex justify-end space-x-toolbar">
                            <Button
                                id="close-error-dialog-btn"
                                onClick={() => setErrorMessage(null)}
                                variant="secondary"
                            >
                                {t('common.actions.close', { defaultValue: 'Close' })}
                            </Button>
                        </div>
                    }
                >
                    <div className="space-y-block">
                        <p className="text-sm text-red-600">{errorMessage}</p>
                    </div>
                </Dialog>
            )}

            <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
                <TabsList className="mb-head">
                    <TabsTrigger value="general">{t('billingConfiguration.general', { defaultValue: 'General' })}</TabsTrigger>
                    <TabsTrigger value="contracts">{t('billingConfiguration.contracts', { defaultValue: 'Contracts' })}</TabsTrigger>
                    <TabsTrigger value="taxRates">{t('billingConfiguration.taxRates', { defaultValue: 'Tax rates' })}</TabsTrigger>
                </TabsList>
                <TabsContent value="general">
                    {/* The form wraps only what handleSubmit saves. The Contracts tab renders
                        ClientContractAssignment, whose edit dialog has its own <form>; it must
                        never sit inside this one (nested forms are invalid HTML and React submit
                        events bubble to the outer onSubmit). */}
                    {bundleState === 'loading' ? (
                        <div className="py-empty text-center text-sm text-[rgb(var(--color-text-500))]" id="billing-setup-loading">
                            {t('common.states.loading', { defaultValue: 'Loading...' })}
                        </div>
                    ) : (
                    <form onSubmit={handleSubmit}>
                        <BillingConfigForm
                            readOnly={readOnly}
                            billingConfig={billingConfig}
                            handleSelectChange={handleSelectChange}
                            contacts={contacts}
                            clientId={client.client_id}
                            initialTenantDefaultTerms={part(bundle?.tenantDefaultPaymentTerms)}
                            initialTemplates={part(bundle?.invoiceTemplates)}
                            initialDefaultTemplate={part(bundle?.defaultInvoiceTemplate)}
                            initialTaxRegions={part(bundle?.taxRegions)}
                            copyRecipients={copyRecipients}
                            copyGroups={copyGroups}
                            onCopyRecipientsChange={(recipients) => {
                                setCopyRecipients((current) => current && { ...current, recipients });
                                setCopyRecipientsChanged(true);
                            }}
                        />

                        <ClientBillingSchedule
                            readOnly={readOnly}
                            clientId={client.client_id}
                            initialConfig={part(bundle?.billingCycleAnchor)}
                            initialProfileCycles={part(bundle?.billingProfileCycles)}
                            profilesVersion={profilesVersion}
                        />

                        <ClientBillingProfiles
                            readOnly={readOnly}
                            clientId={client.client_id}
                            initialProfiles={part(bundle?.billingProfiles)}
                            initialAutopayByProfileId={part(bundle?.billingProfiles) ? bundle?.autopayByProfileId : undefined}
                            onChanged={() => {
                                setProfilesVersion((version) => version + 1);
                                void refreshMainRecipient();
                            }}
                        />

                        <ClientZeroDollarInvoiceSettings
                            clientId={client.client_id}
                            initialSettings={part(bundle?.contractLineSettings)}
                        />

                        <ClientDefaultTimeEntryServiceSettings
                            clientId={client.client_id}
                            initialSettings={part(bundle?.contractLineSettings)}
                            initialServices={part(bundle?.hourlyServices)}
                        />

                        <ClientCreditExpirationSettings
                            clientId={client.client_id}
                            initialSettings={part(bundle?.contractLineSettings)}
                        />

                        <ClientPrepaidBalanceAlertSettings
                            clientId={client.client_id}
                            defaultCurrencyCode={client.default_currency_code}
                            initialSettings={part(bundle?.prepaidAlertSettings)}
                            initialContractOverrides={part(bundle?.prepaidContractOverrides)}
                        />

                        <ClientCreditDrawdownSettings
                            clientId={client.client_id}
                            initialSettings={part(bundle?.contractLineSettings)}
                            initialServiceTypes={part(bundle?.serviceTypes)}
                            initialResolvedPolicy={part(bundle?.resolvedCreditDrawdownPolicy)}
                        />

                        <ClientExternalCreditSettings
                            clientId={client.client_id}
                            initialSettings={part(bundle?.contractLineSettings)}
                        />

                        <DrawerFooter>
                            <Button
                                id="save-billing-config-btn"
                                type="submit"
                                variant="default"
                                disabled={isSavingBillingConfig}
                            >
                                {isSavingBillingConfig
                                    ? t('common:actions.saving')
                                    : t('billingConfiguration.save', { defaultValue: 'Save billing configuration' })}
                            </Button>
                        </DrawerFooter>
                    </form>
                    )}
                </TabsContent>

                <TabsContent value="contracts" className="space-y-block">
                    <ClientContractAssignment clientId={client.client_id} />
                </TabsContent>

                <TabsContent value="taxRates">
                    <ClientTaxRates
                        clientId={client.client_id}
                        clientTaxRate={clientTaxRates.find(ctr => ctr.is_default) || null}
                        taxRates={taxRates}
                        onAssignDefault={handleAssignDefaultTaxRate}
                        onChangeDefault={handleChangeDefaultTaxRate}
                        onTaxRateCreated={handleTaxRateCreated}
                    />
                </TabsContent>
            </Tabs>
        </>
    );
};

export default BillingConfiguration;
