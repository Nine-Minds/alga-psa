'use client'

import React, { useState, useEffect, useRef, useCallback } from 'react';
import type { ContactEmailAddressInput, ContactLocationInput, ContactPhoneNumberInput, ContactWorkArrangement, CreateContactInput, IClient, IContact, ITag } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { updateContact, getContactsByClient, getContactClientChangeImpact, listInboundTicketDestinationOptions, getAllCountries, getTenantDefaultCountry, type ICountry, listContactPhoneTypeSuggestions, getCustomPhoneTypeUsageCount, deleteOrphanedPhoneTypes } from '@alga-psa/clients/actions';
import { findTagsByEntityIds, isTagActionError } from '@alga-psa/tags/actions';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { TagManager } from '@alga-psa/tags/components';
import { useTags } from '@alga-psa/tags/context';
import { ArrowLeft } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Switch } from '@alga-psa/ui/components/Switch';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { usePageSaveShortcut, usePanelSubmitShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import { useInsideDrawer } from '@alga-psa/ui/components/ModalityContext';
import { DrawerFooter } from '@alga-psa/ui/components/Drawer';
import { useAutomationIdAndRegister } from '@alga-psa/ui/ui-reflection/useAutomationIdAndRegister';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { ButtonComponent, FormFieldComponent } from '@alga-psa/ui/ui-reflection/types';
import ContactAvatarUpload from './ContactAvatarUpload';
import { getContactAvatarUrlActionAsync } from '../../lib/usersHelpers';
import ContactPhoneNumbersEditor, {
  compactContactPhoneNumbers,
  validateContactPhoneNumbers,
} from './ContactPhoneNumbersEditor';
import ContactEmailAddressesEditor, {
  compactContactEmailAddresses,
  validateContactEmailAddresses,
} from './ContactEmailAddressesEditor';
import ContactLocationsEditor from './ContactLocationsEditor';
import { ClientChangeImpactMessage } from './ClientChangeImpactMessage';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { collectReportContactIds } from '../../lib/managerSubtree';
import { parseContactActionError } from '../../lib/contactActionErrorCodes';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

type EditableContact = Omit<IContact, 'phone_numbers' | 'additional_email_addresses'> & {
  phone_numbers: ContactPhoneNumberInput[];
  primary_email_custom_type?: string | null;
  additional_email_addresses: ContactEmailAddressInput[];
};
const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ContactDetailsEditProps {
  id?: string; // Made optional to maintain backward compatibility
  initialContact: IContact;
  /** @deprecated Ignored. The client picker searches the whole tenant on the server. */
  clients?: IClient[];
  onSave: (contact: IContact) => void;
  onCancel: () => void;
  isInDrawer?: boolean;
}

const ContactDetailsEdit: React.FC<ContactDetailsEditProps> = ({
  id = 'contact-edit',
  initialContact,
  onSave,
  onCancel,
  isInDrawer = false
}) => {
  const { t } = useTranslation('msp/contacts');
  const [contact, setContact] = useState<EditableContact>({
    ...initialContact,
    additional_email_addresses: initialContact.additional_email_addresses ?? [],
  });
  const [tags, setTags] = useState<ITag[]>([]);
  const { tags: allTags } = useTags();
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('all');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [error, setError] = useState<string | null>(null);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [inboundDestinationOptions, setInboundDestinationOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [isInboundDestinationOptionsLoading, setIsInboundDestinationOptionsLoading] = useState(false);
  const [countries, setCountries] = useState<ICountry[]>([]);
  const [tenantDefaultCountry, setTenantDefaultCountry] = useState<ICountry | null>(null);
  const [customPhoneTypeSuggestions, setCustomPhoneTypeSuggestions] = useState<string[]>([]);
  const [phoneValidationErrors, setPhoneValidationErrors] = useState<string[]>([]);
  const [emailValidationErrors, setEmailValidationErrors] = useState<string[]>([]);
  // Reports-to candidates: same-client contacts (all statuses), excluding this contact and anyone who reports up to it.
  const [clientContacts, setClientContacts] = useState<IContact[]>([]);
  const [locationLinks, setLocationLinks] = useState<ContactLocationInput[]>(
    (initialContact.locations ?? []).map((location) => ({
      location_id: location.location_id,
      is_primary: location.is_primary,
    })),
  );
  // A contact handed to the form without its links loaded has nothing to send: `locations` omitted
  // means "unchanged", so only a loaded set, an edit or a client change may speak for them.
  const [locationsKnown, setLocationsKnown] = useState(initialContact.locations !== undefined);
  // A location link only ever points at the contact's own client's locations, so moving the contact
  // removes them all. The count is stated before the save, never discovered after it.
  const [pendingClientChange, setPendingClientChange] = useState<string | null>(null);
  const [pendingLinkCount, setPendingLinkCount] = useState(0);
  const [pendingGroupName, setPendingGroupName] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!contact.client_id) {
      setClientContacts([]);
      return;
    }
    (async () => {
      try {
        const rows = await getContactsByClient(contact.client_id as string, 'all');
        if (!cancelled && Array.isArray(rows)) setClientContacts(rows);
      } catch (err) {
        if (!cancelled) {
          console.error('Error loading reports-to candidates:', err);
          setClientContacts([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [contact.client_id]);

  const managerCandidates = React.useMemo(() => {
    const excluded = new Set<string>([
      contact.contact_name_id,
      ...collectReportContactIds(clientContacts, contact.contact_name_id),
    ]);
    return clientContacts.filter((c) => !excluded.has(c.contact_name_id) && c.contact_kind !== 'shared_mailbox');
  }, [clientContacts, contact.contact_name_id]);

  useEffect(() => {
    const fetchData = async () => {
      try {
        const fetchedTags = await findTagsByEntityIds([contact.contact_name_id], 'contact');
        if (isTagActionError(fetchedTags)) {
          console.error('Error fetching contact tags:', fetchedTags);
          setTags([]);
          return;
        }
        setTags(fetchedTags);
        
        if (contact.tenant) {
          const contactAvatarUrl = await getContactAvatarUrlActionAsync(contact.contact_name_id, contact.tenant);
          setAvatarUrl(contactAvatarUrl);
        }
      } catch (err) {
        console.error('Error fetching data:', err);
      }
    };
    fetchData();
  }, [contact.contact_name_id, contact.tenant]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setIsInboundDestinationOptionsLoading(true);
      try {
        const rows = await listInboundTicketDestinationOptions();
        if (cancelled) return;
        if (isReturnedActionError(rows)) {
          console.error('Error loading inbound ticket destination options:', getErrorMessage(rows));
          setInboundDestinationOptions([]);
          return;
        }
        setInboundDestinationOptions(
          (rows ?? []).map((row: any) => ({
            value: row.id,
            label: row.is_active
              ? `${row.display_name} (${row.short_name})`
              : `${row.display_name} (${row.short_name}) [${t('contactDetailsEdit.inactiveBadge', { defaultValue: 'inactive' })}]`,
          }))
        );
      } catch (err) {
        if (!cancelled) {
          console.error('Error loading inbound ticket destination options:', err);
          setInboundDestinationOptions([]);
        }
      } finally {
        if (!cancelled) {
          setIsInboundDestinationOptionsLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [contact.contact_name_id, contact.tenant, t]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // The preselected dial country is a nicety; it must not take the country
        // list and the phone types down with it.
        const [countryRows, phoneTypeLabels, tenantCountry] = await Promise.all([
          getAllCountries(),
          listContactPhoneTypeSuggestions(),
          getTenantDefaultCountry().catch(() => null),
        ]);
        if (cancelled) return;
        setCountries(countryRows);
        setCustomPhoneTypeSuggestions(phoneTypeLabels);
        setTenantDefaultCountry(tenantCountry);
      } catch (err) {
        if (!cancelled) {
          console.error('Error loading phone metadata:', err);
          setCountries([]);
          setCustomPhoneTypeSuggestions([]);
          setTenantDefaultCountry(null);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [t]);

  const handleInputChange = <K extends keyof EditableContact,>(field: K, value: EditableContact[K]) => {
    setContact(prev => ({ ...prev, [field]: value }));
  };

  const applyClientSelect = useCallback((clientId: string | null) => {
    // The manager must belong to the same client, so a client change drops it. So do the location
    // links, which is why the confirmation below runs first when there are any.
    setContact(prev => ({
      ...prev,
      client_id: clientId || '',
      manager_contact_id: clientId === prev.client_id ? prev.manager_contact_id : null,
    }));
    if (clientId !== contact.client_id) {
      setLocationLinks([]);
      // The move itself is the instruction to drop them, loaded or not.
      setLocationsKnown(true);
    }
  }, [contact.client_id]);

  const handleClientSelect = async (clientId: string | null) => {
    if (clientId === contact.client_id) {
      applyClientSelect(clientId);
      return;
    }
    // What the save would drop: the location selection on screen, or — when this contact was opened
    // without its links loaded — the stored count, and its contact group.
    let count = locationLinks.length;
    let groupName: string | null = null;
    // The stored links and group only still stand while the form is on the contact's stored client;
    // after a confirmed change away they are already slated to go, so a second change must not re-ask.
    if (initialContact.contact_name_id && contact.client_id === initialContact.client_id) {
      try {
        const impact = await getContactClientChangeImpact(initialContact.contact_name_id);
        if (count === 0) count = impact.locationCount;
        groupName = impact.group?.name ?? null;
      } catch (impactError) {
        console.error('Failed to read what a client change removes:', impactError);
      }
    }
    if (count > 0 || groupName) {
      setPendingLinkCount(count);
      setPendingGroupName(groupName);
      setPendingClientChange(clientId ?? '');
      return;
    }
    applyClientSelect(clientId);
  };

  const handleSave = async () => {
    try {
      setError(null);
      
      // Validate required fields
      if (!contact.full_name?.trim()) {
        setError(t('contactDetailsEdit.validation.fullNameRequired', { defaultValue: 'Full name is required' }));
        return;
      }
      if (!contact.email?.trim()) {
        setError(t('contactDetailsEdit.validation.emailRequired', { defaultValue: 'Email address is required' }));
        return;
      }
      const currentEmailErrors = validateContactEmailAddresses(contact);
      setEmailValidationErrors(currentEmailErrors);
      if (currentEmailErrors.length > 0) {
        setError(currentEmailErrors[0]);
        return;
      }

      const currentPhoneErrors = validateContactPhoneNumbers(contact.phone_numbers, { existingRows: initialContact.phone_numbers, t });
      setPhoneValidationErrors(currentPhoneErrors);
      if (currentPhoneErrors.length > 0) {
        setError(currentPhoneErrors[0]);
        return;
      }

      const compactedEmails = compactContactEmailAddresses(contact);
      const updatedContact = await updateContact({
        ...contact,
        ...compactedEmails,
        phone_numbers: compactContactPhoneNumbers(contact.phone_numbers),
        work_arrangement: contact.work_arrangement ?? null,
        locations: locationsKnown ? locationLinks : undefined,
      });
      if (isReturnedActionError(updatedContact)) {
        setError(getErrorMessage(updatedContact));
        return;
      }

      // Clean up phone type definitions the user chose to delete
      if (phoneTypesToDeleteRef.current.length > 0) {
        try {
          await deleteOrphanedPhoneTypes(phoneTypesToDeleteRef.current);
        } catch {
          // Non-critical: type cleanup failure shouldn't block save
        }
        phoneTypesToDeleteRef.current = [];
      }

      onSave(updatedContact);
    } catch (err) {
      console.error('Error updating contact:', err);
      if (err instanceof Error) {
        const { code, detail } = parseContactActionError(err.message);
        const saveFailed = t('contactDetailsEdit.errors.saveFailed', {
          defaultValue: 'An error occurred while saving. Please try again.'
        });

        switch (code) {
          case 'VALIDATION_ERROR':
            setError(`${t('contactDetailsEdit.errors.validationPrefix', { defaultValue: 'Please fix the following:' })} ${detail}`);
            break;
          case 'EMAIL_EXISTS':
            setError(t('contactDetailsEdit.errors.emailExists', {
              defaultValue: 'Email already exists: A contact with this email address already exists in the system'
            }));
            break;
          case 'FOREIGN_KEY_ERROR':
            setError(`${t('contactDetailsEdit.errors.invalidReferencePrefix', { defaultValue: 'Invalid reference:' })} ${detail}`);
            break;
          case 'SYSTEM_ERROR':
            setError(saveFailed);
            break;
          default:
            console.log('Unhandled error:', err.message);
            setError(saveFailed);
        }
      } else {
        setError(t('contactDetailsEdit.errors.unexpected', {
          defaultValue: 'An unexpected error occurred. Please try again.'
        }));
      }
    }
  };

  // Drawer-hosted edits save via panel.submit (page.save is suppressed there).
  const insideDrawer = useInsideDrawer() || isInDrawer;
  usePageSaveShortcut(() => { void handleSave(); }, { enabled: !insideDrawer });
  usePanelSubmitShortcut(() => { void handleSave(); }, { enabled: insideDrawer });

  const handleTagsChange = (updatedTags: ITag[]) => {
    setTags(updatedTags);
  };

  const phoneTypesToDeleteRef = useRef<string[]>([]);

  const handleCheckCustomTypeUsage = useCallback(async (label: string) => {
    return getCustomPhoneTypeUsageCount(label);
  }, []);

  const handleDeleteOrphanedPhoneTypes = useCallback(async (labels: string[]) => {
    // Record intent to delete these types after save
    phoneTypesToDeleteRef.current = [
      ...phoneTypesToDeleteRef.current,
      ...labels.filter(l => !phoneTypesToDeleteRef.current.includes(l)),
    ];
  }, []);

  return (
    <ReflectionContainer
      id={id}
      label={t('contactDetailsEdit.title', {
        defaultValue: 'Edit Contact - {{name}}',
        name: contact.full_name
      })}
    >
      <div className="p-6 bg-[rgb(var(--color-card))] shadow rounded-lg">
        {error && (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="flex justify-between items-center mb-4">
          <h2 className="text-2xl font-semibold">
            {t('contactDetailsEdit.heading', {
              defaultValue: 'Edit Contact: {{name}}',
              name: contact.full_name
            })}
          </h2>
        </div>
        
        {/* Contact Avatar Upload */}
        <div className="mb-6">
          <ContactAvatarUpload
            contactId={contact.contact_name_id}
            contactName={contact.full_name}
            currentAvatarUrl={avatarUrl}
            onAvatarUpdated={(newAvatarUrl) => setAvatarUrl(newAvatarUrl)}
          />
        </div>
        <table className="min-w-full">
          <tbody>
            <TableRow 
              id={`${id}-full-name`}
              label={t('contactDetailsEdit.fields.fullName', { defaultValue: 'Full Name' })} 
              value={contact.full_name} 
              onChange={(value) => handleInputChange('full_name', value)} 
            />
            <tr>
              <td className="py-2 font-semibold align-top">
                {t('contactDetailsEdit.fields.emailAddresses', { defaultValue: 'Email addresses:' })}
              </td>
              <td className="py-2">
                <ContactEmailAddressesEditor
                  id={`${id}-email`}
                  savedPrimaryEmail={initialContact.email}
                  value={contact}
                  onChange={(value) => setContact((previousContact) => ({ ...previousContact, ...value }))}
                  customTypeSuggestions={[]}
                  errorMessages={emailValidationErrors}
                  onValidationChange={setEmailValidationErrors}
                />
              </td>
            </tr>
            <TableRow 
              id={`${id}-role`}
              label={t('contactDetailsEdit.fields.role', { defaultValue: 'Role' })} 
              value={contact.role || ''} 
              onChange={(value) => handleInputChange('role', value)} 
              placeholder={t('contactDetailsEdit.fields.rolePlaceholder', {
                defaultValue: 'e.g., Manager, Developer, etc.'
              })}
            />
            <tr>
              <td className="py-2 font-semibold align-top">
                {t('contactDetailsEdit.fields.phoneNumbers', { defaultValue: 'Phone numbers:' })}
              </td>
              <td className="py-2">
                <ContactPhoneNumbersEditor
                  id={`${id}-phone`}
                  value={contact.phone_numbers}
                  onChange={(rows) => handleInputChange('phone_numbers', rows)}
                  countries={countries}
                  defaultCountryCode={tenantDefaultCountry?.code}
                  customTypeSuggestions={customPhoneTypeSuggestions}
                  errorMessages={phoneValidationErrors}
                  onValidationChange={setPhoneValidationErrors}
                  onCheckCustomTypeUsage={handleCheckCustomTypeUsage}
                  onDeleteOrphanedPhoneTypes={handleDeleteOrphanedPhoneTypes}
                />
              </td>
            </tr>
            <tr>
              <td className="py-2 font-semibold">
                {t('contactDetailsEdit.fields.inboundTicketDestinationOverride', {
                  defaultValue: 'Inbound ticket destination override:'
                })}
              </td>
              <td className="py-2">
                <CustomSelect
                  id={`${id}-inbound-ticket-destination-select`}
                  value={(contact as any).inbound_ticket_defaults_id || ''}
                  onValueChange={(value) => handleInputChange('inbound_ticket_defaults_id', value)}
                  options={inboundDestinationOptions}
                  allowClear={true}
                  placeholder={
                    isInboundDestinationOptionsLoading
                      ? t('contactDetailsEdit.loading.destinations', { defaultValue: 'Loading destinations...' })
                      : t('contactDetailsEdit.fields.useClientDestination', { defaultValue: 'Use client destination' })
                  }
                  disabled={isInboundDestinationOptionsLoading}
                />
                <span className="text-xs text-[rgb(var(--color-text-500))]">
                  {t('contactDetailsEdit.fields.inboundTicketDestinationHelp', {
                    defaultValue: 'Precedence: Contact override -> Client destination -> Provider default.'
                  })}
                </span>
              </td>
            </tr>
            <tr>
              <td className="py-2 font-semibold">
                {t('contactDetailsEdit.fields.client', { defaultValue: 'Client:' })}
              </td>
              <td className="py-2">
                <ClientPicker
                  id={`${id}-client-picker`}
                  onSelect={handleClientSelect}
                  selectedClientId={contact.client_id}
                  filterState={filterState}
                  onFilterStateChange={setFilterState}
                  clientTypeFilter={clientTypeFilter}
                  onClientTypeFilterChange={setClientTypeFilter}
                />
              </td>
            </tr>
            <tr>
              <td className="py-2 font-semibold">
                {t('contactDetailsEdit.fields.reportsTo', { defaultValue: 'Reports to:' })}
              </td>
              <td className="py-2">
                <div className="flex items-center gap-2">
                  <ContactPicker
                    id={`${id}-reports-to-picker`}
                    contacts={managerCandidates}
                    value={contact.manager_contact_id || ''}
                    onValueChange={(value) => handleInputChange('manager_contact_id', value || null)}
                    clientId={contact.client_id || undefined}
                    disabled={!contact.client_id}
                    placeholder={t('contactDetailsEdit.fields.reportsToPlaceholder', { defaultValue: 'No manager' })}
                    buttonWidth="full"
                  />
                  {contact.manager_contact_id && (
                    <Button
                      id={`${id}-reports-to-clear`}
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => handleInputChange('manager_contact_id', null)}
                    >
                      {t('contactDetailsEdit.fields.reportsToClear', { defaultValue: 'Clear' })}
                    </Button>
                  )}
                </div>
                <span className="text-xs text-[rgb(var(--color-text-500))] mt-1 block">
                  {t('contactDetailsEdit.fields.reportsToHelp', {
                    defaultValue: 'Must be someone at the same client. Used for portal "my staff" visibility of tickets, devices and projects.'
                  })}
                </span>
              </td>
            </tr>
            <tr>
              <td className="py-2 font-semibold align-top">
                {t('contactLocations.locations', { defaultValue: 'Locations' })}
              </td>
              <td className="py-2">
                <ContactLocationsEditor
                  id={`${id}-locations-editor`}
                  clientId={contact.client_id}
                  currentLocations={initialContact.locations ?? []}
                  workArrangement={contact.work_arrangement as ContactWorkArrangement | null | undefined}
                  onWorkArrangementChange={(value) => handleInputChange('work_arrangement', value)}
                  value={locationLinks}
                  onChange={(next) => {
                    setLocationLinks(next);
                    setLocationsKnown(true);
                  }}
                />
              </td>
            </tr>
            <tr>
              <td className="py-2 font-semibold">
                {t('contactDetailsEdit.fields.status', { defaultValue: 'Status:' })}
              </td>
              <td className="py-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-[rgb(var(--color-text-700))]">
                      {contact.is_inactive
                        ? t('contactDetailsEdit.status.inactive', { defaultValue: 'Inactive' })
                        : t('contactDetailsEdit.status.active', { defaultValue: 'Active' })}
                    </span>
                    <Switch
                      checked={!contact.is_inactive}
                      onCheckedChange={(checked) => handleInputChange('is_inactive', !checked)}
                      className="data-[state=checked]:bg-primary-500"
                    />
                  </div>
                </div>
              </td>
            </tr>
            <tr>
              <td className="py-2 font-semibold">
                {t('contactDetailsEdit.fields.notes', { defaultValue: 'Notes:' })}
              </td>
              <td className="py-2">
                <TextArea
                  value={contact.notes || ''}
                  onChange={(e) => handleInputChange('notes', e.target.value)}
                  placeholder={t('contactDetailsEdit.fields.notesPlaceholder', {
                    defaultValue: 'Add any additional notes about the contact...'
                  })}
                />
              </td>
            </tr>
            <tr>
              <td className="py-2 font-semibold">
                {t('contactDetailsEdit.fields.tags', { defaultValue: 'Tags:' })}
              </td>
              <td className="py-2">
                <TagManager
                  id={`${id}-tags`}
                  entityId={contact.contact_name_id}
                  entityType="contact"
                  initialTags={tags}
                  onTagsChange={handleTagsChange}
                  useInlineInput={isInDrawer}
                />
              </td>
            </tr>
          </tbody>
        </table>
        <ConfirmationDialog
          id={`${id}-location-links-confirm`}
          isOpen={pendingClientChange !== null}
          onClose={() => setPendingClientChange(null)}
          onConfirm={() => {
            const next = pendingClientChange;
            setPendingClientChange(null);
            applyClientSelect(next === '' ? null : next);
          }}
          title={t('contactLocations.clientChange.title', { defaultValue: 'Change client?' })}
          message={<ClientChangeImpactMessage locationCount={pendingLinkCount} groupName={pendingGroupName} />}
          confirmLabel={t('contactLocations.clientChange.confirm', { defaultValue: 'Change client' })}
          cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        />
        <DrawerFooter className="gap-4">
          <Button
            id={`${id}-cancel-button`}
            variant="soft"
            onClick={onCancel}
          >
            {t('common.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id={`${id}-save-button`}
            variant="default"
            onClick={handleSave}
          >
            {t('common.actions.save', { defaultValue: 'Save' })}
          </Button>
        </DrawerFooter>
      </div>
    </ReflectionContainer>
  );
};

interface TableRowProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  options?: { value: string; label: string }[];
  placeholder?: string;
}

const TableRow: React.FC<TableRowProps> = ({ id, label, value, onChange, type = "text", options, placeholder }) => (
  <tr>
    <td className="py-2 font-semibold">{label}:</td>
    <td className="py-2">
      {options ? (
        <CustomSelect
          value={value}
          onValueChange={onChange}
          options={options}
        />
      ) : (
        <Input
          type={type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-full"
          placeholder={placeholder}
        />
      )}
    </td>
  </tr>
);

export default ContactDetailsEdit;
