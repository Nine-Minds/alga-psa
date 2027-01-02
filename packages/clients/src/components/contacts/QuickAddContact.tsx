'use client';

import React, { useState, useEffect, useRef } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { X } from 'lucide-react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { addContact, listContactPhoneTypeSuggestions } from '@alga-psa/clients/actions/contact-actions/contactActions';
import { ClientPicker, type PickerClientOption } from '@alga-psa/ui/components/ClientPicker';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { getContactFormContext, type ContactFormContext } from '@alga-psa/clients/actions/contactFormContextActions';
import { findContactByEmailAddress } from '@alga-psa/clients/actions/queryActions';
import type { ClientLocationView, ContactLocationInput, ContactPhoneNumberInput, ContactWorkArrangement, CreateContactInput, IClient } from '@alga-psa/types';
import QuickAddClient from '../clients/QuickAddClient';
import { IContact } from '@alga-psa/types';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useToast } from '@alga-psa/ui';
import { getAllCountries, getTenantDefaultCountry, ICountry } from '@alga-psa/clients/actions/countryActions';
import { getQuickAddContactBootstrap } from '../../actions/contactBootstrapActions';
import {
  validateContactNameField,
  validateEmailAddressField,
  validateNotesField,
  translateFieldValidation,
  type FieldValidation
} from '@alga-psa/validation';
import { FieldWarnings } from '@alga-psa/ui/components/FieldWarnings';
import { QuickAddTagPicker } from '@alga-psa/tags/components/QuickAddTagPicker';
import type { ITag, PendingTag } from '@alga-psa/types';
import ContactLocationsEditor from './ContactLocationsEditor';
import { CollapseToggleButton } from '@alga-psa/ui/components/CollapseToggleButton';
import { createTagsForEntity } from '@alga-psa/tags/actions/tagActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { CONTACT_EMAIL_IN_USE_MESSAGE_KEY, isContactActionPermissionDenied, parseContactActionError } from '../../lib/contactActionErrorCodes';
import ContactPhoneNumbersEditor, {
  compactContactPhoneNumbers,
  validateContactPhoneNumbers,
} from './ContactPhoneNumbersEditor';
import ContactEmailAddressesEditor, {
  compactContactEmailAddresses,
  validateContactEmailAddresses,
} from './ContactEmailAddressesEditor';

type QuickAddContactEmailState = {
  email: string;
  primary_email_canonical_type: CreateContactInput['primary_email_canonical_type'];
  primary_email_custom_type: CreateContactInput['primary_email_custom_type'];
  additional_email_addresses: NonNullable<CreateContactInput['additional_email_addresses']>;
};

interface QuickAddContactProps {
  isOpen: boolean;
  onClose: () => void;
  onContactAdded: (newContact: IContact) => void;
  /** @deprecated No longer used: the client picker searches on the server. Callers may drop this prop. */
  clients?: IClient[];
  selectedClientId?: string | null;
  loadClientLocations?: (clientId: string) => Promise<ClientLocationView[] | null>;
  /** Pre-resolved client rows (e.g. current client on detail page) so ClientPicker skips its `ids` lookup POST. */
  knownClients?: readonly PickerClientOption[];
  /** Seeds the first phone row (e.g. the caller ID of an unmatched incoming call). */
  initialPhoneNumber?: string | null;
}

function ErrorFallback({ error, resetErrorBoundary }: { error: Error; resetErrorBoundary: () => void }) {
  const { t } = useTranslation('msp/contacts');

  return (
    <Alert variant="destructive">
      <AlertDescription>
        <h2 className="text-lg font-semibold">
          {t('quickAddContact.errorFallback.title', {
            defaultValue: 'Something went wrong:'
          })}
        </h2>
        <p className="mt-head break-words text-sm">{error.message}</p>
        <Button
          id='try-again-button'
          onClick={resetErrorBoundary}
          className="mt-block"
          variant="secondary"
        >
          {t('quickAddContact.errorFallback.tryAgain', {
            defaultValue: 'Try again'
          })}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

const QuickAddContactContent: React.FC<QuickAddContactProps> = ({
  isOpen,
  onClose,
  onContactAdded,
  selectedClientId = null,
  loadClientLocations,
  knownClients,
  initialPhoneNumber = null,
}) => {
  const { toast } = useToast();
  const { t } = useTranslation('msp/contacts');
  // Field messages live under common:clients.validation.*, not this page's namespace.
  const { t: tValidation } = useTranslation('common');
  const [fullName, setFullName] = useState('');
  const [emailState, setEmailState] = useState<QuickAddContactEmailState>({
    email: '',
    primary_email_canonical_type: 'work',
    primary_email_custom_type: null,
    additional_email_addresses: [],
  });
  const [phoneNumbers, setPhoneNumbers] = useState<ContactPhoneNumberInput[]>([]);
  const [phoneValidationErrors, setPhoneValidationErrors] = useState<string[]>([]);
  const [emailValidationErrors, setEmailValidationErrors] = useState<string[]>([]);
  const [customPhoneTypeSuggestions, setCustomPhoneTypeSuggestions] = useState<string[]>([]);
  const [clientId, setClientId] = useState<string | null>(null);
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('all');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [isInactive, setIsInactive] = useState(false);
  const [role, setRole] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // Plausibility warnings. Rendered beneath the field; never gate the save.
  const [fieldWarnings, setFieldWarnings] = useState<Record<string, string[]>>({});
  const [countries, setCountries] = useState<ICountry[]>([]);
  const [tenantDefaultCountry, setTenantDefaultCountry] = useState<ICountry | null>(null);
  const [pendingTags, setPendingTags] = useState<PendingTag[]>([]);
  const [isQuickAddClientOpen, setIsQuickAddClientOpen] = useState(false);
  const [workArrangement, setWorkArrangement] = useState<ContactWorkArrangement | null>(null);
  const [locationLinks, setLocationLinks] = useState<ContactLocationInput[]>([]);
  const [isLocationsOpen, setIsLocationsOpen] = useState(false);
  // Null until the context loads. A failed load leaves the safe defaults: no fixed client, no add-client button.
  const [formContext, setFormContext] = useState<ContactFormContext | null>(null);
  const [bootstrapTags, setBootstrapTags] = useState<ITag[] | undefined>(undefined);
  const [isBootstrapLoading, setIsBootstrapLoading] = useState(isOpen);
  // An in-scope contact that already holds the email, offered in place of creating a duplicate.
  const [existingContact, setExistingContact] = useState<IContact | null>(null);
  // The save's own sentence about who holds the email (it names the client, and says inactive or additional
  // address, when the server decided this user may read the holder); shown with the offer instead of a generic line.
  const [existingContactConflict, setExistingContactConflict] = useState<string | null>(null);
  const fixedClient = formContext?.fixedClient ?? null;
  const canCreateClient = formContext?.canCreateClient === true;

  useEffect(() => {
    if (selectedClientId) {
      setClientId(selectedClientId);
    }
  }, [selectedClientId]);

  // Keep the loaded list in a ref so the effect fetches once per open and does not
  // re-run when the countries state is populated.
  const countriesRef = useRef<ICountry[]>([]);
  countriesRef.current = countries;

  // A client the user's scope resolves to wins over any caller-supplied one.
  useEffect(() => {
    if (isOpen && fixedClient) {
      setClientId(fixedClient.client_id);
    }
  }, [isOpen, fixedClient?.client_id]);

  useEffect(() => {
    if (!isOpen) {
      setIsBootstrapLoading(false);
      setBootstrapTags(undefined);
      return;
    }
    let cancelled = false;
    setIsBootstrapLoading(true);
    const fetchFormMetadata = async () => {
      // One round trip for the form's reference data (countries, phone types, default country,
      // tags, and client-scope formContext); any part it could not load falls back individually.
      let bootstrap: Awaited<ReturnType<typeof getQuickAddContactBootstrap>> | null = null;
      try {
        bootstrap = await getQuickAddContactBootstrap();
      } catch (bootstrapError) {
        console.error('Error fetching contact form bootstrap:', bootstrapError);
      }
      if (cancelled) return;
      // A permission-error shape or malformed payload counts as a full miss.
      const valid = !!bootstrap && Array.isArray(bootstrap.failed) && Array.isArray(bootstrap.countries);
      const failed = new Set<string>(
        valid ? bootstrap!.failed : ['countries', 'phoneTypeSuggestions', 'tenantDefaultCountry', 'tags', 'formContext'],
      );
      const hasBootstrapTags = valid && !failed.has('tags') && Array.isArray(bootstrap!.tags);
      const hasBootstrapFormContext = valid && !failed.has('formContext') && bootstrap!.formContext !== undefined && bootstrap!.formContext !== null;
      setBootstrapTags(hasBootstrapTags ? bootstrap!.tags : undefined);
      setIsBootstrapLoading(false);

      try {
        // The preselected dial country is a nicety; it must not take the country
        // list and the phone types down with it.
        const [countriesData, suggestionLabels, tenantCountry, resolvedFormContext] = await Promise.all([
          countriesRef.current.length > 0
            ? Promise.resolve(countriesRef.current)
            : failed.has('countries') ? getAllCountries() : Promise.resolve(bootstrap!.countries),
          failed.has('phoneTypeSuggestions') ? listContactPhoneTypeSuggestions() : Promise.resolve(bootstrap!.phoneTypeSuggestions),
          failed.has('tenantDefaultCountry') ? getTenantDefaultCountry().catch(() => null) : Promise.resolve(bootstrap!.tenantDefaultCountry),
          hasBootstrapFormContext
            ? Promise.resolve(bootstrap!.formContext!)
            : getContactFormContext().catch((contextError) => {
                console.error('Error loading contact form context:', contextError);
                return { canCreateClient: false, fixedClient: null } as ContactFormContext;
              }),
        ]);
        if (cancelled) return;
        setCountries(countriesData);
        setCustomPhoneTypeSuggestions(suggestionLabels);
        setTenantDefaultCountry(tenantCountry);
        setFormContext(resolvedFormContext);
      } catch (fetchError: any) {
        console.error('Error fetching contact form metadata:', fetchError);
      }
    };
    void fetchFormMetadata();
    return () => { cancelled = true; };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      if (selectedClientId) {
        setClientId(selectedClientId);
      }
      if (initialPhoneNumber) {
        setPhoneNumbers([{ phone_number: initialPhoneNumber, canonical_type: 'work', is_default: true }]);
      }
      setError(null);
      setExistingContact(null);
      setExistingContactConflict(null);
    } else {
      setFullName('');
      setEmailState({
        email: '',
        primary_email_canonical_type: 'work',
        primary_email_custom_type: null,
        additional_email_addresses: [],
      });
      setPhoneNumbers([]);
      setPhoneValidationErrors([]);
      setEmailValidationErrors([]);
      if (!selectedClientId) {
        setClientId(null);
      }
      setExistingContact(null);
      setExistingContactConflict(null);
      setIsInactive(false);
      setRole('');
      setNotes('');
      setHasAttemptedSubmit(false);
      setIsSubmitting(false);
      setValidationErrors([]);
      setFieldErrors({});
      setPendingTags([]);
      setWorkArrangement(null);
      setLocationLinks([]);
      setIsLocationsOpen(false);
    }
  }, [isOpen, selectedClientId, initialPhoneNumber]);

  const handleClientSelect = (nextClientId: string | null) => {
    if (fixedClient) return;
    if (typeof nextClientId === 'string' || nextClientId === null) {
      // Links belong to the client that owns them; carrying them across would either invent a link
      // the operator never chose or leave a cross-client one stranded off-screen (the editor only
      // lists the new client's sites), which the save can only refuse.
      if (nextClientId !== clientId) {
        setLocationLinks([]);
      }
      setClientId(nextClientId);
    }
  };

  const validateField = (fieldName: string, value: string, isSubmitting: boolean = false) => {
    let nextError: string | null = null;
    const trimmedValue = value.trim();

    const applyField = (raw: FieldValidation) => {
      const result = translateFieldValidation(raw, tValidation);
      setFieldWarnings(prev => ({ ...prev, [fieldName]: result.warnings }));
      return result.error;
    };

    // An opinion about a value the field no longer holds is just noise.
    const clearWarnings = () => setFieldWarnings(prev => ({ ...prev, [fieldName]: [] }));

    if (!trimmedValue) {
      clearWarnings();
    }

    switch (fieldName) {
      case 'contact_name':
        if (!trimmedValue) {
          if (isSubmitting) {
            nextError = t('quickAddContact.validation.fullNameRequired', { defaultValue: 'Full name is required' });
          }
        } else if (trimmedValue.length < 1) {
          nextError = t('quickAddContact.validation.fullNameEmpty', { defaultValue: 'Full name cannot be empty' });
        } else if (/^\s+$/.test(value)) {
          nextError = t('quickAddContact.validation.fullNameSpaces', { defaultValue: 'Full name cannot contain only spaces' });
        } else {
          nextError = applyField(validateContactNameField(trimmedValue));
        }
        break;
      case 'contact_email':
        if (!trimmedValue) {
          if (isSubmitting) {
            nextError = t('quickAddContact.validation.emailRequired', { defaultValue: 'Email address is required' });
          }
        } else if (/^\s+$/.test(value)) {
          nextError = t('quickAddContact.validation.emailSpaces', { defaultValue: 'Email address cannot contain only spaces' });
        } else {
          nextError = applyField(validateEmailAddressField(trimmedValue));
        }
        break;
      case 'role':
        if (trimmedValue) {
          if (/^\s+$/.test(value)) {
            nextError = t('quickAddContact.validation.roleSpaces', { defaultValue: 'Role cannot contain only spaces' });
          } else if (trimmedValue.length > 100) {
            nextError = t('quickAddContact.validation.roleLength', { defaultValue: 'Role must be 100 characters or less' });
          } else if (!/[\p{L}\p{N}]/u.test(trimmedValue)) {
            nextError = t('quickAddContact.validation.roleCharacters', { defaultValue: 'Role must contain letters or numbers' });
          }
        }
        break;
      case 'notes':
        if (trimmedValue) {
          if (/^\s+$/.test(value)) {
            nextError = t('quickAddContact.validation.notesSpaces', { defaultValue: 'Notes cannot contain only spaces' });
          } else {
            nextError = applyField(validateNotesField(trimmedValue));
          }
        }
        break;
    }

    setFieldErrors(prev => ({
      ...prev,
      [fieldName]: nextError || ''
    }));

    return nextError;
  };

  const handleSubmit = async (e: React.FormEvent | React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setHasAttemptedSubmit(true);

    const target = e.target as HTMLElement;
    if (target.closest('#quick-add-contact-client')) {
      return;
    }

    setIsSubmitting(true);

    const fieldValidationErrors: Record<string, string> = {};
    const validationMessages: string[] = [];

    const nameError = validateField('contact_name', fullName, true);
    if (nameError) {
      fieldValidationErrors.contact_name = nameError;
      validationMessages.push(nameError);
    }

    const currentEmailErrors = validateContactEmailAddresses(emailState, t);
    setEmailValidationErrors(currentEmailErrors);
    if (currentEmailErrors.length > 0) {
      fieldValidationErrors.contact_email = currentEmailErrors[0]!;
      validationMessages.push(...currentEmailErrors);
    }

    const currentPhoneErrors = validateContactPhoneNumbers(phoneNumbers, { t });
    setPhoneValidationErrors(currentPhoneErrors);
    if (currentPhoneErrors.length > 0) {
      fieldValidationErrors.contact_phone = currentPhoneErrors[0];
      validationMessages.push(...currentPhoneErrors);
    }

    const roleError = validateField('role', role, true);
    if (roleError) {
      fieldValidationErrors.role = roleError;
      validationMessages.push(roleError);
    }

    const notesError = validateField('notes', notes, true);
    if (notesError) {
      fieldValidationErrors.notes = notesError;
      validationMessages.push(notesError);
    }

    if (fixedClient && !clientId) {
      const clientError = t('quickAddContact.errors.clientRequired', { defaultValue: 'Client is required' });
      fieldValidationErrors.client = clientError;
      validationMessages.push(clientError);
    }

    if (validationMessages.length > 0) {
      setFieldErrors(fieldValidationErrors);
      setValidationErrors(validationMessages);
      setIsSubmitting(false);
      return;
    }

    setValidationErrors([]);
    setFieldErrors({});

    try {
      setError(null);
      setExistingContact(null);
      setExistingContactConflict(null);
      const sanitizedEmails = compactContactEmailAddresses(emailState);
      const sanitizedPhoneNumbers = compactContactPhoneNumbers(phoneNumbers);
      const contactData = {
        full_name: fullName.trim(),
        ...sanitizedEmails,
        phone_numbers: sanitizedPhoneNumbers,
        client_id: clientId || undefined,
        is_inactive: isInactive,
        role: role.trim(),
        notes: notes.trim(),
        work_arrangement: workArrangement,
        locations: locationLinks,
      };

      const addContactResult = await addContact(contactData);
      if (addContactResult.success === false) {
        const submitError = new Error(addContactResult.error);
        console.error('Error adding contact:', submitError);

        let errorTitle = t('quickAddContact.errors.createContactTitle', { defaultValue: 'Error creating contact' });
        let errorDescription = t('quickAddContact.errors.unexpected', {
          defaultValue: 'An unexpected error occurred. Please try again.'
        });
        const genericEmailInUse = t('errors.contact.emailInUse', {
          defaultValue: 'This email address is already in use.'
        });

        const { code, detail } = parseContactActionError(submitError.message);
        // The key marks the generic result (a holder outside the user's scope); the prefix alone marks an
        // in-scope collision, where the existing contact may be offered.
        const isGenericInUse = addContactResult.errorKey === CONTACT_EMAIL_IN_USE_MESSAGE_KEY;
        let inScopeDuplicateWithoutContact = false;
        if (!isGenericInUse && code === 'EMAIL_EXISTS') {
          let found: IContact | null = null;
          try {
            found = await findContactByEmailAddress(emailState.email.trim());
          } catch (lookupError) {
            console.error('Error looking up the existing contact:', lookupError);
          }
          if (found) {
            setExistingContact(found);
            setExistingContactConflict(detail || null);
            setIsSubmitting(false);
            return;
          }
          inScopeDuplicateWithoutContact = true;
        }

        if (isGenericInUse || inScopeDuplicateWithoutContact) {
          errorTitle = t('quickAddContact.errors.emailExistsTitle', { defaultValue: 'Email already exists' });
          errorDescription = genericEmailInUse;
          toast({ title: errorTitle, description: errorDescription, variant: 'destructive' });
          setError(errorDescription);
          setIsSubmitting(false);
          return;
        }

        switch (code) {
          case 'VALIDATION_ERROR':
            errorTitle = t('quickAddContact.errors.validationTitle', { defaultValue: 'Validation error' });
            errorDescription = detail;
            break;
          case 'EMAIL_EXISTS':
            errorTitle = t('quickAddContact.errors.emailExistsTitle', { defaultValue: 'Email already exists' });
            errorDescription = detail;
            break;
          case 'FOREIGN_KEY_ERROR':
            errorTitle = t('quickAddContact.errors.invalidReferenceTitle', { defaultValue: 'Invalid reference' });
            errorDescription = detail;
            break;
          case 'SYSTEM_ERROR':
            errorTitle = t('quickAddContact.errors.systemTitle', { defaultValue: 'System error' });
            break;
          default:
            // An authorization refusal says why; the generic "unexpected error, try again" would invite a retry.
            if (isContactActionPermissionDenied(submitError.message)) {
              errorTitle = t('contactPortalTab.toast.permissionDeniedTitle', { defaultValue: 'Permission denied' });
              errorDescription = submitError.message.trim();
            }
            break;
        }

        toast({
          title: errorTitle,
          description: errorDescription,
          variant: 'destructive'
        });

        setError(errorDescription);
        setIsSubmitting(false);
        return;
      }

      const newContact = addContactResult.contact;

      let createdTags: typeof newContact.tags = [];
      if (pendingTags.length > 0) {
        try {
          createdTags = await createTagsForEntity(newContact.contact_name_id, 'contact', pendingTags);
          if (createdTags.length < pendingTags.length) {
            toast({
              title: t('quickAddContact.toasts.warningTitle', { defaultValue: 'Warning' }),
              description: t('quickAddContact.toasts.tagsFailed', {
                defaultValue: '{{count}} tag(s) could not be created',
                count: pendingTags.length - createdTags.length
              }),
              variant: 'destructive'
            });
          }
        } catch (tagError) {
          console.error('Error creating contact tags:', tagError);
        }
      }

      toast({
        title: t('quickAddContact.toasts.contactCreated', { defaultValue: 'Contact created' }),
        description: t('quickAddContact.toasts.contactAdded', {
          defaultValue: '{{name}} has been added successfully.',
          name: fullName.trim()
        }),
        variant: 'default'
      });

      onContactAdded({ ...newContact, tags: createdTags });
      setIsSubmitting(false);
      onClose();
    } catch (submitError) {
      setIsSubmitting(false);
      console.error('Error adding contact:', submitError);
      if (submitError instanceof Error) {
        let errorTitle = t('quickAddContact.errors.createContactTitle', { defaultValue: 'Error creating contact' });
        let errorDescription = t('quickAddContact.errors.unexpected', {
          defaultValue: 'An unexpected error occurred. Please try again.'
        });

        const { code, detail } = parseContactActionError(submitError.message);
        switch (code) {
          case 'VALIDATION_ERROR':
            errorTitle = t('quickAddContact.errors.validationTitle', { defaultValue: 'Validation error' });
            errorDescription = detail;
            break;
          case 'EMAIL_EXISTS':
            errorTitle = t('quickAddContact.errors.emailExistsTitle', { defaultValue: 'Email already exists' });
            errorDescription = detail;
            break;
          case 'FOREIGN_KEY_ERROR':
            errorTitle = t('quickAddContact.errors.invalidReferenceTitle', { defaultValue: 'Invalid reference' });
            errorDescription = detail;
            break;
          case 'SYSTEM_ERROR':
            errorTitle = t('quickAddContact.errors.systemTitle', { defaultValue: 'System error' });
            break;
          default:
            // An authorization refusal says why; the generic "unexpected error, try again" would invite a retry.
            if (isContactActionPermissionDenied(submitError.message)) {
              errorTitle = t('contactPortalTab.toast.permissionDeniedTitle', { defaultValue: 'Permission denied' });
              errorDescription = submitError.message.trim();
            }
            break;
        }

        toast({
          title: errorTitle,
          description: errorDescription,
          variant: 'destructive'
        });

        setError(errorDescription);
      } else {
        const fallbackError = t('quickAddContact.errors.unexpected', {
          defaultValue: 'An unexpected error occurred. Please try again.'
        });
        toast({
          title: t('quickAddContact.errors.genericTitle', { defaultValue: 'Error' }),
          description: fallbackError,
          variant: 'destructive'
        });
        setError(fallbackError);
      }
    }
  };

  const footer = (
    <div className="flex justify-end space-x-toolbar">
      <Button
        id="quick-add-contact-cancel"
        type="button"
        variant="outline"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setHasAttemptedSubmit(false);
          setValidationErrors([]);
          setFieldErrors({});
          onClose();
        }}
      >
        {t('common.actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button
        id="quick-add-contact-submit"
        type="button"
        onClick={handleSubmit}
        disabled={false}
        className={!fullName.trim() || !emailState.email.trim() || Object.values(fieldErrors).some(error => error) ? 'opacity-50' : ''}
      >
        {t('quickAddContact.actions.submit', { defaultValue: 'Add contact' })}
      </Button>
    </div>
  );

  return (
    <>
    <Dialog
      id="quick-add-contact-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('quickAddContact.dialog.title', { defaultValue: 'Add new contact' })}
      footer={footer}
    >
      <DialogContent>
        {hasAttemptedSubmit && validationErrors.length > 0 && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription>
              {t('quickAddContact.validation.alertIntro', { defaultValue: 'Please fix the following errors:' })}
              <ul className="list-disc pl-indent mt-fact text-sm">
                {validationErrors.map((err, index) => (
                  <li key={index}>{err}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        {existingContact && (
          <Alert id="quick-add-contact-existing-offer" className="mb-block">
            <AlertDescription>
              <p className="text-sm" id="quick-add-contact-existing-conflict">
                {existingContactConflict
                  || t('quickAddContact.duplicate.message', { defaultValue: 'A contact with this email address already exists.' })}
              </p>
              <p className="text-sm font-medium mt-fact">
                {t('quickAddContact.duplicate.existing', {
                  defaultValue: 'Existing contact: {{name}}',
                  name: existingContact.full_name,
                })}
              </p>
              <Button
                id="quick-add-contact-use-existing"
                type="button"
                variant="outline"
                size="sm"
                className="mt-head"
                onClick={() => {
                  onContactAdded(existingContact);
                  onClose();
                }}
              >
                {t('quickAddContact.duplicate.useExisting', { defaultValue: 'Use existing contact' })}
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive" className="mb-block relative" role="alert">
            <Button
              id="quick-add-contact-dismiss-error"
              onClick={() => setError(null)}
              variant="ghost"
              size="icon-xs"
              className="absolute top-2 right-2"
              aria-label={t('quickAddContact.errors.closeMessage', { defaultValue: 'Close error message' })}
            >
              <X className="h-5 w-5" />
            </Button>
            <AlertDescription>
              <h4 className="font-semibold mb-head">
                {t('quickAddContact.errors.createContactHeading', { defaultValue: 'Error creating contact:' })}
              </h4>
              <div className="text-sm">
                {error.split('\n').map((line, index) => {
                  const { code, detail } = parseContactActionError(line);
                  const prefix = code === 'VALIDATION_ERROR'
                    ? t('quickAddContact.errors.validationPrefix', { defaultValue: 'Please fix the following:' })
                    : code === 'EMAIL_EXISTS'
                      ? t('quickAddContact.errors.emailExistsPrefix', { defaultValue: 'Email already exists:' })
                      : code === 'FOREIGN_KEY_ERROR'
                        ? t('quickAddContact.errors.invalidReferencePrefix', { defaultValue: 'Invalid reference:' })
                        : code === 'SYSTEM_ERROR'
                          ? t('quickAddContact.errors.systemPrefix', { defaultValue: 'System error:' })
                          : null;
                  return <p key={index} className="mb-fact">{prefix ? `${prefix} ${detail}` : detail}</p>;
                })}
              </div>
            </AlertDescription>
          </Alert>
        )}
        <form onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}>
          <div className="space-y-field">
            <div>
              <Label htmlFor="fullName">
                {t('quickAddContact.fields.fullName', { defaultValue: 'Full name *' })}
              </Label>
              <Input
                id="quick-add-contact-name"
                value={fullName}
                onChange={(e) => {
                  setFullName(e.target.value);
                  if (fieldErrors.contact_name) {
                    setFieldErrors(prev => ({ ...prev, contact_name: '' }));
                  }
                }}
                onBlur={() => {
                  validateField('contact_name', fullName, false);
                }}
                required
                className={fieldErrors.contact_name ? 'border-red-500' : ''}
              />
              {fieldErrors.contact_name && (
                <p className="text-sm text-red-600 mt-help">{fieldErrors.contact_name}</p>
              )}
              <FieldWarnings warnings={fieldWarnings.contact_name ?? []} />
            </div>
            <div>
              <ContactEmailAddressesEditor
                id="quick-add-contact-email"
                value={emailState}
                onChange={(value) => {
                  setEmailState(value);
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
                errorMessages={hasAttemptedSubmit ? emailValidationErrors : undefined}
                onValidationChange={setEmailValidationErrors}
              />
              <FieldWarnings warnings={fieldWarnings.contact_email ?? []} />
            </div>
            <div>
              <ContactPhoneNumbersEditor
                id="quick-add-contact-phone"
                value={phoneNumbers}
                onChange={(rows) => {
                  setPhoneNumbers(rows);
                  if (fieldErrors.contact_phone) {
                    setFieldErrors(prev => ({ ...prev, contact_phone: '' }));
                  }
                }}
                countries={countries}
                defaultCountryCode={tenantDefaultCountry?.code}
                customTypeSuggestions={customPhoneTypeSuggestions}
                allowEmpty={false}
                errorMessages={hasAttemptedSubmit ? phoneValidationErrors : undefined}
                onValidationChange={setPhoneValidationErrors}
              />
            </div>
            <div>
              {fixedClient ? (
                <>
                  <Label htmlFor="quick-add-contact-client-fixed">
                    {t('quickAddContact.fields.client', { defaultValue: 'Client *' })}
                  </Label>
                  <Input
                    id="quick-add-contact-client-fixed"
                    value={fixedClient.client_name}
                    readOnly
                    required
                  />
                  {fieldErrors.client && (
                    <p className="text-sm text-destructive mt-help">{fieldErrors.client}</p>
                  )}
                </>
              ) : (
                <>
                  <Label>
                    {t('quickAddContact.fields.clientOptional', { defaultValue: 'Client (optional)' })}
                  </Label>
                  <ClientPicker
                    id="quick-add-contact-client"
                    searchClients={searchClientsForPicker}
                    onSelect={handleClientSelect}
                    selectedClientId={clientId}
                    knownClients={knownClients}
                    filterState={filterState}
                    onFilterStateChange={setFilterState}
                    clientTypeFilter={clientTypeFilter}
                    onClientTypeFilterChange={setClientTypeFilter}
                    onAddNew={canCreateClient ? () => setIsQuickAddClientOpen(true) : undefined}
                  />
                </>
              )}
            </div>
            <div>
              <Label htmlFor="role">
                {t('quickAddContact.fields.role', { defaultValue: 'Role' })}
              </Label>
              <Input
                id="quick-add-contact-role"
                value={role}
                onChange={(e) => {
                  setRole(e.target.value);
                  if (fieldErrors.role) {
                    setFieldErrors(prev => ({ ...prev, role: '' }));
                  }
                }}
                onBlur={() => {
                  validateField('role', role, false);
                }}
                placeholder={t('quickAddContact.fields.rolePlaceholder', {
                  defaultValue: 'e.g., Manager, Developer, etc.'
                })}
                className={fieldErrors.role ? 'border-red-500' : ''}
              />
              {fieldErrors.role && (
                <p className="text-sm text-red-600 mt-help">{fieldErrors.role}</p>
              )}
            </div>
            <div>
              <Label htmlFor="notes">
                {t('quickAddContact.fields.notes', { defaultValue: 'Notes' })}
              </Label>
              <TextArea
                id="quick-add-contact-notes"
                value={notes}
                onChange={(e) => {
                  setNotes(e.target.value);
                  if (fieldErrors.notes) {
                    setFieldErrors(prev => ({ ...prev, notes: '' }));
                  }
                }}
                onBlur={() => {
                  validateField('notes', notes, false);
                }}
                placeholder={t('quickAddContact.fields.notesPlaceholder', {
                  defaultValue: 'Add any additional notes about the contact...'
                })}
                className={fieldErrors.notes ? 'border-red-500' : ''}
              />
              {fieldErrors.notes && (
                <p className="text-sm text-red-600 mt-help">{fieldErrors.notes}</p>
              )}
            </div>
            {/* Collapsed by default: most quick adds are a name and an email, and the editor needs
                a client before it can offer anything. The count rides on the toggle so a filled
                set is visible without opening it. */}
            <div>
              <CollapseToggleButton
                id="quick-add-contact-locations-toggle"
                isCollapsed={!isLocationsOpen}
                collapsedLabel={t('contactLocations.locations', { defaultValue: 'Locations' })}
                expandedLabel={t('contactLocations.locations', { defaultValue: 'Locations' })}
                tone="ghost"
                onClick={() => setIsLocationsOpen((open) => !open)}
              >
                {t('contactLocations.locations', { defaultValue: 'Locations' })}
                {locationLinks.length > 0 ? ` (${locationLinks.length})` : ''}
              </CollapseToggleButton>
              {isLocationsOpen && (
                <ContactLocationsEditor
                  id="quick-add-contact-locations-editor"
                  clientId={clientId}
                  workArrangement={workArrangement}
                  onWorkArrangementChange={setWorkArrangement}
                  value={locationLinks}
                  onChange={setLocationLinks}
                  loadLocations={loadClientLocations}
                  disabled={isSubmitting}
                />
              )}
            </div>
            <QuickAddTagPicker
              id="quick-add-contact-tags"
              entityType="contact"
              pendingTags={pendingTags}
              onPendingTagsChange={setPendingTags}
              initialTags={bootstrapTags}
              skipAutoLoad={isBootstrapLoading}
              disabled={isSubmitting}
            />
            <div className="flex items-center py-list-row">
              <Label htmlFor="quick-add-contact-status" className="mr-toolbar">
                {t('quickAddContact.status.label', { defaultValue: 'Status' })}
              </Label>
              <span className="text-sm text-gray-500 mr-toolbar">
                {isInactive
                  ? t('quickAddContact.status.inactive', { defaultValue: 'Inactive' })
                  : t('quickAddContact.status.active', { defaultValue: 'Active' })}
              </span>
              <Switch
                id="quick-add-contact-status"
                checked={!isInactive}
                onCheckedChange={(checked) => setIsInactive(!checked)}
                className="data-[state=checked]:bg-primary-500"
              />
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>

      <QuickAddClient
        open={isQuickAddClientOpen}
        onOpenChange={setIsQuickAddClientOpen}
        onClientAdded={(newClient) => {
          handleClientSelect(newClient.client_id);
        }}
        skipSuccessDialog
      />
    </>
  );
};

const QuickAddContact: React.FC<QuickAddContactProps> = (props) => {
  return (
    <ErrorBoundary
      FallbackComponent={ErrorFallback}
      onReset={() => {
        window.location.reload();
      }}
    >
      <QuickAddContactContent {...props} />
    </ErrorBoundary>
  );
};

export default QuickAddContact;
