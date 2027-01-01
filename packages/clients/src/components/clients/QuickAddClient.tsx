'use client';

import { FormRow } from '@alga-psa/ui/components/FormSection';
import { FormSection } from '@alga-psa/ui/components/FormSection';
import { flushSync } from 'react-dom';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Form, type FormHandle } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import type { ClientLifecycleStatus, ContactPhoneNumberInput, CreateContactInput, IClient, IClientLocation } from '@alga-psa/types';
import { IContact } from '@alga-psa/types';
import { IUser } from '@shared/interfaces/user.interfaces';
import { Input } from '@alga-psa/ui/components/Input';
import { PhoneInput } from '@alga-psa/ui/components/PhoneInput';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import {
  Dialog,
  DialogContent,
  DialogTrigger
} from '@alga-psa/ui/components/Dialog';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';
import { getAllUsersBasicAsync } from '../../lib/usersHelpers';
import { createClient } from '@alga-psa/clients/actions/clientActions';
import { createClientLocation } from '@alga-psa/clients/actions/clientLocationActions';
import { getAllCountries, getTenantDefaultCountry, ICountry } from '@alga-psa/clients/actions/countryActions';
import { listContactPhoneTypeSuggestions, createClientContact } from '@alga-psa/clients/actions/contact-actions/contactActions';
import CountryPicker from '@alga-psa/ui/components/CountryPicker';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import toast from 'react-hot-toast';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { ChevronRight } from 'lucide-react';
import { QuickAddTagPicker } from '@alga-psa/tags/components/QuickAddTagPicker';
import { FieldWarnings } from '@alga-psa/ui/components/FieldWarnings';
import type { PendingTag } from '@alga-psa/types';
import { createTagsForEntity } from '@alga-psa/tags/actions/tagActions';
import { 
  validateClientForm, 
  validateClientNameField,
  validateWebsiteUrlField,
  validateEmailAddressField,
  validatePhoneNumberField,
  validateContactNameField,
  validatePostalCodeField,
  validateCityNameField,
  validateAddressField,
  validateStateProvinceField,
  validateIndustryField,
  validateNotesField,
  translateFieldValidation,
  type FieldValidation
} from '@alga-psa/validation';
import ContactPhoneNumbersEditor, {
  compactContactPhoneNumbers,
  validateContactPhoneNumbers,
} from '../contacts/ContactPhoneNumbersEditor';
import ContactEmailAddressesEditor, {
  compactContactEmailAddresses,
  validateContactEmailAddresses,
} from '../contacts/ContactEmailAddressesEditor';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

type CreateClientData = Omit<IClient, "client_id" | "created_at" | "updated_at" | "notes_document_id" | "status" | "tenant" | "deleted_at">;

type CreateLocationData = Omit<IClientLocation, "location_id" | "tenant" | "created_at" | "updated_at">;

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

type CreateContactData = Pick<IContact, 'full_name' | 'email' | 'role' | 'notes'> & Pick<
  CreateContactInput,
  'primary_email_canonical_type' | 'primary_email_custom_type' | 'additional_email_addresses'
> & {
  phone_numbers: ContactPhoneNumberInput[];
};

interface QuickAddClientProps {
  initialClientName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onClientAdded: (client: IClient) => void;
  trigger?: React.ReactNode;
  skipSuccessDialog?: boolean;
  initialLifecycleStatus?: ClientLifecycleStatus;
}

const QuickAddClient: React.FC<QuickAddClientProps> = ({
  open,
  onOpenChange,
  onClientAdded,
  trigger,
  initialLifecycleStatus = 'active',
  initialClientName = '',
}) => {
  const { t } = useTranslation('msp/clients');
  // Field messages live under common:clients.validation.*, not this page's namespace.
  const { t: tValidation } = useTranslation('common');
  const initialFormData: CreateClientData = {
    client_name: initialClientName,
    client_type: 'company',
    lifecycle_status: initialLifecycleStatus,
    url: '',
    notes: '',
    is_inactive: false,
    is_tax_exempt: false,
    billing_cycle: 'monthly' as const,
    properties: {
      industry: '',
      company_size: '',
      annual_revenue: '',
      website: '',
    },
    account_manager_id: null
  };

  // The tenant's own country, once resolved. Declared ahead of the initial form
  // data because every reset seeds the country field from it.
  const [tenantDefaultCountry, setTenantDefaultCountry] = useState<ICountry | null>(null);
  const hasEditedCountryRef = useRef(false);

  const initialLocationData: CreateLocationData = {
    client_id: '',
    location_name: 'Main Office',
    address_line1: '',
    address_line2: '',
    address_line3: '',
    city: '',
    state_province: '',
    postal_code: '',
    country_code: tenantDefaultCountry?.code ?? 'US',
    country_name: tenantDefaultCountry?.name ?? 'United States',
    region_code: null,
    is_billing_address: true,
    is_shipping_address: true,
    is_default: true,
    phone: '',
    fax: '',
    email: '',
    notes: '',
    is_active: true,
  };

  const initialContactData: CreateContactData = {
    full_name: '',
    phone_numbers: [],
    email: '',
    primary_email_canonical_type: 'work',
    primary_email_custom_type: null,
    additional_email_addresses: [],
    role: '',
    notes: '',
  };

  const [formData, setFormData] = useState<CreateClientData>(initialFormData);
  const [locationData, setLocationData] = useState<CreateLocationData>(initialLocationData);
  const [contactData, setContactData] = useState<CreateContactData>(initialContactData);
  const [contactPhoneValidationErrors, setContactPhoneValidationErrors] = useState<string[]>([]);
  const [contactEmailValidationErrors, setContactEmailValidationErrors] = useState<string[]>([]);
  const [customPhoneTypeSuggestions, setCustomPhoneTypeSuggestions] = useState<string[]>([]);
  const [internalUsers, setInternalUsers] = useState<IUser[]>([]);
  const [countries, setCountries] = useState<ICountry[]>([]);
  const [isLoadingUsers, setIsLoadingUsers] = useState(false);
  const [isLoadingCountries, setIsLoadingCountries] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // Plausibility warnings. Rendered beneath the field; never gate the save.
  const [fieldWarnings, setFieldWarnings] = useState<Record<string, string[]>>({});
  const [pendingTags, setPendingTags] = useState<PendingTag[]>([]);
  const router = useRouter();

  const getPrimaryContactPhone = (rows: ContactPhoneNumberInput[]): string => {
    return compactContactPhoneNumbers(rows).find((row) => row.is_default)?.phone_number ?? '';
  };

  const hasAnyContactData = (data: CreateContactData): boolean => {
    return !!(
      data.full_name.trim() ||
      (data.email ?? '').trim() ||
      compactContactEmailAddresses(data).additional_email_addresses.length > 0 ||
      compactContactPhoneNumbers(data.phone_numbers).length > 0 ||
      (data.role ?? '').trim()
    );
  };

  useEffect(() => {
    if (open) {
      setFormData(previous => ({ ...previous, client_name: initialClientName }));
      const fetchUsers = async () => {
        if (isLoadingUsers || internalUsers.length > 0) return;
        setIsLoadingUsers(true);
        try {
          const users = await getAllUsersBasicAsync();
          setInternalUsers(users);
        } catch (error: any) {
          handleError(error, t('quickAddClient.usersLoadError', {
            defaultValue: 'Failed to load users for account manager selection.',
          }));
        } finally {
          setIsLoadingUsers(false);
        }
      };

      const fetchCountries = async () => {
        if (isLoadingCountries || countries.length > 0) return;
        setIsLoadingCountries(true);
        try {
          // A missing tenant default must not empty the picker, so it fails soft.
          const [countriesData, tenantCountry] = await Promise.all([
            getAllCountries(),
            getTenantDefaultCountry().catch(() => null),
          ]);
          setCountries(countriesData);
          if (tenantCountry) {
            setTenantDefaultCountry(tenantCountry);
            // An in-progress selection outranks the default that arrives after it.
            setLocationData(prev => hasEditedCountryRef.current ? prev : {
              ...prev,
              country_code: tenantCountry.code,
              country_name: tenantCountry.name,
            });
          }
        } catch (error: any) {
          handleError(error, t('quickAddClient.countriesLoadError', {
            defaultValue: 'Failed to load countries.',
          }));
        } finally {
          setIsLoadingCountries(false);
        }
      };

      const fetchPhoneTypeSuggestions = async () => {
        try {
          const labels = await listContactPhoneTypeSuggestions();
          setCustomPhoneTypeSuggestions(labels);
        } catch (error: any) {
          handleError(error, t('quickAddClient.phoneTypeSuggestionsError', {
            defaultValue: 'Failed to load contact phone type suggestions.',
          }));
        }
      };


      fetchUsers();
      fetchCountries();
      fetchPhoneTypeSuggestions();
    } else {
      setFormData(initialFormData);
      setLocationData(initialLocationData);
      setContactData(initialContactData);
      hasEditedCountryRef.current = false;
      setContactPhoneValidationErrors([]);
      setContactEmailValidationErrors([]);
      setIsSubmitting(false);
      setError(null);
      setFieldErrors({});
      setPendingTags([]);

    }
  }, [open]);

  // Enterprise-grade field validation function (Microsoft/Meta/Salesforce style)
  const validateField = (fieldName: string, value: string, isSubmitting: boolean = false) => {
    let error: string | null = null;
    const trimmedValue = value.trim();

    // Structural error blocks; plausibility only warns.
    const applyField = (raw: FieldValidation) => {
      const result = translateFieldValidation(raw, tValidation);
      setFieldWarnings(prev => ({ ...prev, [fieldName]: result.warnings }));
      return result.error;
    };

    // An opinion about a value the field no longer holds is just noise.
    const clearWarnings = () => setFieldWarnings(prev => ({ ...prev, [fieldName]: [] }));

    // Handle spaces-only input for all fields
    if (/^\s+$/.test(value)) {
      clearWarnings();
      const fieldDisplayNames: Record<string, string> = {
        'company_name': t('quickAddClient.companyNamePlaceholder', { defaultValue: 'Company name' }),
        'url': t('quickAddClient.websiteUrl', { defaultValue: 'Website URL' }),
        'industry': t('quickAddClient.industry', { defaultValue: 'Industry' }),
        'location_email': t('quickAddClient.emailPlaceholder', { defaultValue: 'Email address' }),
        'location_phone': t('quickAddClient.phonePlaceholder', { defaultValue: 'Phone number' }),
        'city': t('quickAddClient.city', { defaultValue: 'City' }),
        'state_province': t('quickAddClient.stateProvince', { defaultValue: 'State/province' }),
        'address_line1': t('quickAddClient.address', { defaultValue: 'Address' }),
        'contact_name': t('quickAddClient.contactName', { defaultValue: 'Contact name' }),
        'contact_email': t('quickAddClient.contactEmail', { defaultValue: 'Contact email' }),
        'contact_phone': t('quickAddClient.contactPhone', { defaultValue: 'Contact phone' }),
        'notes': t('quickAddClient.notes', { defaultValue: 'Notes' })
      };
      const displayName = fieldDisplayNames[fieldName] || t('quickAddClient.validation.field', {
        defaultValue: 'Field',
      });
      error = t('quickAddClient.validation.onlySpaces', {
        field: displayName,
        defaultValue: '{{field}} cannot contain only spaces',
      });
      setFieldErrors(prev => ({
        ...prev,
        [fieldName]: error || ''
      }));
      return error;
    }

    // If field is empty, only validate required fields
    if (!trimmedValue) {
      clearWarnings();
      // Only client name is required, all other fields are optional
      if (fieldName === 'client_name' && isSubmitting) {
        error = tValidation('clients.validation.clientName.required', { defaultValue: 'Client name is required' });
      }
      // For optional fields, clear any existing errors when empty
      setFieldErrors(prev => ({
        ...prev,
        [fieldName]: ''
      }));
      return error;
    }
    
    switch (fieldName) {
      case 'client_name':
        error = applyField(validateClientNameField(value));
        break;
      case 'url':
        error = applyField(validateWebsiteUrlField(value));
        break;
      case 'industry':
        error = applyField(validateIndustryField(value));
        break;
      case 'location_email':
        error = applyField(validateEmailAddressField(value));
        break;
      // Both phone fields defer entirely to the shared validator. The inline copies
      // that used to run first duplicated its length and fake-pattern rules in
      // untranslatable English, so the user's language decided which message they saw.
      case 'location_phone':
        // A bare dial prefix means the user has not started typing yet.
        if (trimmedValue && !/^\+\d{1,4}\s*$/.test(trimmedValue)) {
          error = applyField(validatePhoneNumberField(trimmedValue));
        } else {
          clearWarnings();
        }
        break;
      case 'contact_phone':
        if (trimmedValue && !/^\+\d{1,4}\s*$/.test(trimmedValue)) {
          error = applyField(validatePhoneNumberField(trimmedValue));
        } else {
          clearWarnings();
        }
        break;
      case 'city':
        error = applyField(validateCityNameField(value));
        break;
      case 'state_province':
        error = applyField(validateStateProvinceField(value));
        break;
      case 'address_line1':
        error = applyField(validateAddressField(value));
        break;
      case 'contact_name':
        error = applyField(validateContactNameField(value));
        break;
      case 'contact_email':
        error = applyField(validateEmailAddressField(value));
        break;
      case 'notes':
        error = applyField(validateNotesField(value));
        break;
    }
    
    setFieldErrors(prev => ({
      ...prev,
      [fieldName]: error || ''
    }));
    
    return error;
  };
  
  const handleSubmit = async (e?: React.FormEvent, options?: { openAfterCreate?: boolean; addAnother?: boolean }) => {
    e?.preventDefault();
    if (isSubmitting) return;

    
    // Comprehensive validation
    const validationResult = validateClientForm({
      clientName: formData.client_name,
      websiteUrl: formData.url,
      industry: formData.properties?.industry,
      email: locationData.email,
      phone: locationData.phone,
      address: locationData.address_line1,
      city: locationData.city,
      stateProvince: locationData.state_province,
      postalCode: locationData.postal_code,
      countryCode: locationData.country_code,
      contactName: contactData.full_name,
      contactEmail: contactData.email ?? '',
      contactPhone: getPrimaryContactPhone(contactData.phone_numbers),
      notes: formData.notes
    }, tValidation);

    // Cross-field validation: if any contact field is filled, require name and email
    if (hasAnyContactData(contactData)) {
      if (!contactData.full_name.trim()) {
        validationResult.isValid = false;
        validationResult.errors.contact_name = t('quickAddClient.validation.contactNameRequired', {
          defaultValue: 'Full name is required when adding a contact',
        });
      }
      const currentContactEmailErrors = validateContactEmailAddresses(contactData, t);
      setContactEmailValidationErrors(currentContactEmailErrors);
      if (currentContactEmailErrors.length > 0) {
        validationResult.isValid = false;
        validationResult.errors.contact_email = currentContactEmailErrors[0]!;
      }
    }

    const currentContactPhoneErrors = validateContactPhoneNumbers(contactData.phone_numbers, { t });
    setContactPhoneValidationErrors(currentContactPhoneErrors);
    if (currentContactPhoneErrors.length > 0) {
      validationResult.isValid = false;
      validationResult.errors.contact_phone = currentContactPhoneErrors[0];
    }
    
    // Early return if validation fails - prevent async operations
    if (!validationResult.isValid) {
      flushSync(() => setFieldErrors(validationResult.errors));
      form.current?.check();

      return; // Stop here - don't proceed with async submit logic
    }

    setIsSubmitting(true);
    setError(null);
    try {
      const dataToSend = {
        ...formData,
        properties: formData.properties,
        account_manager_id: formData.account_manager_id === '' ? null : formData.account_manager_id
      };

      const result = await createClient(dataToSend);

      if (!result.success) {
        setError((result as { success: false; error: string }).error);
        setIsSubmitting(false);
        return;
      }

      const newClient = result.data;

      // Create location if any location data is provided (address, city, phone, or email)
      // Check if phone has actual number, not just country code
      const phoneCode = countries.find(c => c.code === locationData.country_code)?.phone_code || '';
      const hasActualPhone = locationData.phone?.trim() && 
                            locationData.phone.trim() !== phoneCode &&
                            locationData.phone.replace(/\s+/g, '').length > phoneCode.length;
      
      if (locationData.address_line1.trim() || locationData.city.trim() || 
          hasActualPhone || locationData.email?.trim()) {
        try {
          const locationResult = await createClientLocation(newClient.client_id, locationData);
          if (isReturnedActionError(locationResult)) {
            handleError(locationResult, t('quickAddClient.clientCreatedLocationFailed', { defaultValue: 'Client created but failed to add location.' }));
          }
        } catch (locationError) {
          handleError(locationError, t('quickAddClient.clientCreatedLocationFailed', { defaultValue: 'Client created but failed to add location.' }));
        }
      }

      // Create contact if contact data is provided
      if (hasAnyContactData(contactData)) {
        try {
          const sanitizedContactEmails = compactContactEmailAddresses(contactData);
          const contactResult = await createClientContact({
            clientId: newClient.client_id,
            fullName: contactData.full_name,
            email: sanitizedContactEmails.email ?? '',
            primaryEmailCanonicalType: sanitizedContactEmails.primary_email_canonical_type,
            primaryEmailCustomType: sanitizedContactEmails.primary_email_custom_type,
            additionalEmailAddresses: sanitizedContactEmails.additional_email_addresses,
            phoneNumbers: compactContactPhoneNumbers(contactData.phone_numbers),
            jobTitle: contactData.role ?? undefined,
            setAsClientDefault: true,
          });
          // A returned error is the specific, user-safe reason (e.g. the email already belongs to a
          // named contact at another client); handleError shows it in place of the fallback.
          if (isReturnedActionError(contactResult)) {
            handleError(contactResult, t('quickAddClient.clientCreatedContactFailed', { defaultValue: 'Client created but failed to add contact.' }));
          }
        } catch (contactError) {
          handleError(contactError, t('quickAddClient.clientCreatedContactFailed', { defaultValue: 'Client created but failed to add contact.' }));
        }
      }

      // Create tags for the new client
      let createdTags: typeof newClient.tags = [];
      if (pendingTags.length > 0) {
        try {
          createdTags = await createTagsForEntity(newClient.client_id, 'client', pendingTags);
          if (createdTags.length < pendingTags.length) {
            toast.error(t('quickAddClient.tagsNotCreated', {
              count: pendingTags.length - createdTags.length,
              defaultValue_one: '{{count}} tag could not be created',
              defaultValue_other: '{{count}} tags could not be created',
            }));
          }
        } catch (tagError) {
          console.error("Error creating client tags:", tagError);
        }
      }

      // Pass client with tags to callback
      const clientWithTags = { ...newClient, tags: createdTags };
      onClientAdded(clientWithTags);
      if (options?.openAfterCreate) {
        const clientDetailPath = `/msp/clients/${newClient.client_id}`;
        onOpenChange(false);
        window.setTimeout(() => {
          router.push(clientDetailPath);
        }, 0);
      } else if (options?.addAnother) {
        // Reset form but keep dialog open
        setFormData(initialFormData);
        setLocationData(initialLocationData);
        setContactData(initialContactData);
        hasEditedCountryRef.current = false;
        setContactPhoneValidationErrors([]);
        setContactEmailValidationErrors([]);
        setIsSubmitting(false);
        setError(null);
        setFieldErrors({});
        setPendingTags([]);

        toast.success(t('quickAddClient.created', {
          defaultValue: '"{{name}}" created. Add another client below.',
          name: newClient.client_name,
        }));
      } else {
        onOpenChange(false);
      }
      } catch (error: any) {
      console.error("Error creating client:", error);
      setError(t('quickAddClient.createFailed', { defaultValue: 'Failed to create client. Please try again.' }));
      setIsSubmitting(false);
    }
  };


  const handleClientChange = (field: string, value: string | boolean | null) => {
    setFormData(prev => {
      const updatedState = { ...prev };

      if (field.startsWith('properties.') && field !== 'properties.account_manager_id') {
        const propertyField = field.split('.')[1];
        if (!updatedState.properties) {
          updatedState.properties = {};
        }
        (updatedState.properties as any)[propertyField] = value;

        if (propertyField === 'website') {
          updatedState.url = value as string;
        }
      } else if (field === 'url') {
        updatedState.url = value as string;
        if (!updatedState.properties) {
          updatedState.properties = {};
        }
        updatedState.properties.website = value as string;
      } else if (field !== 'address') {
        (updatedState as any)[field] = value;
      }
      return updatedState;
    });
    
    // Clear errors when user starts typing
    const errorField = field.startsWith('properties.') ? field.split('.')[1] : field;
    if (fieldErrors[errorField]) {
      setFieldErrors(prev => ({
        ...prev,
        [errorField]: ''
      }));
    }
  };

  const handleLocationChange = (field: keyof CreateLocationData, value: string | boolean | null) => {
    setLocationData(prev => ({
      ...prev,
      [field]: value
    }));
    
    // Clear errors when user starts typing
    const validationFieldMap: Record<string, string> = {
      'email': 'location_email',
      'phone': 'location_phone',
      'city': 'city',
      'state_province': 'state_province',
      'address_line1': 'address_line1'
    };
    
    const validationField = validationFieldMap[field as string];
    if (validationField && fieldErrors[validationField]) {
      setFieldErrors(prev => ({
        ...prev,
        [validationField]: ''
      }));
    }
  };

  const handleContactChange = (
    field: keyof CreateContactData,
    value: string | ContactPhoneNumberInput[] | CreateContactInput['additional_email_addresses'] | null
  ) => {
    setContactData(prev => ({
      ...prev,
      [field]: value
    }));
    
    // Clear errors when user starts typing
    const validationFieldMap: Record<string, string> = {
      'full_name': 'contact_name',
      'email': 'contact_email',
      'phone_numbers': 'contact_phone'
    };
    
    const validationField = validationFieldMap[field as string];
    if (validationField && fieldErrors[validationField]) {
      setFieldErrors(prev => ({
        ...prev,
        [validationField]: ''
      }));
    }
  };

  // The picker and a late tenant default can both change the postal code rules.
  const postalCode = locationData.postal_code ?? '';
  const postalCodeError = /^\s+$/.test(postalCode)
    ? t('quickAddClient.validation.onlySpaces', {
        field: t('quickAddClient.postalCode', { defaultValue: 'Postal code' }),
        defaultValue: '{{field}} cannot contain only spaces',
      })
    : translateFieldValidation(validatePostalCodeField(postalCode, locationData.country_code), tValidation).error;

  const handleCountryChange = (countryCode: string, countryName: string) => {
    hasEditedCountryRef.current = true;
    setLocationData(prev => ({
      ...prev,
      country_code: countryCode,
      country_name: countryName
    }));
  };


  const form = useRef<FormHandle>(null);
  const footer = (
    <FormActions
      id="quick-add-client"
      cancelId="cancel-dialog-btn"
      saveId="create-client-btn"
      mode="create"
      form="quick-add-client-form"
      isSaving={isSubmitting}
      onCancel={() => {
        setFieldErrors({});
        onOpenChange(false);
      }}
      extra={
        <>
          <Button id="create-another-client-btn" type="button" variant="secondary" disabled={isSubmitting}
            onClick={() => { if (form.current?.check()) void handleSubmit(undefined, { addAnother: true }); }}>
            {t('quickAddClient.createAndAddAnother')}
          </Button>
          <Button id="create-view-client-btn" type="button" variant="secondary" disabled={isSubmitting}
            onClick={() => { if (form.current?.check()) void handleSubmit(undefined, { openAfterCreate: true }); }}>
            {t('quickAddClient.createAndView')}
          </Button>
        </>
      }
    />
  );

  return (
    <>
    <Dialog width="sections"
      id="quick-add-client-dialog"
      isOpen={open}
      onClose={() => onOpenChange(false)}
      title={t('quickAddClient.title', { defaultValue: 'New client' })}
      footer={footer}>
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent>
        <Form id="quick-add-client-form" ref={form} onSubmit={handleSubmit} error={error}>
          <FormSection title={t('quickAddClient.clientDetails')} description={t('common:form.sections.detailsHelp')}>
              <div>
                <FormField label={t('quickAddClient.clientName', { defaultValue: 'Client name' })} required error={formData.client_name.trim() ? fieldErrors.client_name : tValidation('clients.validation.clientName.required')} warnings={fieldWarnings.client_name ?? []}>
                  <Input
                  id="client-name"
                  data-automation-id="client-name-input"
                  value={formData.client_name}
                  onChange={(e) => {
                    handleClientChange('client_name', e.target.value);
                  }}
                  onBlur={() => {
                    validateField('client_name', formData.client_name);
                  }}
                  placeholder={t('quickAddClient.enterClientName', { defaultValue: 'Enter client name' })}
                  disabled={isSubmitting}
                />
                </FormField>
              </div>

              <FormRow columns={3}>
                <FormField label={t('quickAddClient.clientType', { defaultValue: 'Client type' })}>
                  <CustomSelect
                    id="client-type-select"
                    data-automation-id="client-type-select"
                    options={[
                      { value: 'company', label: t('quickAddClient.company', { defaultValue: 'Company' }) },
                      { value: 'individual', label: t('quickAddClient.individual', { defaultValue: 'Individual' }) }
                    ]}
                    value={formData.client_type}
                    onValueChange={(value) => handleClientChange('client_type', value)}
                    disabled={isSubmitting}
                  />
                </FormField>

                <FormField label={t('quickAddClient.lifecycleStatus', { defaultValue: 'Lifecycle' })}>
                  <CustomSelect
                    id="client-lifecycle-select"
                    data-automation-id="client-lifecycle-select"
                    options={[
                      { value: 'prospect', label: t('clientLifecycle.prospect', { defaultValue: 'Prospect' }) },
                      { value: 'active', label: t('clientLifecycle.active', { defaultValue: 'Active client' }) },
                      { value: 'former', label: t('clientLifecycle.former', { defaultValue: 'Former client' }) }
                    ]}
                    value={formData.lifecycle_status ?? 'active'}
                    onValueChange={(value) => handleClientChange('lifecycle_status', value)}
                    disabled={isSubmitting}
                  />
                </FormField>

                <FormField label={t('quickAddClient.accountManager', { defaultValue: 'Account manager' })}>
                  <UserPicker
                    id="account-manager-picker"
                    data-automation-id="account-manager-picker"
                    value={formData.account_manager_id || ''}
                    onValueChange={(value) => handleClientChange('account_manager_id', value)}
                    users={internalUsers}
                    getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                    disabled={isLoadingUsers || isSubmitting}
                    placeholder={isLoadingUsers
                      ? t('quickAddClient.loadingUsers', { defaultValue: 'Loading users...' })
                      : t('quickAddClient.selectAccountManager', { defaultValue: 'Select account manager' })}
                    buttonWidth="full"
                  />
                </FormField>
              </FormRow>

              {/* Tags */}
              <QuickAddTagPicker
                id="quick-add-client-tags"
                entityType="client"
                pendingTags={pendingTags}
                onPendingTagsChange={setPendingTags}
                disabled={isSubmitting}
              />
          </FormSection>
          <FormSection title={t('quickAddClient.clientLocation')} description={t('common:form.sections.locationHelp')}>
              <div>
                <FormField label={t('quickAddClient.streetAddress', { defaultValue: 'Street address' })} error={fieldErrors.address_line1}>
                  <Input
                  id="address-line-1"
                  data-automation-id="address-line-1"
                  value={locationData.address_line1}
                  onChange={(e) => handleLocationChange('address_line1', e.target.value)}
                  onBlur={() => {
                    validateField('address_line1', locationData.address_line1);
                  }}
                  disabled={isSubmitting}
                />
                </FormField>
              </div>

              <div className="grid grid-cols-3 gap-field">
                <div>
                  <FormField label={t('quickAddClient.city', { defaultValue: 'City' })} error={fieldErrors.city}>
                    <Input
                    id="city"
                    data-automation-id="city"
                    value={locationData.city}
                    onChange={(e) => handleLocationChange('city', e.target.value)}
                    onBlur={() => {
                      validateField('city', locationData.city);
                    }}
                    disabled={isSubmitting}
                  />
                  </FormField>
                </div>

                <div>
                  <FormField label={t('quickAddClient.state', { defaultValue: 'State' })} error={fieldErrors.state_province}>
                    <Input
                    id="state-province"
                    data-automation-id="state-province"
                    value={locationData.state_province || ''}
                    onChange={(e) => handleLocationChange('state_province', e.target.value)}
                    onBlur={() => {
                      validateField('state_province', locationData.state_province || '');
                    }}
                    disabled={isSubmitting}
                  />
                  </FormField>
                </div>

                <div>
                  <FormField label={t('quickAddClient.zipCode', { defaultValue: 'Zip code' })} error={postalCodeError}>
                    <Input
                    id="client-postal-code"
                    data-automation-id="client-postal-code"
                    value={postalCode}
                    onChange={(e) => handleLocationChange('postal_code', e.target.value)}
                    disabled={isSubmitting}
                  />
                  </FormField>
                </div>

                <FormField label={t('quickAddClient.country', { defaultValue: 'Country' })}>
                  <CountryPicker
                    id="country-picker"
                    data-automation-id="country-picker"
                    value={locationData.country_code}
                    onValueChange={handleCountryChange}
                    countries={countries}
                    disabled={isLoadingCountries || isSubmitting}
                    placeholder={isLoadingCountries
                      ? t('quickAddClient.loadingCountries', { defaultValue: 'Loading countries...' })
                      : t('quickAddClient.selectCountry', { defaultValue: 'Select country' })}
                    buttonWidth="full"
                  />
                </FormField>

                <FormField label={t('quickAddClient.phone', { defaultValue: 'Phone' })} error={fieldErrors.location_phone} warnings={fieldWarnings.location_phone}>
                  <PhoneInput
                    id="client-location-phone"
                    value={locationData.phone || ''}
                    onChange={(value) => {
                      handleLocationChange('phone', value);
                      // Clear error when user starts typing, clears the field, or has only country code
                      const trimmedValue = value.trim();
                      const isCountryCodeOnly = /^\+\d{1,4}\s*$/.test(trimmedValue);

                      if (fieldErrors.location_phone && (trimmedValue === '' || isCountryCodeOnly)) {
                        setFieldErrors(prev => ({ ...prev, location_phone: '' }));
                      }
                    }}
                    onBlur={() => {
                      validateField('location_phone', locationData.phone || '');
                    }}
                    extension={locationData.phone_extension || ''}
                    onExtensionChange={(value) => handleLocationChange('phone_extension', value)}
                    extensionLabel={t('quickAddClient.extension', { defaultValue: 'Extension' })}
                    countryCode={locationData.country_code}
                    allowExtensions={true}
                    disabled={isSubmitting}
                    data-automation-id="client-location-phone"
                  />
                </FormField>

                <div>
                  <FormField label={t('quickAddClient.email', { defaultValue: 'Email' })} error={fieldErrors.location_email} warnings={fieldWarnings.location_email ?? []}>
                    <Input
                    id="client-location-email"
                    data-automation-id="client-location-email"
                    type="email"
                    value={locationData.email || ''}
                    onChange={(e) => {
                      handleLocationChange('email', e.target.value);
                      // Immediately validate if user enters only spaces
                      if (/^\s+$/.test(e.target.value)) {
                        setFieldErrors(prev => ({
                          ...prev,
                          location_email: t('quickAddClient.validation.onlySpaces', {
                            field: t('quickAddClient.emailPlaceholder', { defaultValue: 'Email address' }),
                            defaultValue: '{{field}} cannot contain only spaces',
                          }),
                        }));
                      }
                    }}
                    onBlur={() => {
                      validateField('location_email', locationData.email || '');
                    }}
                    disabled={isSubmitting}
                  />
                  </FormField>
                </div>
              </div>
          </FormSection>
          <FormSection title={t('quickAddClient.contactInformation')} description={t('common:form.sections.contactHelp')}>
              <div>
                <FormField label={t('quickAddClient.contactName', { defaultValue: 'Contact name' })} required={hasAnyContactData(contactData)} error={hasAnyContactData(contactData) && !contactData.full_name.trim()
                  ? t('quickAddClient.validation.contactNameRequired', { defaultValue: 'Full name is required when adding a contact' })
                  : contactData.full_name.trim() ? fieldErrors.contact_name : null} warnings={fieldWarnings.contact_name ?? []}>
                  <Input
                  id="contact-name"
                  data-automation-id="contact-name"
                  value={contactData.full_name}
                  onChange={(e) => handleContactChange('full_name', e.target.value)}
                  onBlur={() => {
                    validateField('contact_name', contactData.full_name);
                  }}
                  disabled={isSubmitting}
                />
                </FormField>
              </div>

              <div className="space-y-field">
                <ContactEmailAddressesEditor
                  id="client-contact-email"
                  primaryEmailRequired={hasAnyContactData(contactData)}
                  value={contactData}
                  onChange={(value) => {
                    setContactData(prev => ({ ...prev, ...value }));
                    // Keeps the warning slot below in step with the primary address.
                    setFieldWarnings(prev => ({
                      ...prev,
                      contact_email: value.email.trim()
                        ? translateFieldValidation(validateEmailAddressField(value.email), tValidation).warnings
                        : []
                    }));
                    if (fieldErrors.contact_email) {
                      setFieldErrors(prev => ({ ...prev, contact_email: '' }));
                    }
                  }}
                  customTypeSuggestions={[]}
                  disabled={isSubmitting}
                  errorMessages={hasAnyContactData(contactData)
                    ? contactEmailValidationErrors.length ? contactEmailValidationErrors : fieldErrors.contact_email ? [fieldErrors.contact_email] : []
                    : []}
                  onValidationChange={setContactEmailValidationErrors}
                />
                <FieldWarnings warnings={fieldWarnings.contact_email ?? []} />

                <ContactPhoneNumbersEditor
                  id="client-contact-phone"
                  value={contactData.phone_numbers}
                  onChange={(rows) => {
                    handleContactChange('phone_numbers', rows);
                    if (fieldErrors.contact_phone) {
                      setFieldErrors(prev => ({ ...prev, contact_phone: '' }));
                    }
                  }}
                  countries={countries}
                  customTypeSuggestions={customPhoneTypeSuggestions}
                  disabled={isSubmitting}
                  allowEmpty={false}
                  errorMessages={contactPhoneValidationErrors.length ? contactPhoneValidationErrors : fieldErrors.contact_phone ? [fieldErrors.contact_phone] : []}
                  onValidationChange={setContactPhoneValidationErrors}
                />
              </div>
          </FormSection>
          <FormSection title={t('quickAddClient.additionalDetails')} description={t('common:form.sections.additionalHelp')}>
              <div className="grid grid-cols-2 gap-field">
                <div>
                  <FormField label={t('quickAddClient.industry', { defaultValue: 'Industry' })} error={fieldErrors.industry}>
                    <Input
                    id="industry"
                    data-automation-id="industry"
                    value={formData.properties?.industry || ''}
                    onChange={(e) => handleClientChange('properties.industry', e.target.value)}
                    onBlur={() => {
                      validateField('industry', formData.properties?.industry || '');
                    }}
                    disabled={isSubmitting}
                  />
                  </FormField>
                </div>

                <div>
                  <FormField label={t('quickAddClient.websiteUrl', { defaultValue: 'Website URL' })} error={fieldErrors.url} warnings={fieldWarnings.url ?? []}>
                    <Input
                    id="url"
                    data-automation-id="url"
                    value={formData.url}
                    onChange={(e) => handleClientChange('url', e.target.value)}
                    onBlur={() => {
                      validateField('url', formData.url);
                    }}
                    placeholder="https://example.com"
                    disabled={isSubmitting}
                  />
                  </FormField>
                </div>
              </div>

              <div>
                <FormField label={t('quickAddClient.notes', { defaultValue: 'Notes' })} error={fieldErrors.notes}>
                  <TextArea
                  id="client-notes-input"
                  data-automation-id="client-notes-input"
                  value={formData.notes || ''}
                  onChange={(e) => handleClientChange('notes', e.target.value)}
                  onBlur={() => {
                    validateField('notes', formData.notes || '');
                  }}
                  placeholder={t('quickAddClient.notesPlaceholder', {
                    defaultValue: 'Add any initial notes (optional)',
                  })}
                  disabled={isSubmitting}
                  rows={3}
                />
                </FormField>
              </div>
          </FormSection>
        </Form>
      </DialogContent>
    </Dialog>
    </>
  );
};

export default QuickAddClient;
