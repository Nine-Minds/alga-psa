'use client';

import React, { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import type { ClientQuickViewContactOption, IClient, IClientLocation, ClientLocationView, IContact, ISlaPolicy, ITag, SurveyClientSatisfactionSummary } from '@alga-psa/types';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { IUser } from '@shared/interfaces/user.interfaces';
import { TagManager } from '@alga-psa/tags/components';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { translateFieldValidation, validateAnnualRevenueField, validateClientNameField, validateCompanySizeField, validateIndustryField, validateWebsiteUrlField, type FieldValidation } from '@alga-psa/validation';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { DrawerFooter } from '@alga-psa/ui/components/Drawer';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { FieldWarnings } from '@alga-psa/ui/components/FieldWarnings';
import { Input } from '@alga-psa/ui/components/Input';
import { Switch } from '@alga-psa/ui/components/Switch';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { FormFieldComponent } from '@alga-psa/ui/ui-reflection/types';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { useAutomationIdAndRegister } from '@alga-psa/ui/ui-reflection/useAutomationIdAndRegister';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isClientQuickViewFieldHidden, isClientTagFieldHidden } from '@alga-psa/authorization/clientFieldRedaction';
import { clientSinceInputValue } from '../../lib/clientSince';
import { ClientLanguagePreference } from './ClientLanguagePreference';
import ClientDefaultContactGroupField from './contact-groups/ClientDefaultContactGroupField';

const ClientLocations = dynamic(() => import('./ClientLocations'), {
  loading: () => <div className="h-24 animate-pulse rounded-md bg-[rgb(var(--color-border-100))]" aria-hidden="true" />,
});
const QuickAddContact = dynamic(() => import('../contacts/QuickAddContact'));

const SwitchDetailItem: React.FC<{
  value: boolean;
  disabled?: boolean;
  onEdit: (value: boolean) => void;
  automationId?: string;
  statusLabel: string;
  helperLabel: string;
  activeLabel: string;
  inactiveLabel: string;
}> = ({ value, disabled, onEdit, automationId, statusLabel, helperLabel, activeLabel, inactiveLabel }) => {
  const { automationIdProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: automationId,
    type: 'formField',
    fieldType: 'checkbox',
    label: statusLabel,
    value: value ? activeLabel : inactiveLabel,
    helperText: helperLabel
  });

  return (
    <div className="flex items-center justify-between py-list-row" {...automationIdProps}>
      <div>
        <div className="text-[rgb(var(--color-text-900))] font-medium">{statusLabel}</div>
        <div className="text-sm text-[rgb(var(--color-text-500))]">{helperLabel}</div>
      </div>
      <div className="flex items-center gap-toolbar">
        <span className="text-sm text-[rgb(var(--color-text-700))]">
          {value ? activeLabel : inactiveLabel}
        </span>
        <Switch
          disabled={disabled}
          checked={value}
          onCheckedChange={onEdit}
          className="data-[state=checked]:bg-primary-500"
        />
      </div>
    </div>
  );
};

const TextDetailItem: React.FC<{
  disabled?: boolean;
  label: string;
  value: string;
  onEdit: (value: string) => void;
  automationId?: string;
  validate?: (value: string) => string | null;
  /** Structural error blocks; the warnings it also returns never do. */
  validateField?: (value: string) => FieldValidation;
  warnings?: string[];
}> = ({ disabled, label, value, onEdit, automationId, validate, validateField, warnings: externalWarnings }) => {
  const [localValue, setLocalValue] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  // Field messages live under common:clients.validation.*, not this page's namespace.
  const { t: tValidation } = useTranslation('common');

  const { automationIdProps, updateMetadata } = useAutomationIdAndRegister<FormFieldComponent>({
    id: automationId,
    type: 'formField',
    fieldType: 'textField',
    label,
    value: localValue,
    helperText: `Input field for ${label}`
  });

  useEffect(() => {
    setLocalValue(value);
  }, [value]);

  useEffect(() => {
    updateMetadata?.({
      value: localValue,
      label,
    });
  }, [localValue, updateMetadata, label]);

  const handleBlur = () => {
    if (validateField) {
      const result = translateFieldValidation(validateField(localValue), tValidation);
      setError(result.error);
      setWarnings(result.warnings);
    } else if (validate) {
      setError(validate(localValue));
    }

    onEdit(localValue);
  };

  return (
    <div className="space-y-label" {...automationIdProps}>
      <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">{label}</label>
      <Input
        id={automationId ? `${automationId}-input` : undefined}
        type="text"
        disabled={disabled}
        value={localValue}
        onChange={(e) => {
          setLocalValue(e.target.value);
          if (error) {
            setError(null);
          }
        }}
        onBlur={handleBlur}
        className={`w-full text-sm border rounded-md focus:outline-none focus:ring-2 transition-all duration-200 ${
          error
            ? 'border-red-500 focus:ring-red-500 focus:border-red-500'
            : 'border-[rgb(var(--color-border-200))] focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent'
        }`}
      />
      <FieldWarnings warnings={warnings.length > 0 ? warnings : externalWarnings ?? []} />
      {error && (
        <span className="text-xs text-red-600 mt-fact">{error}</span>
      )}
    </div>
  );
};

const FieldContainer: React.FC<{
  label: string;
  fieldType: 'select' | 'textField';
  value: string;
  helperText: string;
  automationId?: string;
  children: React.ReactNode;
}> = ({ label, fieldType, value, helperText, automationId, children }) => {
  const { automationIdProps } = useAutomationIdAndRegister<FormFieldComponent>({
    type: 'formField',
    fieldType,
    label,
    value,
    helperText
  }, true, automationId);

  return (
    <div className="space-y-head" {...automationIdProps}>
      {children}
    </div>
  );
};

export interface ClientDetailsTabContentProps {
  id: string;
  /** Enforce quick-view capabilities when this shared content is hosted by a secure drawer. */
  enforceQuickViewAccess?: boolean;
  editedClient: IClient;
  tags: ITag[];
  internalUsers: IUser[];
  isLoadingUsers: boolean;
  clientActiveContacts: ClientQuickViewContactOption[];
  quickViewDefaultContactId?: string;
  setDefaultContactOptions?: React.Dispatch<React.SetStateAction<IContact[]>>;
  fieldErrors: Record<string, string>;
  /** Plausibility warnings; rendered beneath fields and never gating the save. */
  fieldWarnings?: Record<string, string[]>;
  hasAttemptedSubmit: boolean;
  slaPolicies: ISlaPolicy[];
  isLoadingSlaPolicies: boolean;
  isInDrawer: boolean;
  locationsRefreshKey: number;
  sourceProjectId?: string;
  loadQuickViewLocations?: () => Promise<ClientLocationView[] | null>;
  updateQuickViewLocation?: (
    locationId: string,
    patch: Partial<Omit<IClientLocation, 'location_id' | 'tenant' | 'client_id' | 'created_at'>>,
  ) => Promise<void | ActionMessageError | ActionPermissionError>;
  surveySummary: SurveyClientSatisfactionSummary | null;
  isAlgaDeskMode?: boolean;
  inboundDestinationOptions: SelectOption[];
  isInboundDestinationOptionsLoading: boolean;
  inboundEmailDomains: Array<{ id: string; domain: string; auto_create_contacts: boolean }>;
  inboundDomainDraft: string;
  setInboundDomainDraft: (value: string) => void;
  isInboundDomainBusy: boolean;
  normalizeInboundDomain: (raw: string) => string;
  clientNameAliases: Array<{ id: string; alias: string }>;
  aliasDraft: string;
  setAliasDraft: (value: string) => void;
  isAliasBusy: boolean;
  isSaving: boolean;
  onFieldChange: (field: string, value: string | boolean | null) => void | Promise<void>;
  onDefaultContactChange: (contactId: string) => void;
  onQuickViewContactAdded?: (contactId: string) => Promise<void>;
  onAddInboundDomain: () => void | Promise<void>;
  onRemoveInboundDomain: (domainId: string) => void | Promise<void>;
  onToggleInboundDomainAutoCreate: (domainId: string, enabled: boolean) => void | Promise<void>;
  onAddClientNameAlias: () => void | Promise<void>;
  onRemoveClientNameAlias: (aliasId: string) => void | Promise<void>;
  onTagsChange?: (updatedTags: ITag[]) => void;
  onManageLocations: () => void;
  onSave: () => void | Promise<void>;
  contactGroupsRevision?: number;
  onContactGroupsChanged?: () => void;
  onOpenContactGroups?: () => void;
  onAddTicket: () => void;
  renderSurveySummaryCard: (props: { summary: SurveyClientSatisfactionSummary | null }) => React.ReactNode;
}

export function ClientDetailsTabContent({
  id,
  enforceQuickViewAccess = false,
  editedClient,
  tags,
  internalUsers,
  isLoadingUsers,
  clientActiveContacts,
  quickViewDefaultContactId,
  setDefaultContactOptions,
  fieldErrors,
  fieldWarnings,
  hasAttemptedSubmit,
  slaPolicies,
  isLoadingSlaPolicies,
  isInDrawer,
  locationsRefreshKey,
  sourceProjectId,
  loadQuickViewLocations,
  updateQuickViewLocation,
  surveySummary,
  isAlgaDeskMode = false,
  inboundDestinationOptions,
  isInboundDestinationOptionsLoading,
  inboundEmailDomains,
  inboundDomainDraft,
  setInboundDomainDraft,
  isInboundDomainBusy,
  normalizeInboundDomain,
  clientNameAliases,
  aliasDraft,
  setAliasDraft,
  isAliasBusy,
  isSaving,
  onFieldChange,
  onDefaultContactChange,
  onQuickViewContactAdded,
  onAddInboundDomain,
  onRemoveInboundDomain,
  onToggleInboundDomainAutoCreate,
  onAddClientNameAlias,
  onRemoveClientNameAlias,
  onTagsChange,
  onManageLocations,
  onSave,
  contactGroupsRevision,
  onContactGroupsChanged,
  onOpenContactGroups,
  onAddTicket,
  renderSurveySummaryCard,
}: ClientDetailsTabContentProps) {
  const [isQuickAddContactOpen, setIsQuickAddContactOpen] = useState(false);
  const [hasOpenedQuickAddContact, setHasOpenedQuickAddContact] = useState(false);
  if (isQuickAddContactOpen && !hasOpenedQuickAddContact) setHasOpenedQuickAddContact(true);
  const { t } = useTranslation('msp/clients');
  const loadContactEditorLocations = React.useCallback((clientId: string) => {
    if (clientId !== editedClient.client_id || !loadQuickViewLocations) return Promise.resolve([]);
    return loadQuickViewLocations();
  }, [editedClient.client_id, loadQuickViewLocations]);
  const quickViewCanUpdate = !enforceQuickViewAccess || editedClient.quickViewAccess?.canUpdate === true;
  const readFields = editedClient.quickViewAccess?.redactedFields ?? [];
  const showTags = !enforceQuickViewAccess || Boolean(editedClient.quickViewAccess && !isClientTagFieldHidden(readFields));
  const writeFields = enforceQuickViewAccess ? editedClient.quickViewAccess?.writeRestrictedFields ?? [] : [];
  const isFieldDisabled = (field: string) => isClientQuickViewFieldHidden(readFields, field)
    || isClientQuickViewFieldHidden(writeFields, field);
  const isDefaultContactDisabled = isFieldDisabled('properties.primary_contact_id')
    || isFieldDisabled('properties.primary_contact_name');


  return (
    <div className="space-y-field">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-field">
        <fieldset disabled={!quickViewCanUpdate || (enforceQuickViewAccess && isSaving)} className="space-y-field min-w-0">
          <TextDetailItem
            label={t('clientDetails.clientName', { defaultValue: 'Client name' })}
            value={editedClient.client_name}
            onEdit={(value) => onFieldChange('client_name', value)}
            automationId="client-name-field"
            disabled={isFieldDisabled('client_name')}
            validateField={validateClientNameField}
            warnings={fieldWarnings?.client_name}
          />

          <FieldContainer
            label={t('clientDetails.accountManager', { defaultValue: 'Account manager' })}
            fieldType="select"
            value={editedClient.account_manager_full_name || ''}
            helperText={t('clientDetails.accountManagerHelp', { defaultValue: 'Select the account manager for this client' })}
            automationId="account-manager-field"
          >
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
              {t('clientDetails.accountManager', { defaultValue: 'Account manager' })}
            </label>
            <UserPicker
              value={editedClient.account_manager_id || ''}
              onValueChange={(value) => onFieldChange('account_manager_id', value)}
              users={internalUsers}
              getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
              disabled={isLoadingUsers || isFieldDisabled('account_manager_id')}
              placeholder={isLoadingUsers
                ? t('clientDetails.loadingUsers', { defaultValue: 'Loading users...' })
                : t('quickAddClient.selectAccountManager', { defaultValue: 'Select account manager' })}
              buttonWidth="full"
            />
          </FieldContainer>

          <FieldContainer
            label={t('clientDetails.defaultContact', { defaultValue: 'Default contact' })}
            fieldType="select"
            value={editedClient.properties?.primary_contact_id ?? quickViewDefaultContactId ?? ''}
            helperText={t('clientDetails.defaultContactMatchHelp', { defaultValue: 'Used when inbound email sender is not a known contact but matches this client by configured inbound email domain.' })}
            automationId="default-contact-field"
          >
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
              {t('clientDetails.defaultContact', { defaultValue: 'Default contact' })}
            </label>
            <ContactPicker
              id="client-default-contact-select"
              contacts={clientActiveContacts}
              value={editedClient.properties?.primary_contact_id ?? quickViewDefaultContactId ?? ''}
              onValueChange={onDefaultContactChange}
              disabled={isDefaultContactDisabled}
              clientId={enforceQuickViewAccess ? undefined : editedClient.client_id}
              label={t('clientDetails.defaultContact', { defaultValue: 'Default contact' })}
              placeholder={clientActiveContacts.length
                ? t('clientDetails.selectDefaultContact', { defaultValue: 'Select default contact' })
                : t('clientDetails.noActiveContacts', { defaultValue: 'No active contacts' })}
              onAddNew={isDefaultContactDisabled || (enforceQuickViewAccess && (!onQuickViewContactAdded || !loadQuickViewLocations))
                ? undefined : () => setIsQuickAddContactOpen(true)}
            />
            {hasOpenedQuickAddContact && (
            <QuickAddContact
              isOpen={isQuickAddContactOpen}
              onClose={() => setIsQuickAddContactOpen(false)}
              onContactAdded={(newContact) => {
                if (enforceQuickViewAccess) {
                  void onQuickViewContactAdded?.(newContact.contact_name_id);
                  setIsQuickAddContactOpen(false);
                  return;
                }
                setDefaultContactOptions?.((prevContacts) => {
                  const existingIndex = prevContacts.findIndex((contact) => contact.contact_name_id === newContact.contact_name_id);
                  if (existingIndex >= 0) {
                    const nextContacts = [...prevContacts];
                    nextContacts[existingIndex] = newContact;
                    return nextContacts;
                  }
                  return [...prevContacts, newContact];
                });
                onDefaultContactChange(newContact.contact_name_id);
                setIsQuickAddContactOpen(false);
              }}
              selectedClientId={editedClient.client_id}
              loadClientLocations={loadQuickViewLocations && loadContactEditorLocations}
            />
            )}
          </FieldContainer>

          <ClientDefaultContactGroupField
            clientId={editedClient.client_id}
            revision={contactGroupsRevision}
            onChanged={onContactGroupsChanged}
            onOpenGroupsTab={onOpenContactGroups}
          />

          <FieldContainer
            label={t('clientDetails.inboundTicketDestination', { defaultValue: 'Inbound ticket destination' })}
            fieldType="select"
            value={editedClient.inbound_ticket_defaults_id || ''}
            helperText={t('clientDetails.inboundDestinationPrecedence', {
              defaultValue: "Uses the contact's override first, then the client's, then the provider default.",
            })}
            automationId="client-inbound-ticket-destination-field"
          >
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
              {t('clientDetails.inboundTicketDestination', { defaultValue: 'Inbound ticket destination' })}
            </label>
            <CustomSelect
              id="client-inbound-ticket-destination-select"
              value={editedClient.inbound_ticket_defaults_id || ''}
              onValueChange={(value) => onFieldChange('inbound_ticket_defaults_id', value)}
              options={inboundDestinationOptions}
              allowClear={true}
              placeholder={
                isInboundDestinationOptionsLoading
                  ? t('clientDetails.loadingDestinations', { defaultValue: 'Loading destinations...' })
                  : t('clientDetails.providerDefault', { defaultValue: 'Provider default' })
              }
              disabled={isInboundDestinationOptionsLoading || isFieldDisabled('inbound_ticket_defaults_id')}
            />
            <span className="text-xs text-[rgb(var(--color-text-500))]">
              {t('clientDetails.inboundDestinationPrecedence', {
                defaultValue: "Uses the contact's override first, then the client's, then the provider default.",
              })}
            </span>
          </FieldContainer>

          <FieldContainer
            label={t('clientDetails.inboundEmailDomains', { defaultValue: 'Inbound email domains' })}
            fieldType="textField"
            value={inboundEmailDomains.map((d) => d.domain).join(', ')}
            helperText={t('clientDetails.inboundDomainAutoCreateHelp')}
            automationId="client-inbound-email-domains-field"
          >
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
              {t('clientDetails.inboundEmailDomains', { defaultValue: 'Inbound email domains' })}
            </label>
            <div className="space-y-block">
              <div className="flex gap-toolbar">
                <Input
                  id="client-inbound-email-domain-input"
                  type="text"
                  value={inboundDomainDraft}
                  onChange={(e) => setInboundDomainDraft(e.target.value)}
                  placeholder="acme.com"
                  className="flex-1"
                  autoComplete="off"
                  data-bwignore
                  data-1p-ignore
                  data-lpignore="true"
                  data-form-type="other"
                />
                <Button
                  id="client-inbound-email-domain-add"
                  type="button"
                  variant="default"
                  disabled={isInboundDomainBusy || !normalizeInboundDomain(inboundDomainDraft)}
                  onClick={onAddInboundDomain}
                >
                  {t('common.actions.add', { defaultValue: 'Add' })}
                </Button>
              </div>

              {inboundEmailDomains.length > 0 ? (
                <div className="space-y-board-card">
                  {inboundEmailDomains.map((d) => (
                    <div key={d.id} className="flex items-center justify-between rounded-md border border-[rgb(var(--color-border-200))] p-inset">
                      <div className="flex flex-col">
                        <span className="text-sm text-[rgb(var(--color-text-800))]">{d.domain}</span>
                        <label className="flex items-center gap-toolbar text-xs text-[rgb(var(--color-text-600))]">
                          <Switch id={`client-inbound-email-domain-auto-create-${d.id}`} checked={d.auto_create_contacts} onCheckedChange={(enabled) => onToggleInboundDomainAutoCreate(d.id, enabled)} />
                          {t('clientDetails.inboundDomainAutoCreateContacts')}
                        </label>
                      </div>
                      <Button
                        id={`client-inbound-email-domain-remove-${d.id}`}
                        type="button"
                        variant="ghost"
                        disabled={isInboundDomainBusy}
                        onClick={() => onRemoveInboundDomain(d.id)}
                      >
                        {t('common.actions.remove', { defaultValue: 'Remove' })}
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <span className="text-xs text-[rgb(var(--color-text-500))]">
                  {t('clientDetails.noInboundDomains', {
                    defaultValue: 'Add a domain to match inbound email to this client.',
                  })}
                </span>
              )}
            </div>
          </FieldContainer>

          <FieldContainer
            label={t('clientDetails.nameAliases', { defaultValue: 'Matching aliases' })}
            fieldType="textField"
            value={clientNameAliases.map((a) => a.alias).join(', ')}
            helperText={t('clientDetails.nameAliasesHelp', { defaultValue: 'Alternate names for this client as they appear in third-party emails (e.g. monitoring alert subjects). Used by inbound email rules; aliases must be unique across clients.' })}
            automationId="client-name-aliases-field"
          >
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
              {t('clientDetails.nameAliases', { defaultValue: 'Matching aliases' })}
            </label>
            <div className="space-y-block">
              <div className="flex gap-toolbar">
                <Input
                  id="client-name-alias-input"
                  type="text"
                  value={aliasDraft}
                  onChange={(e) => setAliasDraft(e.target.value)}
                  placeholder={t('clientDetails.nameAliasPlaceholder', { defaultValue: 'ACME Corp' })}
                  className="flex-1"
                  autoComplete="off"
                  data-bwignore
                  data-1p-ignore
                  data-lpignore="true"
                  data-form-type="other"
                />
                <Button
                  id="client-name-alias-add"
                  type="button"
                  variant="default"
                  disabled={isAliasBusy || !aliasDraft.trim()}
                  onClick={onAddClientNameAlias}
                >
                  {t('common.actions.add', { defaultValue: 'Add' })}
                </Button>
              </div>

              {clientNameAliases.length > 0 ? (
                <div className="space-y-board-card">
                  {clientNameAliases.map((a) => (
                    <div key={a.id} className="flex items-center justify-between rounded-md border border-[rgb(var(--color-border-200))] p-inset">
                      <span className="text-sm text-[rgb(var(--color-text-800))]">{a.alias}</span>
                      <Button
                        id={`client-name-alias-remove-${a.id}`}
                        type="button"
                        variant="ghost"
                        disabled={isAliasBusy}
                        onClick={() => onRemoveClientNameAlias(a.id)}
                      >
                        {t('common.actions.remove', { defaultValue: 'Remove' })}
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <span className="text-xs text-[rgb(var(--color-text-500))]">
                  {t('clientDetails.noNameAliases', {
                    defaultValue: 'No aliases configured. The client name itself always matches.',
                  })}
                </span>
              )}
            </div>
          </FieldContainer>

          <FieldContainer
            label={t('clientDetails.slaPolicy', { defaultValue: 'SLA policy' })}
            fieldType="select"
            value={slaPolicies.find(p => p.sla_policy_id === editedClient.sla_policy_id)?.policy_name || ''}
            helperText={t('clientDetails.slaPolicyHelp', { defaultValue: 'Select the SLA policy for this client' })}
            automationId="sla-policy-field"
          >
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
              {t('clientDetails.slaPolicy', { defaultValue: 'SLA policy' })}
            </label>
            <CustomSelect
              id="sla-policy-select"
              value={editedClient.sla_policy_id || ''}
              onValueChange={(value) => onFieldChange('sla_policy_id', value === '' ? null : value)}
              options={[
                { value: '', label: t('common.states.none', { defaultValue: 'None' }) },
                ...slaPolicies.map((policy) => ({
                  value: policy.sla_policy_id,
                  label: policy.is_default
                    ? t('clientDetails.defaultPolicy', {
                        defaultValue: '{{name}} (default)',
                        name: policy.policy_name,
                      })
                    : policy.policy_name
                }))
              ]}
              disabled={isLoadingSlaPolicies || isFieldDisabled('sla_policy_id')}
              placeholder={isLoadingSlaPolicies
                ? t('clientDetails.loadingPolicies', { defaultValue: 'Loading policies...' })
                : t('clientDetails.selectSlaPolicy', { defaultValue: 'Select SLA policy' })}
            />
          </FieldContainer>

          <FieldContainer
            label={t('clientDetails.lifecycleStatus', { defaultValue: 'Lifecycle' })}
            fieldType="select"
            value={editedClient.lifecycle_status ?? 'active'}
            helperText={t('clientDetails.lifecycleStatusHelper', {
              defaultValue: 'Prospects are available to sales workflows but hidden from operational client lists by default.',
            })}
            automationId="client-lifecycle-field"
          >
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
              {t('clientDetails.lifecycleStatus', { defaultValue: 'Lifecycle' })}
            </label>
            <CustomSelect
              id="client-lifecycle-select"
              disabled={isFieldDisabled('lifecycle_status')}
              value={editedClient.lifecycle_status ?? 'active'}
              onValueChange={(value) => onFieldChange('lifecycle_status', value)}
              options={[
                { value: 'prospect', label: t('clientLifecycle.prospect', { defaultValue: 'Prospect' }) },
                { value: 'active', label: t('clientLifecycle.active', { defaultValue: 'Active client' }) },
                { value: 'former', label: t('clientLifecycle.former', { defaultValue: 'Former client' }) },
              ]}
            />
          </FieldContainer>

          <FieldContainer
            label={t('clientDetails.clientSince', { defaultValue: 'Client since' })}
            fieldType="textField"
            value={clientSinceInputValue(editedClient.client_since)}
            helperText={t('clientDetails.clientSinceHelper', {
              defaultValue: 'When the relationship started. Leave it empty to use the date this client was added here.',
            })}
            automationId="client-since-field"
          >
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
              {t('clientDetails.clientSince', { defaultValue: 'Client since' })}
            </label>
            <DatePicker
              id="client-since-picker"
              disabled={isFieldDisabled('client_since')}
              label={t('clientDetails.clientSince', { defaultValue: 'Client since' })}
              clearable
              className="w-full"
              value={dateFromString(clientSinceInputValue(editedClient.client_since))}
              onChange={(date) => onFieldChange('client_since', dateToString(date) || null)}
            />
            <span className="text-xs text-[rgb(var(--color-text-500))]">
              {t('clientDetails.clientSinceHelper', {
                defaultValue: 'When the relationship started. Leave it empty to use the date this client was added here.',
              })}
            </span>
          </FieldContainer>

          <TextDetailItem
            label={t('quickAddClient.websiteUrl', { defaultValue: 'Website URL' })}
            value={editedClient.properties?.website || ''}
            onEdit={(value) => onFieldChange('properties.website', value)}
            automationId="website-field"
            disabled={isFieldDisabled('properties.website')}
            validateField={validateWebsiteUrlField}
          />

          <TextDetailItem
            label={t('clientDetails.industry', { defaultValue: 'Industry' })}
            value={editedClient.properties?.industry || ''}
            onEdit={(value) => onFieldChange('properties.industry', value)}
            automationId="industry-field"
            disabled={isFieldDisabled('properties.industry')}
            validateField={validateIndustryField}
          />

          <TextDetailItem
            label={t('clientDetails.companySize', { defaultValue: 'Company size' })}
            value={editedClient.properties?.company_size || ''}
            onEdit={(value) => onFieldChange('properties.company_size', value)}
            automationId="company-size-field"
            disabled={isFieldDisabled('properties.company_size')}
            validateField={validateCompanySizeField}
          />

          <TextDetailItem
            label={t('clientDetails.annualRevenue', { defaultValue: 'Annual revenue' })}
            value={editedClient.properties?.annual_revenue || ''}
            onEdit={(value) => onFieldChange('properties.annual_revenue', value)}
            automationId="annual-revenue-field"
            disabled={isFieldDisabled('properties.annual_revenue')}
            validateField={validateAnnualRevenueField}
          />

          <div className="space-y-head">
            <ClientLanguagePreference
              clientId={editedClient.client_id}
              clientName={editedClient.client_name}
              showCard={false}
            />
          </div>

          <div className="grid grid-cols-5 gap-field">
            <div className="space-y-label col-span-2">
              <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
                {t('clientDetails.clientType', { defaultValue: 'Client type' })}
              </label>
              <CustomSelect
                id="client-type-select"
                disabled={isFieldDisabled('client_type')}
                value={editedClient.client_type || 'company'}
                onValueChange={(value) => onFieldChange('client_type', value)}
                options={[
                  { value: 'company', label: t('quickAddClient.company', { defaultValue: 'Company' }) },
                  { value: 'individual', label: t('quickAddClient.individual', { defaultValue: 'Individual' }) }
                ]}
                placeholder={t('clientDetails.selectClientType', { defaultValue: 'Select client type' })}
                className="!w-fit"
              />
            </div>
            <div className="col-span-3">
              <SwitchDetailItem
                value={!editedClient.is_inactive || false}
                disabled={isFieldDisabled('is_inactive')}
                onEdit={(isActive) => onFieldChange('is_inactive', !isActive)}
                automationId="client-status-field"
                statusLabel={t('clientDetails.status.label', { defaultValue: 'Status' })}
                helperLabel={t('clientDetails.status.helper', {
                  defaultValue: 'Set client status as active or inactive',
                })}
                activeLabel={t('common.states.active', { defaultValue: 'Active' })}
                inactiveLabel={t('common.states.inactive', { defaultValue: 'Inactive' })}
              />
            </div>
          </div>

          {showTags && <div className="space-y-label">
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">{t('clientDetails.tags', {
              defaultValue: 'Tags',
            })}</label>
            <TagManager
              id={`${id}-tags`}
              entityId={editedClient.client_id}
              entityType="client"
              initialTags={tags}
              onTagsChange={onTagsChange}
              useInlineInput={isInDrawer}
              readOnly={enforceQuickViewAccess && (!quickViewCanUpdate || isClientTagFieldHidden(writeFields))}
            />
          </div>}
        </fieldset>

        <div className="space-y-field">
          <div className="flex items-center justify-between">
            <label className="text-sm text-[rgb(var(--color-text-700))] font-medium">
              {t('clientDetails.clientLocations', { defaultValue: 'Client locations' })}
            </label>
            <Button
              id="locations-button"
              disabled={editedClient.quickViewAccess?.canManageLocations === false}
              size="sm"
              variant="outline"
              onClick={onManageLocations}
              className="text-sm"
            >
              {t('clientDetails.manageLocations', { defaultValue: 'Manage locations' })}
            </Button>
          </div>
          <div>
            <ClientLocations
              key={locationsRefreshKey}
              clientId={editedClient.client_id}
              isEditing={false}
              sourceProjectId={sourceProjectId}
              loadLocations={loadQuickViewLocations}
              updateLocation={updateQuickViewLocation}
            />
          </div>
          {!isAlgaDeskMode ? renderSurveySummaryCard({ summary: surveySummary }) : null}
        </div>
      </div>

      <DrawerFooter className="items-center">
        {hasAttemptedSubmit && Object.keys(fieldErrors).some(key => fieldErrors[key]) && (
          <span role="alert" className="text-sm text-red-600 mr-toolbar">
            {t('clientDetails.requiredFields', { defaultValue: 'Please fill in all required fields' })}
          </span>
        )}
        <FormActions
          id="client-changes"
          saveId="save-client-changes-btn"
          mode="edit"
          isSaving={isSaving}
          onSave={onSave}
          saveDisabled={!quickViewCanUpdate}
        />
        <CreateButton
          id="add-ticket-btn"
          disabled={editedClient.quickViewAccess?.canCreateTicket === false}
          onClick={onAddTicket}
          variant="default"
          label={t('clientDetails.addTicket', { defaultValue: 'Add ticket' })}
        />
      </DrawerFooter>
    </div>
  );
}
