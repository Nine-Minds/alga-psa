import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { Input } from '@alga-psa/ui/components/Input';
import { getInvoiceTemplatesAsync, getDefaultTemplateAsync, getActiveTaxRegionsAsync } from '../../lib/billingHelpers';
import { IInvoiceTemplate } from '@alga-psa/types';
import { IContact } from '@alga-psa/types';
import { ITaxRegion } from '@alga-psa/types'; // Added
import { FileText, Settings } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { isValidEmail } from '@alga-psa/core';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import QuickAddContact from '../contacts/QuickAddContact';
import InvoiceCopyRecipientsField from './InvoiceCopyRecipientsField';
import type { InvoiceCopyRecipientsState } from '../../actions/invoiceCopyRecipientActions';
import type { InvoiceCopyGroup } from './loadInvoiceCopyGroups';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
    paymentMethodOptions,
    paymentTermsOptions,
    tenantDefaultPaymentTermsLabel,
} from '@alga-psa/shared/billingClients/paymentPreferenceOptions';
import { DEFAULT_PAYMENT_TERMS } from '@alga-psa/shared/billingClients/paymentPreferences';
import { builtInTerms } from '@alga-psa/shared/billingClients/paymentTermRules';
import { getClientPaymentTerms, getTenantDefaultPaymentTerms } from '../../actions/clientBillingProfileActions';

interface BillingConfigFormProps {
    canUpdateInvoiceTemplate?: boolean;
    canUpdateClientFields?: boolean;
    billingConfig: {
        payment_terms: string;
        preferred_payment_method: string;
        invoice_delivery_method: string;
        invoice_template_id?: string;
        billing_contact_id?: string;
        billing_email?: string;
        region_code?: string | null; // Added for tax region
        default_currency_code?: string | null; // Added
    };
    handleSelectChange: (name: string) => (value: string) => void;
    clientId: string;
    contacts: IContact[];
    /** Preloaded by the billing-setup bundle; each absent slice is fetched here. */
    initialTenantDefaultTerms?: string;
    initialTemplates?: IInvoiceTemplate[];
    initialDefaultTemplate?: IInvoiceTemplate | null;
    initialTaxRegions?: Pick<ITaxRegion, 'region_code' | 'region_name'>[];
    /** "Also send invoices to"; not shown until the list has loaded. */
    copyRecipients?: InvoiceCopyRecipientsState | null;
    /** Contact groups that list can be filled from. */
    copyGroups?: InvoiceCopyGroup[];
    onCopyRecipientsChange?: (recipients: InvoiceCopyRecipientsState['recipients']) => void;
    /** Disable editing billing fields and copy recipients. */
    readOnly?: boolean;
}

const BillingConfigForm: React.FC<BillingConfigFormProps> = ({
    canUpdateInvoiceTemplate = false,
    canUpdateClientFields = true,
    billingConfig,
    handleSelectChange,
    clientId,
    contacts,
    initialTenantDefaultTerms,
    initialTemplates,
    initialDefaultTemplate,
    initialTaxRegions,
    copyRecipients,
    copyGroups,
    onCopyRecipientsChange,
    readOnly = false,
}) => {
    const { t } = useTranslation('msp/clients');
    // Option labels live in `features/billing`, shared with tenant billing settings.
    const { t: tBilling } = useTranslation('features/billing');
    const [tenantDefaultTerms, setTenantDefaultTerms] = useState<string>(initialTenantDefaultTerms ?? DEFAULT_PAYMENT_TERMS);
    const [catalog, setCatalog] = useState(builtInTerms);
    const [templates, setTemplates] = useState<IInvoiceTemplate[]>(initialTemplates ?? []);
    const [defaultTemplate, setDefaultTemplate] = useState<IInvoiceTemplate | null>(initialDefaultTemplate ?? null);
    const [contactFilterState, setContactFilterState] = useState<'all' | 'active' | 'inactive'>('active');
    const [isLoadingTemplates, setIsLoadingTemplates] = useState(!(initialTemplates && initialDefaultTemplate !== undefined)); // Renamed
    const [taxRegions, setTaxRegions] = useState<Pick<ITaxRegion, 'region_code' | 'region_name'>[]>(initialTaxRegions ?? []); // Added
    const [isLoadingTaxRegions, setIsLoadingTaxRegions] = useState(!initialTaxRegions); // Added
    const [errorTaxRegions, setErrorTaxRegions] = useState<string | null>(null); // Added
    const preloadedRef = useRef({
        terms: initialTenantDefaultTerms !== undefined,
        templates: !!initialTemplates && initialDefaultTemplate !== undefined,
        regions: !!initialTaxRegions,
    });
    const [isQuickAddContactOpen, setIsQuickAddContactOpen] = useState(false);
    const [billingContacts, setBillingContacts] = useState<IContact[]>(contacts);

    useEffect(() => {
        setBillingContacts(contacts);
    }, [contacts]);

    useEffect(() => {
        const loadTemplateData = async () => { // Renamed function
            try {
                const [loadedTemplates, loadedDefault] = await Promise.all([
                    getInvoiceTemplatesAsync(),
                    getDefaultTemplateAsync()
                ]);
                
                setTemplates(loadedTemplates);
                setDefaultTemplate(loadedDefault);
            } catch (error) {
                console.error('Error loading data:', error);
            } finally {
                setIsLoadingTemplates(false); // Use renamed state setter
            }
        };

        const loadTaxRegions = async () => { // Added function
           try {
               setIsLoadingTaxRegions(true);
               const regions = await getActiveTaxRegionsAsync();
               setTaxRegions(regions);
               setErrorTaxRegions(null);
           } catch (error) {
               console.error('Error loading tax regions:', error);
               setErrorTaxRegions(t('billingConfigForm.taxRegionsLoadError', { defaultValue: 'Failed to load tax regions.' }));
               setTaxRegions([]); // Clear regions on error
           } finally {
               setIsLoadingTaxRegions(false);
           }
        };

        const loadTenantDefaultTerms = async () => {
            try {
                const [terms, options] = await Promise.all([getTenantDefaultPaymentTerms(), getClientPaymentTerms()]);
                setCatalog(options);
                // On an action error keep the Net 30 system fallback for the label.
                if (typeof terms === 'string') setTenantDefaultTerms(terms);
            } catch (error) {
                console.error('Error loading tenant default payment terms:', error);
            }
        };

        // Slices preloaded by the billing-setup bundle skip their own (first) fetch.
        const preloaded = preloadedRef.current;
        preloadedRef.current = { terms: false, templates: false, regions: false };
        if (!preloaded.terms) loadTenantDefaultTerms();
        if (!preloaded.templates) loadTemplateData();
        if (!preloaded.regions) loadTaxRegions();
    }, [t]);

    const templateOptions = templates.map(template => ({
        value: template.template_id,
        label: (
            <div className="flex items-center gap-toolbar">
                {template.isStandard ? (
                    <div className="flex items-center gap-1">
                        <FileText className="w-4 h-4" /> 
                        {template.name} 
                        <span className="text-[rgb(var(--color-text-500))]">{t('billingConfigForm.standardTemplateLabel', { defaultValue: '(Standard)' })}</span>
                        {template.isTenantDefault && <span className="text-blue-500">{t('billingConfigForm.defaultTemplateLabel', { defaultValue: '(Default)' })}</span>}
                    </div>
                ) : (
                    <div className="flex items-center gap-1">
                        <Settings className="w-4 h-4" /> 
                        {template.name}
                        {template.isTenantDefault && <span className="text-blue-500">{t('billingConfigForm.defaultTemplateLabel', { defaultValue: '(Default)' })}</span>}
                    </div>
                )}
            </div>
        )
    }));

    // The first option is a real "unset" state with value '': it stores nothing,
    // so the client keeps following the tenant default. A resolved term is never
    // saved on the client's behalf.
    const termsOptions = [
        { value: '', label: tenantDefaultPaymentTermsLabel(tBilling, tenantDefaultTerms, catalog) },
        ...paymentTermsOptions(tBilling, catalog, billingConfig.payment_terms),
    ];
    const methodOptions = paymentMethodOptions(tBilling);

    const deliveryMethodOptions = [
        { value: 'email', label: t('billingConfigForm.deliveryMethods.email', { defaultValue: 'Email' }) },
        { value: 'mail', label: t('billingConfigForm.deliveryMethods.mail', { defaultValue: 'Mail' }) },
        { value: 'both', label: t('billingConfigForm.deliveryMethods.both', { defaultValue: 'Both' }) }
    ];

    const taxRegionOptions = taxRegions.map(region => ({
       value: region.region_code,
       label: region.region_name
    }));

    // A contact added on this form a moment ago is not in the loaded candidates yet.
    const copyCandidates = copyRecipients ? [
        ...copyRecipients.candidates,
        ...billingContacts.filter((contact) => !contact.is_inactive
            && !copyRecipients.candidates.some((known) => known.contact_name_id === contact.contact_name_id)),
    ] : [];
    // From the values on the form, saved or not. Only an active contact of this client counts.
    const billingContact = copyCandidates.find((contact) => contact.client_id === clientId
        && contact.contact_name_id === billingConfig.billing_contact_id);
    const hasMainRecipient = isValidEmail(billingContact?.email)
        || isValidEmail(billingConfig.billing_email)
        || Boolean(copyRecipients?.hasOtherMainRecipient);

    return (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-field">
            <div className="md:col-span-2">
                <div className="text-base mb-block font-medium text-[rgb(var(--color-text-900))]">
                    {t('billingConfigForm.billingContactInformation', { defaultValue: 'Billing contact information' })}
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-field">
                    <div className="space-y-label">
                        <label className="block text-sm font-medium mb-label text-[rgb(var(--color-text-700))]">
                            {t('billingConfigForm.billingContact', { defaultValue: 'Billing contact' })}
                        </label>
                        <ContactPicker
                            id="client-billing-contact-select"
                            contacts={billingContacts}
                            onValueChange={(contactId: string) => { // Use onValueChange and add type
                                handleSelectChange('billing_contact_id')(contactId);
                                // Clear billing email if contact is selected, keep it if contact is cleared
                                if (contactId) {
                                    handleSelectChange('billing_email')('');
                                }
                            }}
                            value={billingConfig.billing_contact_id || ''}
                            clientId={clientId}
                            // Removed filterState, onFilterStateChange, and fitContent pp ps
                            onAddNew={() => setIsQuickAddContactOpen(true)}
                            disabled={readOnly}
                        />
                        <QuickAddContact
                            isOpen={isQuickAddContactOpen}
                            onClose={() => setIsQuickAddContactOpen(false)}
                            onContactAdded={(newContact) => {
                                setBillingContacts((prevContacts) => {
                                    const existingIndex = prevContacts.findIndex((contact) => contact.contact_name_id === newContact.contact_name_id);
                                    if (existingIndex >= 0) {
                                        const nextContacts = [...prevContacts];
                                        nextContacts[existingIndex] = newContact;
                                        return nextContacts;
                                    }
                                    return [...prevContacts, newContact];
                                });
                                handleSelectChange('billing_contact_id')(newContact.contact_name_id);
                                handleSelectChange('billing_email')('');
                                setIsQuickAddContactOpen(false);
                            }}
                            selectedClientId={clientId}
                        />
                    </div>
                    <div className="space-y-field">
                        <Input
                            id="client-billing-email-input"
                            disabled={readOnly}
                            label={t('billingConfigForm.alternativeBillingEmail', { defaultValue: 'Alternative billing email' })}
                            type="email"
                            value={billingConfig.billing_email || ''}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                                const newValue = e.target.value;
                                handleSelectChange('billing_email')(newValue);
                                // Clear billing contact if email is entered, keep it if email is cleared
                                if (newValue) {
                                    handleSelectChange('billing_contact_id')('');
                                }
                            }}
                            placeholder={t('billingConfigForm.alternativeBillingEmailHelp', { defaultValue: 'billing@example.com' })}
                        />
                    </div>
                </div>
                {copyRecipients && onCopyRecipientsChange && (
                    <div className="mt-block">
                        <InvoiceCopyRecipientsField
                            id="client-invoice-copies"
                            clientId={clientId}
                            recipients={copyRecipients.recipients}
                            candidates={copyCandidates}
                            groups={copyGroups}
                            noMainRecipient={!hasMainRecipient}
                            onChange={onCopyRecipientsChange}
                            disabled={readOnly}
                        />
                    </div>
                )}
            </div>

            <div className="space-y-field">
                <CustomSelect
                    id="client-invoice-template-select"
                    label={t('billingConfigForm.invoiceTemplate', { defaultValue: 'Invoice template' })}
                    containerClassName="mb-0"
                    value={billingConfig.invoice_template_id ?? ''}
                    allowClear
                    placeholder={!billingConfig.invoice_template_id && defaultTemplate 
                        ? t('billingConfigForm.usingDefaultTemplate', { defaultValue: 'Using default template: {{name}}', name: defaultTemplate.name })
                        : t('billingConfigForm.invoiceTemplateHelp', { defaultValue: 'Select a template or use default' })}
                    onValueChange={handleSelectChange('invoice_template_id')}
                    disabled={isLoadingTemplates || !canUpdateInvoiceTemplate}
                    options={templateOptions}
                />
            </div>

            <div className="space-y-field">
                <CurrencyPicker
                    label={t('billingConfigForm.defaultCurrency', { defaultValue: 'Default currency' })}
                    containerClassName="mb-0"
                    value={billingConfig.default_currency_code || 'USD'}
                    onValueChange={handleSelectChange('default_currency_code')}
                    disabled={!canUpdateClientFields}
                />
            </div>

            <div className="space-y-field">
                <CustomSelect
                    id="client-payment-terms-select"
                    label={t('billingConfigForm.paymentTermsLabel', { defaultValue: 'Payment terms' })}
                    containerClassName="mb-0"
                    value={billingConfig.payment_terms}
                    onValueChange={handleSelectChange('payment_terms')}
                    disabled={readOnly}
                    options={termsOptions}
                />
            </div>

            <div className="space-y-field">
                <CustomSelect
                    label={t('billingConfigForm.preferredPaymentMethod', { defaultValue: 'Preferred payment method' })}
                    containerClassName="mb-0"
                    value={billingConfig.preferred_payment_method}
                    onValueChange={handleSelectChange('preferred_payment_method')}
                    disabled={readOnly}
                    options={methodOptions}
                />
            </div>

            <div className="space-y-field">
                <CustomSelect
                    label={t('billingConfigForm.invoiceDeliveryMethod', { defaultValue: 'Invoice delivery method' })}
                    containerClassName="mb-0"
                    value={billingConfig.invoice_delivery_method}
                    onValueChange={handleSelectChange('invoice_delivery_method')}
                    disabled={readOnly}
                    options={deliveryMethodOptions}
                />
            </div>

           {/* Added Tax Region Dropdown */}
           <div className="space-y-help">
               <CustomSelect
                   id="client-tax-region-select"
                   label={t('billingConfigForm.defaultTaxRegion', { defaultValue: 'Default tax region' })}
                   containerClassName="mb-0"
                   value={billingConfig.region_code || ''}
                   placeholder={isLoadingTaxRegions ? t('billingConfigForm.loadingRegions', { defaultValue: 'Loading regions...' }) : t('billingConfigForm.selectTaxRegion', { defaultValue: 'Select tax region (optional)' })}
                   onValueChange={handleSelectChange('region_code')}
                   options={taxRegionOptions}
                   disabled={isLoadingTaxRegions || !canUpdateClientFields}
                   allowClear={true} // Allow clearing the selection
               />
               {errorTaxRegions && <p className="text-red-500 text-sm mt-help">{errorTaxRegions}</p>}
           </div>
        </div>
    );
};

export default BillingConfigForm;
