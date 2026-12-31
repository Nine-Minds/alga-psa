'use client'

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { IContact } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { QuickAddInteraction } from '../interactions/QuickAddInteraction';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import { Pen, Pencil, Plus, ExternalLink } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useDrawer, useClientDrawer } from '@alga-psa/ui';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import ContactDetailsEdit from './ContactDetailsEdit';
import { ClientChangeImpactMessage } from './ClientChangeImpactMessage';
import { useContactUpdatePermission } from './useContactUpdatePermission';
import { ITag } from '@alga-psa/types';
import type { IClient } from '@alga-psa/types';
import ClientQuickView from '../clients/ClientQuickView';
import InteractionsFeed from '../interactions/InteractionsFeed';
import { IInteraction } from '@alga-psa/types';
import { TagManager } from '@alga-psa/tags/components';
import { getClientById } from '@alga-psa/clients/actions';
import { updateContact, getContactClientChangeImpact, getContactsByClient } from '@alga-psa/clients/actions';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import type { IDocument } from '@alga-psa/types';
import { useAutomationIdAndRegister } from '@alga-psa/ui/ui-reflection/useAutomationIdAndRegister';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { ButtonComponent, ContainerComponent } from '@alga-psa/ui/ui-reflection/types';
import ContactAvatar from '@alga-psa/ui/components/ContactAvatar';
import { getContactAvatarUrlActionAsync } from '../../lib/usersHelpers';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

// Stable empty array reference to avoid infinite re-render loops
// when the `documents` prop is not passed (default `= []` creates a new ref each render).
const EMPTY_DOCUMENTS: IDocument[] = [];
const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ContactDetailsViewProps {
  id?: string; // Made optional to maintain backward compatibility
  initialContact: IContact;
  /** @deprecated Ignored. The client name and country come from a by-id lookup; the picker searches on the server. */
  clients?: IClient[];
  isInDrawer?: boolean;
  userId?: string;
  documents?: IDocument[];
  onDocumentCreated?: () => Promise<void>;
  quickView?: boolean;
  showDocuments?: boolean;
  showInteractions?: boolean;
  clientReadOnly?: boolean; // When true, prevents editing the client (e.g., when opened from a ticket)
  canUpdateContact?: boolean;
}

interface TableRowProps {
  label: string;
  value: string;
  onClick?: () => void;
}

const TableRow: React.FC<TableRowProps> = ({ label, value, onClick }) => (
  <tr>
    <td className="py-2 font-semibold">{label}:</td>
    <td className="py-2">
      {onClick ? (
        <button
          onClick={onClick}
          className="text-blue-600 hover:underline focus:outline-none"
        >
          {value}
        </button>
      ) : (
        value
      )}
    </td>
  </tr>
);

const ContactDetailsView: React.FC<ContactDetailsViewProps> = ({
  id = 'contact-details',
  initialContact,
  isInDrawer = false,
  userId,
  documents: initialDocuments = EMPTY_DOCUMENTS,
  onDocumentCreated,
  quickView = false,
  showDocuments = !quickView,
  showInteractions = !quickView,
  clientReadOnly = false,
  canUpdateContact: canUpdateContactProp,
}) => {
  const { t } = useTranslation('msp/contacts');
  const { canUpdate: canUpdateContact } = useContactUpdatePermission(canUpdateContactProp);
  const [contact, setContact] = useState<IContact>(initialContact);
  const [interactions, setInteractions] = useState<IInteraction[]>([]);
  const [documents, setDocuments] = useState<IDocument[]>(initialDocuments);
  const [error, setError] = useState<string | null>(null);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [managerName, setManagerName] = useState<string | null>(null);
  const [isEditingClient, setIsEditingClient] = useState(false);
  const [selectedClientId, setSelectedClientId] = useState<string | null>(contact.client_id || null);
  const [pendingClientChange, setPendingClientChange] = useState<{
    clientId: string | null;
    locationCount: number;
    groupNames: string[];
  } | null>(null);
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('all');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const { openDrawer, goBack } = useDrawer();
  const clientDrawer = useClientDrawer();
  // Name and phone default country of the contact's current client, loaded by id. The result is
  // keyed by client id, so a slow response for a previous client can never label the new one.
  const [contactClient, setContactClient] = useState<{ clientId: string; name: string | null; countryCode: string | null } | null>(null);
  useEffect(() => {
    const clientId = contact.client_id;
    if (!clientId) {
      setContactClient(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const client = await getClientById(clientId);
        if (cancelled) return;
        setContactClient({
          clientId,
          name: client?.client_name ?? null,
          countryCode: client?.location_country_code ?? null,
        });
      } catch (err) {
        if (!cancelled) {
          console.error('Error loading contact client:', err);
          setContactClient({ clientId, name: null, countryCode: null });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [contact.client_id]);
  const { renderDocuments } = useDocumentsCrossFeature();

  useEffect(() => {
    const fetchData = async () => {
      try {
        setError(null);
        
        // Fetch contact avatar URL
        if (userId && contact.tenant) {
          const contactAvatarUrl = await getContactAvatarUrlActionAsync(contact.contact_name_id, contact.tenant);
          setAvatarUrl(contactAvatarUrl);
        }
      } catch (err) {
        console.error('Error fetching tags:', err);
        if (err instanceof Error) {
          if (err.message.includes('SYSTEM_ERROR:')) {
            setError(t('contactDetailsView.errors.loadTagsSystem', {
              defaultValue: 'An unexpected error occurred while loading tags. Please try again or contact support.'
            }));
          } else {
            setError(t('contactDetailsView.errors.loadTagsFailed', {
              defaultValue: 'Failed to load tags. Please try refreshing the page.'
            }));
          }
        } else {
          setError(t('contactDetailsView.errors.unexpected', {
            defaultValue: 'An unexpected error occurred. Please try again.'
          }));
        }
      }
    };
    fetchData();
  }, [contact.contact_name_id, contact.tenant, userId, t]);

  // Update documents when initialDocuments changes
  useEffect(() => {
    setDocuments(initialDocuments);
  }, [initialDocuments]);
  
  const router = useRouter();

  // Function to refresh documents when new ones are created
  const handleDocumentCreated = useCallback(async () => {
    if (onDocumentCreated) {
      await onDocumentCreated();
    } else {
      router.refresh();
    }
  }, [onDocumentCreated, router]);

  const formatDateForDisplay = (dateString: string | null | undefined): string => {
    if (!dateString) return t('contactDetailsView.empty.notSet', { defaultValue: 'Not set' });
    const date = new Date(dateString);
    return date.toLocaleDateString();
  };

  const getPhoneTypeLabel = (phone: IContact['phone_numbers'][number]): string => {
    if (phone.custom_type) {
      return phone.custom_type;
    }

    if (phone.canonical_type) {
      return t(`contactDetailsView.phoneTypes.${phone.canonical_type}`, {
        defaultValue: phone.canonical_type.charAt(0).toUpperCase() + phone.canonical_type.slice(1)
      });
    }

    return t('contactDetailsView.phoneTypes.other', { defaultValue: 'Other' });
  };

  const getEmailTypeLabel = ({
    canonical_type,
    custom_type,
  }: {
    canonical_type?: IContact['primary_email_canonical_type'] | null;
    custom_type?: string | null;
  }): string => {
    if (custom_type) {
      return custom_type;
    }

    if (canonical_type) {
      return t(`contactEmailAddressesEditor.emailTypes.${canonical_type}`, {
        defaultValue: canonical_type.charAt(0).toUpperCase() + canonical_type.slice(1),
      });
    }

    return t('contactEmailAddressesEditor.emailTypes.other', { defaultValue: 'Other' });
  };

  const handleEditContact = () => {
    if (!canUpdateContact) return;
    openDrawer(
      <ContactDetailsEdit
        id={`${id}-edit`}
        initialContact={contact}
        isInDrawer={true}
        onSave={(updatedContact) => {
          setContact(updatedContact);
          openDrawer(
            <ContactDetailsView 
              id={id}
              initialContact={updatedContact} 
              isInDrawer={true}
              userId={userId}
              documents={documents}
              onDocumentCreated={onDocumentCreated}
              canUpdateContact={canUpdateContactProp}
            />
          );
        }}
        onCancel={() => openDrawer(
          <ContactDetailsView 
            id={id}
            initialContact={contact} 
            isInDrawer={true}
            userId={userId}
            documents={documents}
            onDocumentCreated={onDocumentCreated}
            canUpdateContact={canUpdateContactProp}
          />
        )}
      />
    );
  };


  useEffect(() => {
    let cancelled = false;
    if (!contact.manager_contact_id || !contact.client_id) {
      setManagerName(null);
      return;
    }
    (async () => {
      try {
        const rows = await getContactsByClient(contact.client_id as string, 'all');
        if (cancelled || !Array.isArray(rows)) return;
        setManagerName(rows.find((row) => row.contact_name_id === contact.manager_contact_id)?.full_name ?? null);
      } catch (err) {
        if (!cancelled) setManagerName(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [contact.manager_contact_id, contact.client_id]);

  const getClientName = (clientId: string) =>
    contactClient?.clientId === clientId && contactClient.name
      ? contactClient.name
      : t('contactDetailsView.empty.unknownClient', { defaultValue: 'Unknown client' });

  const handleClientClick = async () => {
    if (contact.client_id) {
      if (clientDrawer) {
        clientDrawer.openClientDrawer(contact.client_id);
        return;
      }
      try {
        setError(null);
        const client = await getClientById(contact.client_id);
        if (client) {
          openDrawer(
            <ClientQuickView
              id={`${id}-client-details`}
              client={client}
              isInDrawer={true}
              quickView={true}
            />
          );
        } else {
          setError(t('contactDetailsView.errors.clientNotFound', {
            defaultValue: 'Client not found. The client may have been deleted.'
          }));
        }
      } catch (err) {
        console.error('Error fetching client details:', err);
        if (err instanceof Error) {
          if (err.message.includes('SYSTEM_ERROR:')) {
            setError(t('contactDetailsView.errors.loadClientSystem', {
              defaultValue: 'An unexpected error occurred while loading client details. Please try again or contact support.'
            }));
          } else if (err.message.includes('FOREIGN_KEY_ERROR:')) {
            setError(t('contactDetailsView.errors.clientMissing', {
              defaultValue: 'The client no longer exists in the system.'
            }));
          } else {
            setError(t('contactDetailsView.errors.loadClientFailed', {
              defaultValue: 'Failed to load client details. Please try again.'
            }));
          }
        } else {
          setError(t('contactDetailsView.errors.unexpected', {
            defaultValue: 'An unexpected error occurred. Please try again.'
          }));
        }
      }
    }
  };

  const handleInteractionAdded = (newInteraction: IInteraction) => {
    setInteractions(prevInteractions => {
      const updatedInteractions = [newInteraction, ...prevInteractions];
      return updatedInteractions.filter((interaction, index, self) =>
        index === self.findIndex((t) => t.interaction_id === interaction.interaction_id)
      );
    });
  };

  const handleClientChange = async (clientId: string | null) => {
    if (!canUpdateContact) return;
    // The save ignores an empty client, so only a move to another client removes anything.
    if (clientId && clientId !== contact.client_id) {
      try {
        const impact = await getContactClientChangeImpact(contact.contact_name_id);
        if (impact.locationCount > 0 || impact.groups.length > 0) {
          setPendingClientChange({ clientId, locationCount: impact.locationCount, groupNames: impact.groups.map((group) => group.name) });
          return;
        }
      } catch (impactError) {
        console.error('Failed to read what a client change removes:', impactError);
      }
    }
    await saveClientChange(clientId);
  };

  const saveClientChange = async (clientId: string | null) => {
    try {
      setError(null);
      setSelectedClientId(clientId);

      const updatedContact = await updateContact({
        ...contact,
        client_id: clientId || ''
      });
      if (isReturnedActionError(updatedContact)) {
        setError(getErrorMessage(updatedContact));
        setSelectedClientId(contact.client_id || null);
        return;
      }
      
      setContact(updatedContact);
      setIsEditingClient(false);
    } catch (err) {
      console.error('Error updating client:', err);
      setError(t('contactDetailsView.errors.updateClientFailed', {
        defaultValue: 'Failed to update client. Please try again.'
      }));
      // Revert the selection on error
      setSelectedClientId(contact.client_id || null);
    }
  };
  
  return (
    <ReflectionContainer
      id={id}
      label={t('contactDetailsView.title', {
        defaultValue: 'Contact details - {{name}}',
        name: contact.full_name
      })}
    >
      <ConfirmationDialog
        id={`${id}-client-change-confirm`}
        isOpen={pendingClientChange !== null}
        onClose={() => setPendingClientChange(null)}
        onConfirm={async () => {
          const pending = pendingClientChange;
          setPendingClientChange(null);
          if (pending) await saveClientChange(pending.clientId);
        }}
        title={t('contactLocations.clientChange.title', { defaultValue: 'Change client?' })}
        message={(
          <ClientChangeImpactMessage
            locationCount={pendingClientChange?.locationCount ?? 0}
            groupNames={pendingClientChange?.groupNames ?? []}
          />
        )}
        confirmLabel={t('contactLocations.clientChange.confirm', { defaultValue: 'Change client' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
      />
      <div className="p-6 bg-[rgb(var(--color-card))] shadow rounded-lg">
        {error && (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="mb-6">
          <div className="flex justify-between items-center mb-4">
            <div className="flex items-center">
              {(!quickView || isInDrawer) && (
                <BackNav id={`${id}-back-button`} onBack={goBack} backTo="previous" className="mr-3" />
              )}
              {/* Contact Avatar */}
              {userId && (
                <div className="mr-4">
                  <ContactAvatar
                    contactId={contact.contact_name_id}
                    contactName={contact.full_name}
                    avatarUrl={avatarUrl}
                    size="lg"
                  />
                </div>
              )}
              <h2 className="text-2xl font-semibold">{contact.full_name}</h2>
              {contact.contact_kind === 'shared_mailbox' && <Badge variant="default-muted">{t('contactsPage.sharedMailbox')}</Badge>}
            </div>
            <div className="flex items-center space-x-2">
              {isInDrawer && (
                <Button
                  id={`${id}-go-to-contact-button`}
                  onClick={() => window.open(`/msp/contacts/${contact.contact_name_id}`, '_blank')}
                  variant="soft"
                  size="sm"
                  className="gap-1.5 whitespace-nowrap"
                >
                  <ExternalLink className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {t('contactDetailsView.actions.goToContact', { defaultValue: 'Go to contact' })}
                </Button>
              )}
              {!isInDrawer && canUpdateContact && (
                <Button
                  id={`${id}-edit-button`}
                  variant="default"
                  size="sm"
                  onClick={handleEditContact}
                  className="gap-1.5 whitespace-nowrap"
                >
                  <Pencil className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {t('common.actions.edit', { defaultValue: 'Edit' })}
                </Button>
              )}
            </div>
          </div>
        </div>
        <table className="min-w-full">
          <tbody>
            <TableRow label={t('contactDetailsView.fields.fullName', { defaultValue: 'Full name' })} value={contact.full_name} />
            <tr>
              <td className="py-2 font-semibold align-top">
                {t('contactDetailsView.fields.emailAddresses', { defaultValue: 'Email addresses:' })}
              </td>
              <td className="py-2">
                {!contact.email ? (
                  t('common.states.na', { defaultValue: 'N/A' })
                ) : (
                  <div className="space-y-2">
                    <div className="rounded-md border border-[rgb(var(--color-border-200))] px-3 py-2">
                      <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">{contact.email}</div>
                      <div className="text-xs text-[rgb(var(--color-text-500))]">
                        {getEmailTypeLabel({
                          canonical_type: contact.primary_email_canonical_type,
                          custom_type: contact.primary_email_type,
                        })}
                        {' • '}{t('contactDetailsView.fields.defaultEmail', { defaultValue: 'Default' })}
                      </div>
                    </div>
                    {(contact.additional_email_addresses ?? []).map((emailAddress) => (
                      <div
                        key={emailAddress.contact_additional_email_address_id}
                        className="rounded-md border border-[rgb(var(--color-border-200))] px-3 py-2"
                      >
                        <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">{emailAddress.email_address}</div>
                        <div className="text-xs text-[rgb(var(--color-text-500))]">
                          {getEmailTypeLabel(emailAddress)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </td>
            </tr>
            <tr>
              <td className="py-2 font-semibold align-top">{t('contactDetailsView.fields.phone', { defaultValue: 'Phone:' })}</td>
              <td className="py-2">
                {contact.phone_numbers.length === 0 ? (
                  t('common.states.na', { defaultValue: 'N/A' })
                ) : (
                  <div className="space-y-2">
                    {contact.phone_numbers.map((phone) => (
                      <div key={phone.contact_phone_number_id} className="rounded-md border border-[rgb(var(--color-border-200))] px-3 py-2">
                        <div className="text-sm font-medium text-[rgb(var(--color-text-900))]"><PhoneText value={phone.phone_number} extension={phone.extension} defaultCountry={contactClient?.clientId === contact.client_id ? contactClient?.countryCode : undefined} /></div>
                        <div className="text-xs text-[rgb(var(--color-text-500))]">
                          {getPhoneTypeLabel(phone)}
                          {phone.is_default ? ` • ${t('contactDetailsView.fields.defaultPhone', { defaultValue: 'Default' })}` : ''}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </td>
            </tr>
            <tr>
              <td className="py-2 font-semibold">{t('contactDetailsView.fields.client', { defaultValue: 'Client:' })}</td>
              <td className="py-2">
                {isEditingClient && canUpdateContact ? (
                  <div className="flex-1">
                    <ClientPicker
                      id="contact-client-picker"
                      onSelect={handleClientChange}
                      selectedClientId={selectedClientId}
                      filterState={filterState}
                      onFilterStateChange={setFilterState}
                      clientTypeFilter={clientTypeFilter}
                      onClientTypeFilterChange={setClientTypeFilter}
                      fitContent={false}
                    />
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    {contact.client_id ? (
                      <button
                        onClick={handleClientClick}
                        className="text-blue-600 hover:underline focus:outline-none"
                      >
                        {getClientName(contact.client_id)}
                      </button>
                    ) : (
                      <span className="text-[rgb(var(--color-text-500))] italic">{t('contactDetailsView.fields.noClientAssigned', { defaultValue: 'No client assigned' })}</span>
                    )}
                    {!clientReadOnly && canUpdateContact && (
                      <Button
                        id="edit-client-btn"
                        variant="ghost"
                        size="sm"
                        onClick={() => setIsEditingClient(true)}
                        className="p-1 ml-2"
                      >
                        <Pen className="h-3 w-3 text-[rgb(var(--color-text-600))]" />
                      </Button>
                    )}
                  </div>
                )}
              </td>
            </tr>
            <TableRow label={t('contactDetailsView.fields.reportsTo', { defaultValue: 'Reports to' })} value={contact.manager_contact_id ? (managerName ?? '…') : t('contactDetailsView.empty.noManager', { defaultValue: 'No manager' })} />
            <tr>
              <td className="py-2 font-semibold align-top">
                {t('contactLocations.locations', { defaultValue: 'Locations' })}
              </td>
              <td className="py-2">
                {(contact.locations ?? []).length > 0 ? (
                  <div className="space-y-0.5">
                    {(contact.locations ?? []).map((location) => (
                      <div key={location.location_id} className="text-sm">
                        {location.location_name || location.address_line1 || '—'}
                        {location.is_primary ? ` • ${t('contactLocations.primary', { defaultValue: 'Primary' })}` : ''}
                        {location.is_active === false ? ` • ${t('contactLocations.inactiveMarker', { defaultValue: '(inactive)' })}` : ''}
                      </div>
                    ))}
                  </div>
                ) : contact.work_arrangement === 'remote' ? (
                  <span className="text-sm">{t('contactLocations.arrangement.remote', { defaultValue: 'Remote' })}</span>
                ) : (
                  <span className="text-sm text-[rgb(var(--color-text-500))]">{t('contactLocations.none', { defaultValue: 'No locations' })}</span>
                )}
              </td>
            </tr>
            <TableRow label={t('contactDetailsView.fields.role', { defaultValue: 'Role' })} value={contact.role || t('contactDetailsView.empty.notSet', { defaultValue: 'Not set' })} />
            <TableRow label={t('contactDetailsView.fields.status', { defaultValue: 'Status' })} value={contact.is_inactive ? t('contactDetailsView.status.inactive', { defaultValue: 'Inactive' }) : t('contactDetailsView.status.active', { defaultValue: 'Active' })} />
            <TableRow label={t('contactDetailsView.fields.createdAt', { defaultValue: 'Created at' })} value={new Date(contact.created_at).toLocaleString()} />
            <TableRow label={t('contactDetailsView.fields.updatedAt', { defaultValue: 'Updated at' })} value={new Date(contact.updated_at).toLocaleString()} />
            {contact.notes && (
              <tr>
                <td className="py-2 font-semibold align-top">{t('contactDetailsView.fields.notes', { defaultValue: 'Notes:' })}</td>
                <td className="py-2 whitespace-pre-wrap">{contact.notes}</td>
              </tr>
            )}
            <tr>
              <td className="py-2 font-semibold">{t('contactDetailsView.fields.tags', { defaultValue: 'Tags:' })}</td>
              <td className="py-2">
                <TagManager
                  id={`${id}-tags`}
                  entityId={contact.contact_name_id}
                  entityType="contact"
                  initialTags={contact.tags || []}
                  useInlineInput={isInDrawer}
                />
              </td>
            </tr>
          </tbody>
        </table>

        {showDocuments && userId && (
          <div className="mt-6">
            <h2 className="text-lg font-semibold mb-4">{t('contactDetailsView.sections.documents', { defaultValue: 'Documents' })}</h2>
            {renderDocuments({
              id: `${id}-documents`,
              documents,
              userId,
              entityId: contact.contact_name_id,
              entityType: 'contact',
              onDocumentCreated: handleDocumentCreated,
              isInDrawer,
            })}
          </div>
        )}

        {showInteractions && (
          <div className="mt-6">
            <InteractionsFeed 
              id={`${id}-interactions`}
              entityId={contact.contact_name_id} 
              entityType="contact"
              clientId={contact.client_id!}
              interactions={interactions}
              setInteractions={setInteractions}
            />
          </div>
        )}
      </div>
    </ReflectionContainer>
  );
};

export default ContactDetailsView;
