'use client';

import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClientQuickViewContactOption, ClientLocationMutation, DeletionValidationResult, IClient, IClientLocation, IClientWithLocation, IContact, ISlaPolicy, ITag } from '@alga-psa/types';
import { canChangeClientLogo, isClientQuickViewFieldHidden, isClientTagFieldHidden } from '@alga-psa/authorization/clientFieldRedaction';
import { isTagActionError } from '@alga-psa/tags/actions/tagActionErrors';
import { getAllUsersBasicAsync } from '../../lib/usersHelpers';
import { IUser } from '@shared/interfaces/user.interfaces';
import {
  deleteClient,
  deleteClientLogo,
  markClientActiveWithContacts,
  markClientInactiveWithContacts,
  recropClientLogo,
  uploadClientLogo,
  validateClientDeletion,
} from '@alga-psa/clients/actions/clientActions';
import { getContactsByClient } from '@alga-psa/clients/actions/queryActions';
import {
  addClientInboundEmailDomain,
  listClientInboundEmailDomains,
  removeClientInboundEmailDomain,
  setClientInboundEmailDomainAutoCreateContacts,
} from '@alga-psa/clients/actions/clientInboundEmailDomainActions';
import {
  addClientNameAlias,
  listClientNameAliases,
  removeClientNameAlias,
} from '@alga-psa/clients/actions/clientNameAliasActions';
import { listInboundTicketDestinationOptions } from '@alga-psa/clients/actions/inboundTicketDestinationActions';
import { startClientEntraSync } from '@alga-psa/clients/actions/entraClientSyncActions';
import { useClientCrossFeature } from '../../context/ClientCrossFeatureContext';
import { handleError, useDrawer, DeleteEntityDialog } from '@alga-psa/ui';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import EntityImageUpload from '@alga-psa/ui/components/EntityImageUpload';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import Spinner from '@alga-psa/ui/components/Spinner';
import { usePageSaveShortcut, usePanelSubmitShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import { ForceModalContext, useInsideDrawer } from '@alga-psa/ui/components/ModalityContext';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import { useRouter } from 'next/navigation';
import { AlertCircle, ExternalLink, RefreshCw, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import ClientLocations from './ClientLocations';
import {
  formatEntraRunStatusLabel,
  isTerminalEntraRunStatus,
  resolveEntraClientSyncStartState,
  shouldShowEntraSyncAction,
} from './clientDetailsEntraSyncAction';
import { useEntraSyncPermission } from './useEntraSyncPermission';
import { ClientDetailsTabContent } from './ClientDetailsTabContent';
import { clientDependencyLabel } from './clientDependencyLabel';
import { clientWebsiteFieldsForSave } from '../../lib/clientWebsiteUpdate';
import { DrawerHeader } from '@alga-psa/ui/components/Drawer';

// Loaded on first open of the tab, so the drawer keeps its small bundle.
const ClientContactGroupsTab = lazy(() => import('./contact-groups/ClientContactGroupsTab'));

function isClientActionError(value: unknown): value is ActionMessageError | ActionPermissionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

const CLIENT_QUICK_VIEW_NON_PATCH_FIELDS = new Set([
  'client_id', 'tenant', 'created_at', 'updated_at', 'account_manager_full_name',
  'logoUrl', 'logoWideUrl', 'location_email', 'location_phone', 'location_phone_extension',
  'location_country_code', 'location_address', 'quickViewAccess',
]);

function changedClientFields(saved: IClient, edited: IClient): Partial<Omit<IClient, 'account_manager_full_name'>> {
  const patch: Partial<Omit<IClient, 'account_manager_full_name'>> = {};
  for (const [field, value] of Object.entries(edited)) {
    if (CLIENT_QUICK_VIEW_NON_PATCH_FIELDS.has(field)) continue;
    if (JSON.stringify(value) === JSON.stringify((saved as Record<string, unknown>)[field])) continue;
    (patch as Record<string, unknown>)[field] = value;
  }
  return patch;
}

interface ClientQuickViewProps {
  clientId?: string;
  client?: IClient;
  id?: string;
  isInDrawer?: boolean;
  quickView?: boolean;
  /** Source project for rechecking project authorization on each load and save. */
  sourceProjectId?: string;
  onClose?: () => void;
  /**
   * Opens a sub-panel on mount. 'locations' opens the manage-locations dialog,
   * so callers deep-linking to locations keep that intent when the client is
   * shown in a drawer instead of navigating to ?panel=locations.
   */
  initialPanel?: 'locations';
}

export const ClientQuickView: React.FC<ClientQuickViewProps> = (props) => {
  const clientId = props.clientId ?? props.client?.client_id;
  return <ClientQuickViewContent key={JSON.stringify([clientId, props.sourceProjectId])} {...props} />;
};

function ClientQuickViewContent({
  clientId,
  client: initialClient,
  id = 'client-quick-view',
  isInDrawer = true,
  onClose,
  initialPanel,
  sourceProjectId,
}: ClientQuickViewProps) {
  const { t } = useTranslation('msp/clients');
  const router = useRouter();
  const drawer = useDrawer();
  const {
    renderQuickAddTicket,
    renderSurveySummaryCard,
    getSlaPolicies,
    loadClientQuickView,
    loadClientQuickViewContacts,
    loadClientQuickViewTags,
    updateClientQuickView,
    loadClientQuickViewLocations,
    updateClientQuickViewLocation,
    mutateClientQuickViewLocation,
  } = useClientCrossFeature();
  const resolvedClientId = clientId ?? initialClient?.client_id;
  // A caller supplied picker row is never client detail. Always hydrate by ID
  // through the server-authorized quick-view action before rendering controls.
  const [client, setClient] = useState<IClientWithLocation | IClient | null>(null);
  const savedClientRef = useRef<IClient | null>(null);
  const [editedClient, setEditedClient] = useState<IClient | null>(null);
  const access = editedClient?.quickViewAccess;
  const canReadTags = Boolean(access && !isClientTagFieldHidden(access.redactedFields));
  const [loading, setLoading] = useState(Boolean(resolvedClientId));
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [internalUsers, setInternalUsers] = useState<IUser[]>([]);
  const [isLoadingUsers, setIsLoadingUsers] = useState(false);
  const [defaultContactOptions, setDefaultContactOptions] = useState<ClientQuickViewContactOption[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [slaPolicies, setSlaPolicies] = useState<ISlaPolicy[]>([]);
  const [isLoadingSlaPolicies, setIsLoadingSlaPolicies] = useState(false);
  const [tags, setTags] = useState<ITag[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [isQuickAddTicketOpen, setIsQuickAddTicketOpen] = useState(false);
  const [isLocationsDialogOpen, setIsLocationsDialogOpen] = useState(initialPanel === 'locations');
  const [locationsRefreshKey, setLocationsRefreshKey] = useState(0);
  const loadAuthorizedQuickViewLocations = useCallback(async () => {
    if (!editedClient?.client_id || !loadClientQuickViewLocations) {
      throw new Error('Secure client location actions are unavailable');
    }
    return loadClientQuickViewLocations(editedClient.client_id, sourceProjectId);
  }, [editedClient?.client_id, loadClientQuickViewLocations, sourceProjectId]);
  const updateAuthorizedQuickViewLocation = useCallback((
    locationId: string,
    patch: Partial<Omit<IClientLocation, 'location_id' | 'tenant' | 'client_id' | 'created_at'>>,
  ) => {
    if (!editedClient?.client_id || !updateClientQuickViewLocation) {
      throw new Error('Secure client location actions are unavailable');
    }
    return updateClientQuickViewLocation(editedClient.client_id, locationId, patch, sourceProjectId);
  }, [editedClient?.client_id, sourceProjectId, updateClientQuickViewLocation]);
  const mutateAuthorizedQuickViewLocation = useCallback((mutation: ClientLocationMutation) => {
    if (!editedClient?.client_id || !mutateClientQuickViewLocation) {
      throw new Error('Secure client location actions are unavailable');
    }
    return mutateClientQuickViewLocation(editedClient.client_id, mutation, sourceProjectId);
  }, [editedClient?.client_id, mutateClientQuickViewLocation, sourceProjectId]);
  const [activeTab, setActiveTab] = useState('details');
  // The default group shows on both tabs; a change on one makes the other read again.
  const [contactGroupsRevision, setContactGroupsRevision] = useState(0);
  const handleContactGroupsChanged = () => setContactGroupsRevision((prev) => prev + 1);
  const [inboundEmailDomains, setInboundEmailDomains] = useState<Array<{ id: string; domain: string; auto_create_contacts: boolean }>>([]);
  const [inboundDomainDraft, setInboundDomainDraft] = useState('');
  const [isInboundDomainBusy, setIsInboundDomainBusy] = useState(false);
  const [inboundDestinations, setInboundDestinations] = useState<any[]>([]);
  const inboundDestinationOptions = useMemo(
    () => inboundDestinations.map((row) => ({
      value: row.id as string,
      label: row.is_active
        ? `${row.display_name} (${row.short_name})`
        : t('clientDetails.inboundDestinationInactive', {
            name: row.display_name,
            shortName: row.short_name,
            defaultValue: '{{name}} ({{shortName}}) [inactive]',
          }),
    })),
    [inboundDestinations, t]
  );
  const [isInboundDestinationOptionsLoading, setIsInboundDestinationOptionsLoading] = useState(false);
  const [clientNameAliases, setClientNameAliases] = useState<Array<{ id: string; alias: string }>>([]);
  const [aliasDraft, setAliasDraft] = useState('');
  const [isAliasBusy, setIsAliasBusy] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const [isDeactivateDialogOpen, setIsDeactivateDialogOpen] = useState(false);
  const [isReactivateDialogOpen, setIsReactivateDialogOpen] = useState(false);
  const [activeContactsToDeactivate, setActiveContactsToDeactivate] = useState<IContact[]>([]);
  const [inactiveContactsToReactivate, setInactiveContactsToReactivate] = useState<IContact[]>([]);
  const [isSyncingEntra, setIsSyncingEntra] = useState(false);
  const [entraSyncRunId, setEntraSyncRunId] = useState<string | null>(null);
  const [entraSyncStatus, setEntraSyncStatus] = useState<string | null>(null);
  const entraClientSyncFlag = useFeatureFlag('entra-integration-client-sync-action', {
    defaultValue: false,
  });
  const isEEAvailable = process.env.NEXT_PUBLIC_EDITION === 'enterprise';
  const entraSyncPermission = useEntraSyncPermission();
  const showEntraSyncAction = shouldShowEntraSyncAction(
    isEEAvailable ? 'enterprise' : process.env.NEXT_PUBLIC_EDITION,
    entraClientSyncFlag.enabled,
    editedClient,
    entraSyncPermission.canManage
  );

  useEffect(() => {
    if (!resolvedClientId) return;

    let cancelled = false;
    const fetchClient = async () => {
      setLoading(true);
      setError(null);
      try {
        if (!loadClientQuickView) throw new Error('Secure client quick-view actions are unavailable');
        const data = await loadClientQuickView(resolvedClientId, sourceProjectId);
        if (cancelled) return;
        if (!data || data.client_id !== resolvedClientId) {
          setError(t('clientQuickView.notFound', { defaultValue: 'Client not found' }));
        } else {
          setClient(data);
          savedClientRef.current = data;
          setEditedClient(data);
        }
      } catch (err) {
        if (cancelled) return;
        console.error('Error fetching client for quick view:', err);
        setError(t('clientQuickView.loadError', { defaultValue: 'Failed to load client details' }));
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void fetchClient();
    return () => {
      cancelled = true;
    };
  }, [resolvedClientId, loadClientQuickView, sourceProjectId, t]);

  useEffect(() => {
    setDefaultContactOptions([]);
    if (!editedClient?.client_id || !loadClientQuickViewContacts) return;
    let cancelled = false;
    (async () => {
      try {
        const contacts = await loadClientQuickViewContacts(editedClient.client_id, sourceProjectId);
        if (!cancelled) setDefaultContactOptions(contacts);
      } catch (err) {
        if (cancelled) return;
        console.error('Failed to load client contacts:', err);
        toast.error('Failed to load client contacts');
      }
    })();
    return () => { cancelled = true; };
  }, [client, editedClient?.client_id, loadClientQuickViewContacts, sourceProjectId]);

  useEffect(() => {
    const fetchAllUsers = async () => {
      if (internalUsers.length > 0) return;
      setIsLoadingUsers(true);
      try {
        const users = await getAllUsersBasicAsync();
        setInternalUsers(users);
      } catch (err) {
        console.error('Error fetching MSP users:', err);
      } finally {
        setIsLoadingUsers(false);
      }
    };
    void fetchAllUsers();
  }, [internalUsers.length]);

  useEffect(() => {
    setTags([]);
    if (!editedClient?.client_id || !canReadTags || !loadClientQuickViewTags) return;
    let cancelled = false;
    (async () => {
      try {
        const clientTags = await loadClientQuickViewTags(editedClient.client_id, sourceProjectId);
        if (isTagActionError(clientTags)) {
          console.error('Error fetching tags:', clientTags);
          return;
        }
        if (!cancelled) {
          setTags(clientTags);
        }
      } catch (err) {
        console.error('Error fetching tags:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, editedClient?.client_id, canReadTags, loadClientQuickViewTags, sourceProjectId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (slaPolicies.length > 0) return;
      setIsLoadingSlaPolicies(true);
      try {
        const policies = await getSlaPolicies();
        if (!cancelled) {
          setSlaPolicies(policies);
        }
      } catch (err) {
        console.error('Error fetching SLA policies:', err);
      } finally {
        if (!cancelled) {
          setIsLoadingSlaPolicies(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getSlaPolicies, slaPolicies.length]);

  useEffect(() => {
    if (!editedClient?.client_id) return;
    let cancelled = false;
    (async () => {
      try {
        const rows = await listClientInboundEmailDomains(editedClient.client_id);
        if (!cancelled) {
          if (isClientActionError(rows)) {
            toast.error(getErrorMessage(rows));
            return;
          }
          setInboundEmailDomains((rows ?? []).map((r: any) => ({ id: r.id, domain: r.domain, auto_create_contacts: Boolean(r.auto_create_contacts) })));
        }
      } catch (err) {
        console.error('Failed to load inbound email domains:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editedClient?.client_id]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setIsInboundDestinationOptionsLoading(true);
      try {
        const rows = await listInboundTicketDestinationOptions();
        if (cancelled) return;
        if (isClientActionError(rows)) {
          toast.error(getErrorMessage(rows));
          setInboundDestinations([]);
          return;
        }
        setInboundDestinations(rows ?? []);
      } catch (err) {
        if (!cancelled) {
          console.error('Failed to load inbound ticket destination options:', err);
          setInboundDestinations([]);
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
  }, []);

  useEffect(() => {
    if (!editedClient?.client_id) return;
    let cancelled = false;
    (async () => {
      try {
        const rows = await listClientNameAliases(editedClient.client_id);
        if (!cancelled) {
          if (isClientActionError(rows)) {
            toast.error(getErrorMessage(rows));
            return;
          }
          setClientNameAliases((rows ?? []).map((r: any) => ({ id: r.id, alias: r.alias })));
        }
      } catch (err) {
        console.error('Failed to load client name aliases:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editedClient?.client_id]);

  const updateUnsavedState = useCallback((nextClient: IClient) => {
    setHasUnsavedChanges(JSON.stringify(nextClient) !== JSON.stringify(client));
  }, [client]);

  const setClientInactiveState = useCallback((isInactive: boolean) => {
    setClient((prev) => {
      if (!prev) return prev;
      const updatedClient = { ...prev, is_inactive: isInactive };
      savedClientRef.current = updatedClient;
      return updatedClient;
    });
    setEditedClient((prev) => prev ? { ...prev, is_inactive: isInactive } : prev);
    setHasUnsavedChanges(false);
  }, []);

  const refreshClientData = useCallback(async () => {
    if (!client?.client_id) return;

    try {
      if (!loadClientQuickView) throw new Error('Secure client quick-view actions are unavailable');
      const latestClientData = await loadClientQuickView(client.client_id, sourceProjectId);
      if (!latestClientData || latestClientData.client_id !== client.client_id) throw new Error('Client not found');
      setClient(latestClientData);
      savedClientRef.current = latestClientData;
      setEditedClient(latestClientData);
      setHasUnsavedChanges(false);
      setLocationsRefreshKey((key) => key + 1);
      setError(null);
    } catch (err) {
      console.error('Error refreshing client data:', err);
      setClient(null);
      savedClientRef.current = null;
      setEditedClient(null);
      setHasUnsavedChanges(false);
      setError(t('clientQuickView.loadError', { defaultValue: 'Failed to load client details' }));
    }
  }, [client?.client_id, loadClientQuickView, sourceProjectId, t]);

  const fetchEntraSyncRunStatus = useCallback(async (runId: string): Promise<string | null> => {
    const response = await fetch(`/api/integrations/entra/sync/runs/${encodeURIComponent(runId)}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) {
      return null;
    }
    const payload = await response.json() as { status?: string | null };
    return payload.status ?? null;
  }, []);

  useEffect(() => {
    if (!entraSyncRunId) return;

    let cancelled = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        const nextStatus = await fetchEntraSyncRunStatus(entraSyncRunId);
        if (cancelled || !nextStatus) return;
        setEntraSyncStatus(formatEntraRunStatusLabel(nextStatus, t));
        if (isTerminalEntraRunStatus(nextStatus)) {
          setEntraSyncRunId(null);
          await refreshClientData();
          return;
        }
      } catch {
        if (!cancelled) {
          setEntraSyncStatus(t('clientDetails.entraSyncStatusUnknown', { defaultValue: 'Sync status unavailable' }));
        }
      }

      if (!cancelled) {
        timeoutId = setTimeout(poll, 5000);
      }
    };

    timeoutId = setTimeout(poll, 3000);
    return () => {
      cancelled = true;
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [entraSyncRunId, fetchEntraSyncRunStatus, refreshClientData, t]);

  const handleDeactivateClient = useCallback(async (deactivateContacts: boolean) => {
    if (!editedClient?.client_id) return;
    try {
      const result = await markClientInactiveWithContacts(editedClient.client_id, deactivateContacts);
      if (!result.success) {
        handleError(new Error(result.message || t('clientsPage.deactivateFailed', { defaultValue: 'Failed to deactivate client' })));
        setIsDeactivateDialogOpen(false);
        return;
      }

      setClientInactiveState(true);
      toast.success(deactivateContacts && result.contactsDeactivated > 0
        ? t('clientDetails.deactivateWithContactsSuccess', {
            defaultValue: 'Client and {{count}} contacts have been deactivated successfully.',
            count: result.contactsDeactivated,
          })
        : t('clientDetails.inactiveSuccess', {
            defaultValue: 'Client has been marked as inactive successfully.',
          }));
      setIsDeactivateDialogOpen(false);
      router.refresh();
    } catch (err) {
      handleError(err, t('clientDetails.deactivateError', {
        defaultValue: 'An error occurred while deactivating the client. Please try again.',
      }));
    }
  }, [editedClient?.client_id, router, setClientInactiveState, t]);

  const handleReactivateClient = useCallback(async (reactivateContacts: boolean) => {
    if (!editedClient?.client_id) return;
    try {
      const result = await markClientActiveWithContacts(editedClient.client_id, reactivateContacts);
      if (!result.success) {
        handleError(new Error(result.message || t('clientsPage.reactivateFailed', { defaultValue: 'Failed to reactivate client' })));
        setIsReactivateDialogOpen(false);
        return;
      }

      setClientInactiveState(false);
      toast.success(reactivateContacts && result.contactsReactivated > 0
        ? t('clientDetails.reactivateWithContactsSuccess', {
            defaultValue: 'Client and {{count}} contacts have been reactivated successfully.',
            count: result.contactsReactivated,
          })
        : t('clientDetails.reactivateSuccess', {
            defaultValue: 'Client has been reactivated successfully.',
          }));
      setIsReactivateDialogOpen(false);
      router.refresh();
    } catch (err) {
      handleError(err, t('clientDetails.reactivateError', {
        defaultValue: 'An error occurred while reactivating the client. Please try again.',
      }));
    }
  }, [editedClient?.client_id, router, setClientInactiveState, t]);

  const handleDirectMarkInactive = useCallback(async () => {
    if (!editedClient?.client_id) return;
    try {
      const activeContacts = await getContactsByClient(editedClient.client_id, 'active');
      if (activeContacts.length > 0) {
        setActiveContactsToDeactivate(activeContacts);
        setIsDeactivateDialogOpen(true);
        return;
      }

      await handleDeactivateClient(false);
    } catch (err) {
      handleError(err, t('clientDetails.markInactiveError', {
        defaultValue: 'An error occurred while marking the client as inactive. Please try again.',
      }));
    }
  }, [editedClient?.client_id, handleDeactivateClient]);

  const handleDirectReactivate = useCallback(async () => {
    if (!editedClient?.client_id) return;
    try {
      const inactiveContacts = await getContactsByClient(editedClient.client_id, 'inactive');
      if (inactiveContacts.length > 0) {
        setInactiveContactsToReactivate(inactiveContacts);
        setIsReactivateDialogOpen(true);
        return;
      }

      await handleReactivateClient(false);
    } catch (err) {
      handleError(err, t('clientDetails.reactivateError', {
        defaultValue: 'An error occurred while reactivating the client. Please try again.',
      }));
    }
  }, [editedClient?.client_id, handleReactivateClient]);

  const handleFieldChange = useCallback((field: string, value: string | boolean | null) => {
    if (field === 'is_inactive') {
      void (value ? handleDirectMarkInactive() : handleDirectReactivate());
      return;
    }

    setEditedClient((prevClient) => {
      if (!prevClient) return prevClient;
      const updatedClient = JSON.parse(JSON.stringify(prevClient)) as IClient;

      if (field.startsWith('properties.') && field !== 'properties.account_manager_id') {
        const propertyField = field.split('.')[1];
        updatedClient.properties = updatedClient.properties || {};
        (updatedClient.properties as any)[propertyField] = value;
        if (propertyField === 'website' && typeof value === 'string') {
          updatedClient.url = value;
        }
      } else if (field === 'url') {
        updatedClient.url = value as string;
        updatedClient.properties = updatedClient.properties || {};
        (updatedClient.properties as any).website = value as string;
      } else {
        (updatedClient as any)[field] = value;
      }

      updateUnsavedState(updatedClient);
      return updatedClient;
    });
  }, [handleDirectMarkInactive, handleDirectReactivate, updateUnsavedState]);

  const setDefaultContact = useCallback((contactId: string, selectedName: string) => {
    setEditedClient((prevClient) => {
      if (!prevClient) return prevClient;
      const updatedClient = JSON.parse(JSON.stringify(prevClient)) as IClient;
      updatedClient.properties = updatedClient.properties || {};
      (updatedClient.properties as any).primary_contact_id = contactId;
      (updatedClient.properties as any).primary_contact_name = selectedName;
      updateUnsavedState(updatedClient);
      return updatedClient;
    });
  }, [updateUnsavedState]);

  const handleDefaultContactChange = useCallback((contactId: string) => {
    const selected = defaultContactOptions.find((contact) => contact.contact_name_id === contactId);
    if (selected || !contactId) setDefaultContact(contactId, selected?.full_name ?? '');
  }, [defaultContactOptions, setDefaultContact]);

  const handleQuickViewContactAdded = useCallback(async (contactId: string) => {
    if (!editedClient?.client_id || !loadClientQuickViewContacts) return;
    try {
      const options = await loadClientQuickViewContacts(editedClient.client_id, sourceProjectId);
      setDefaultContactOptions(options);
      const selected = options.find((option) => option.contact_name_id === contactId);
      if (selected) setDefaultContact(selected.contact_name_id, selected.full_name);
    } catch (error) {
      setDefaultContactOptions([]);
      handleError(error, 'The contact was created. Reopen the drawer to reload the contact list.');
    }
  }, [editedClient?.client_id, loadClientQuickViewContacts, setDefaultContact, sourceProjectId]);

  const editedClientRef = useRef(editedClient);
  editedClientRef.current = editedClient;
  const isSavingRef = useRef(isSaving);
  const clearClient = useCallback(() => {
    setClient(null);
    savedClientRef.current = null;
    setEditedClient(null);
    setHasUnsavedChanges(false);
    setError(t('clientQuickView.loadError', { defaultValue: 'Failed to load client details' }));
  }, [t]);

  const handleSave = useCallback(async () => {
    if (isSavingRef.current || !client?.client_id || !editedClientRef.current
      || editedClientRef.current.quickViewAccess?.canUpdate !== true) return;
    setHasAttemptedSubmit(true);

    const clientName = editedClientRef.current.client_name?.trim() || '';
    const clientNameIsRedacted = isClientQuickViewFieldHidden(
      editedClientRef.current.quickViewAccess?.redactedFields ?? [],
      'client_name',
    );
    if (!clientName && !clientNameIsRedacted) {
      setFieldErrors({ client_name: t('clientDetails.clientNameRequired', { defaultValue: 'Client name is required' }) });
      return;
    }

    setFieldErrors({});
    setSaveError(null);
    isSavingRef.current = true;
    setIsSaving(true);
    try {
      if (!savedClientRef.current) return;
      const dataToUpdate = changedClientFields(savedClientRef.current, editedClientRef.current);
      if (dataToUpdate.properties) {
        const properties = dataToUpdate.properties;
        dataToUpdate.properties = Object.fromEntries(Object.entries(properties).filter(([key, value]) =>
          key !== 'primary_contact_name' && JSON.stringify(value) !== JSON.stringify(savedClientRef.current?.properties?.[key]),
        ));
      }
      if (Object.prototype.hasOwnProperty.call(dataToUpdate, 'account_manager_id')) {
        dataToUpdate.account_manager_id = editedClientRef.current.account_manager_id === ''
          ? null
          : editedClientRef.current.account_manager_id;
      }
      const websiteFields = clientWebsiteFieldsForSave(editedClientRef.current, savedClientRef.current);
      if (!websiteFields.changed) {
        delete dataToUpdate.url;
        if (dataToUpdate.properties) delete dataToUpdate.properties.website;
      } else {
        dataToUpdate.url = websiteFields.url;
        dataToUpdate.properties = {
          ...(dataToUpdate.properties ?? {}),
          website: websiteFields.website,
        };
      }
      if (!updateClientQuickView) throw new Error('Secure client quick-view actions are unavailable');
      const updateResult = await updateClientQuickView(client.client_id, dataToUpdate, sourceProjectId);
      if (!updateResult || isActionPermissionError(updateResult)) {
        clearClient();
        return;
      }
      if (isActionMessageError(updateResult)) {
        setSaveError(getErrorMessage(updateResult));
        return;
      }
      if (updateResult.client_id !== client.client_id || !updateResult.quickViewAccess) {
        clearClient();
        return;
      }

      const updatedClient = updateResult;
      savedClientRef.current = updatedClient;
      setClient(updatedClient);
      setEditedClient(updatedClient);
      setHasUnsavedChanges(false);
      setHasAttemptedSubmit(false);
      setLocationsRefreshKey((key) => key + 1);
      toast.success(t('clientDetails.saveSuccess', { defaultValue: 'Client details saved successfully.' }));
    } catch (err) {
      console.error('Error saving client:', err);
      setSaveError(t('clientQuickView.saveRetry', { defaultValue: 'Could not save client details. Try saving again.' }));
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [client?.client_id, clearClient, updateClientQuickView, sourceProjectId, t]);

  // Quick views are drawer-hosted, where the panel scope suppresses page.save.
  const insideDrawer = useInsideDrawer();
  usePageSaveShortcut(handleSave, { enabled: !insideDrawer && hasUnsavedChanges && !isSaving });
  usePanelSubmitShortcut(handleSave, { enabled: insideDrawer && hasUnsavedChanges && !isSaving });

  const normalizeInboundDomain = useCallback((raw: string) => {
    const trimmed = (raw ?? '').trim().toLowerCase();
    return trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  }, []);

  const handleAddInboundDomain = useCallback(async () => {
    if (!editedClient?.client_id) return;
    const domain = normalizeInboundDomain(inboundDomainDraft);
    if (!domain) return;
    setIsInboundDomainBusy(true);
    try {
      const created = await addClientInboundEmailDomain(editedClient.client_id, domain);
      if (isClientActionError(created)) {
        toast.error(getErrorMessage(created));
        return;
      }
      setInboundEmailDomains((prev) => [...prev, { id: (created as any).id, domain: (created as any).domain, auto_create_contacts: false }]);
      setInboundDomainDraft('');
      toast.success(t('clientDetails.inboundDomainAdded'));
    } catch (err) {
      console.error('Failed to add inbound email domain:', err);
      toast.error(t('clientDetails.inboundDomainAddFailed'));
    } finally {
      setIsInboundDomainBusy(false);
    }
  }, [editedClient?.client_id, inboundDomainDraft, normalizeInboundDomain, t]);

  const handleToggleInboundDomainAutoCreate = useCallback(async (domainId: string, enabled: boolean) => {
    if (!editedClient?.client_id) return;
    const previous = inboundEmailDomains.find((d) => d.id === domainId)?.auto_create_contacts ?? false;
    setInboundEmailDomains((rows) => rows.map((d) => d.id === domainId ? { ...d, auto_create_contacts: enabled } : d));
    try {
      const result = await setClientInboundEmailDomainAutoCreateContacts(editedClient.client_id, domainId, enabled);
      if (isClientActionError(result)) throw new Error(getErrorMessage(result));
      toast.success(t('clientDetails.inboundDomainAutoCreateUpdated'));
    } catch {
      setInboundEmailDomains((rows) => rows.map((d) => d.id === domainId ? { ...d, auto_create_contacts: previous } : d));
      toast.error(t('clientDetails.inboundDomainAutoCreateUpdateFailed'));
    }
  }, [editedClient?.client_id, inboundEmailDomains, t]);

  const handleRemoveInboundDomain = useCallback(async (domainId: string) => {
    if (!editedClient?.client_id || !domainId) return;
    setIsInboundDomainBusy(true);
    try {
      const result = await removeClientInboundEmailDomain(editedClient.client_id, domainId);
      if (isClientActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      setInboundEmailDomains((prev) => prev.filter((domain) => domain.id !== domainId));
      toast.success(t('clientDetails.inboundDomainRemoved'));
    } catch (err) {
      console.error('Failed to remove inbound email domain:', err);
      toast.error(t('clientDetails.inboundDomainRemoveFailed'));
    } finally {
      setIsInboundDomainBusy(false);
    }
  }, [editedClient?.client_id, t]);

  const handleAddClientNameAlias = useCallback(async () => {
    if (!editedClient?.client_id) return;
    const alias = aliasDraft.replace(/\s+/g, ' ').trim();
    if (!alias) return;
    setIsAliasBusy(true);
    try {
      const created = await addClientNameAlias(editedClient.client_id, alias);
      if (isClientActionError(created)) {
        toast.error(getErrorMessage(created));
        return;
      }
      setClientNameAliases((prev) => [...prev, { id: (created as any).id, alias: (created as any).alias }]);
      setAliasDraft('');
      toast.success(t('clientDetails.nameAliasAdded', { defaultValue: 'Alias added' }));
    } catch (err) {
      console.error('Failed to add client alias:', err);
      toast.error(t('clientDetails.nameAliasAddFailed', { defaultValue: 'Failed to add alias' }));
    } finally {
      setIsAliasBusy(false);
    }
  }, [aliasDraft, editedClient?.client_id, t]);

  const handleRemoveClientNameAlias = useCallback(async (aliasId: string) => {
    if (!editedClient?.client_id || !aliasId) return;
    setIsAliasBusy(true);
    try {
      const result = await removeClientNameAlias(editedClient.client_id, aliasId);
      if (isClientActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      setClientNameAliases((prev) => prev.filter((alias) => alias.id !== aliasId));
      toast.success(t('clientDetails.nameAliasRemoved', { defaultValue: 'Alias removed' }));
    } catch (err) {
      console.error('Failed to remove client alias:', err);
      toast.error(t('clientDetails.nameAliasRemoveFailed', { defaultValue: 'Failed to remove alias' }));
    } finally {
      setIsAliasBusy(false);
    }
  }, [editedClient?.client_id, t]);

  const localizeClientDeleteValidation = useCallback((result: DeletionValidationResult): DeletionValidationResult => {
    const hasClientOnlyAlternative = result.alternatives.some((alternative) => alternative.action === 'deactivate_client_only');

    const message = (() => {
      if (result.code === 'DEPENDENCIES_EXIST') {
        return t('clientsPage.deleteClientUnable', { defaultValue: 'Unable to delete this client.' });
      }
      if (result.code === 'IS_DEFAULT') {
        return t('clientsPage.defaultClientDeleteError', {
          defaultValue: 'Cannot delete the default client. Please set another client as default in General settings first.',
        });
      }
      if (result.code === 'NOT_FOUND') {
        return t('clientsPage.clientNotFound', { defaultValue: 'Client not found.' });
      }
      if (result.code === 'PERMISSION_DENIED') {
        return t('clientsPage.deletePermissionDenied', {
          defaultValue: 'Permission denied: Cannot delete clients.',
        });
      }
      return result.message;
    })();

    return {
      ...result,
      message,
      dependencies: result.dependencies.map((dependency) => ({
        ...dependency,
        label: clientDependencyLabel(dependency.type, dependency.count, dependency.label, t),
      })),
      alternatives: result.alternatives.map((alternative) => {
        if (alternative.action === 'deactivate_client_only') {
          return {
            ...alternative,
            label: t('clientDetails.clientOnly', { defaultValue: 'Client only' }),
            description: t('clientDetails.deactivateClientOnlyDescription', {
              defaultValue: 'Deactivate the client but leave its contacts active.',
            }),
          };
        }

        if (alternative.action === 'deactivate') {
          return {
            ...alternative,
            label: hasClientOnlyAlternative
              ? t('clientDetails.clientAndContacts', { defaultValue: 'Client & contacts' })
              : t('clientsPage.markAsInactive', { defaultValue: 'Mark as inactive' }),
            description: t('clientDetails.deactivateClientDescription', {
              defaultValue: 'Deactivates the record without deleting its data.',
            }),
          };
        }

        return alternative;
      }),
    };
  }, [t]);

  const resetDeleteState = useCallback(() => {
    setIsDeleteDialogOpen(false);
    setDeleteValidation(null);
  }, []);

  const runDeleteValidation = useCallback(async () => {
    if (!editedClient?.client_id) return;
    setIsDeleteValidating(true);
    try {
      const result = await validateClientDeletion(editedClient.client_id);
      setDeleteValidation(localizeClientDeleteValidation(result));
    } catch (err) {
      console.error('Failed to validate client deletion:', err);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('clientDetails.deleteValidationError', {
          defaultValue: 'Failed to validate deletion. Please try again.',
        }),
        dependencies: [],
        alternatives: [],
      });
    } finally {
      setIsDeleteValidating(false);
    }
  }, [editedClient?.client_id, localizeClientDeleteValidation, t]);

  const handleDeleteClient = useCallback(() => {
    if (editedClient?.quickViewAccess?.canDelete !== true) return;
    setIsDeleteDialogOpen(true);
    void runDeleteValidation();
  }, [editedClient?.quickViewAccess?.canDelete, runDeleteValidation]);

  const confirmDelete = useCallback(async () => {
    if (!editedClient?.client_id) return;
    setIsDeleteProcessing(true);
    try {
      const result = await deleteClient(editedClient.client_id);

      if (!result.success) {
        setDeleteValidation(localizeClientDeleteValidation(result));
        return;
      }

      resetDeleteState();
      toast.success(t('clientDetails.deleteSuccess', {
        defaultValue: 'Client has been deleted successfully.',
      }));

      if (isInDrawer) {
        onClose?.();
        drawer.closeDrawer();
      } else {
        router.push('/msp/clients');
      }
    } catch (err) {
      console.error('Failed to delete client:', err);
      toast.error(t('clientDetails.deleteError'));
    } finally {
      setIsDeleteProcessing(false);
    }
  }, [drawer, editedClient?.client_id, isInDrawer, localizeClientDeleteValidation, onClose, resetDeleteState, router, t]);

  const handleMarkClientInactiveAll = useCallback(async () => {
    if (!editedClient?.client_id) return;
    try {
      const result = await markClientInactiveWithContacts(editedClient.client_id, true);
      if (!result.success) {
        handleError(new Error(result.message || t('clientsPage.markInactiveFailed', { defaultValue: 'Failed to mark client as inactive' })));
        resetDeleteState();
        return;
      }

      setClientInactiveState(true);
      toast.success(result.contactsDeactivated > 0
        ? t('clientDetails.deactivateWithContactsSuccess', {
            defaultValue: 'Client and {{count}} contacts have been deactivated successfully.',
            count: result.contactsDeactivated,
          })
        : t('clientDetails.inactiveSuccess', {
            defaultValue: 'Client has been marked as inactive successfully.',
          }));
      resetDeleteState();
      router.refresh();
    } catch (err) {
      handleError(err, t('clientDetails.markInactiveError', {
        defaultValue: 'An error occurred while marking the client as inactive. Please try again.',
      }));
      resetDeleteState();
    }
  }, [editedClient?.client_id, resetDeleteState, router, setClientInactiveState, t]);

  const handleMarkClientInactiveOnly = useCallback(async () => {
    if (!editedClient?.client_id) return;
    try {
      const result = await markClientInactiveWithContacts(editedClient.client_id, false);
      if (!result.success) {
        handleError(new Error(result.message || t('clientsPage.markInactiveFailed', { defaultValue: 'Failed to mark client as inactive' })));
        resetDeleteState();
        return;
      }

      setClientInactiveState(true);
      toast.success(t('clientDetails.inactiveSuccess', {
        defaultValue: 'Client has been marked as inactive successfully.',
      }));
      resetDeleteState();
      router.refresh();
    } catch (err) {
      handleError(err, t('clientDetails.markInactiveError', {
        defaultValue: 'An error occurred while marking the client as inactive. Please try again.',
      }));
      resetDeleteState();
    }
  }, [editedClient?.client_id, resetDeleteState, router, setClientInactiveState, t]);

  const handleDeleteAlternativeAction = useCallback(async (action: string) => {
    setIsDeleteProcessing(true);
    try {
      if (action === 'deactivate') {
        await handleMarkClientInactiveAll();
      } else if (action === 'deactivate_client_only') {
        await handleMarkClientInactiveOnly();
      }
    } finally {
      setIsDeleteProcessing(false);
    }
  }, [handleMarkClientInactiveAll, handleMarkClientInactiveOnly]);

  const handleSyncEntraNow = useCallback(async () => {
    if (isSyncingEntra || !editedClient?.client_id) return;

    setIsSyncingEntra(true);
    try {
      const result = await startClientEntraSync({ clientId: editedClient.client_id });

      if ('error' in result) {
        toast.error(result.error || t('clientDetails.entraSyncError', {
          defaultValue: 'Failed to start Entra sync.',
        }));
        return;
      }

      if (!result.success) {
        toast.error(t('clientDetails.entraSyncError', {
          defaultValue: 'Failed to start Entra sync.',
        }));
        return;
      }

      const syncState = resolveEntraClientSyncStartState(result.data?.workflowId || result.data?.runId, t);
      if (syncState.shouldPoll && syncState.runId) {
        setEntraSyncRunId(syncState.runId);
        setEntraSyncStatus(syncState.statusMessage);
        toast.success(t('clientDetails.entraSyncStarted', { runId: syncState.runId }));
      } else {
        setEntraSyncStatus(syncState.statusMessage);
        toast.success(syncState.statusMessage);
      }
    } catch (err) {
      toast.error(err instanceof Error
        ? err.message
        : t('clientDetails.entraSyncError', { defaultValue: 'Failed to start Entra sync.' }));
    } finally {
      setIsSyncingEntra(false);
    }
  }, [editedClient?.client_id, isSyncingEntra, t]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Spinner size="lg" />
      </div>
    );
  }

  if (error || !client || !editedClient) {
    return (
      <div>
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error || t('clientQuickView.unknownError', { defaultValue: 'Something went wrong' })}</AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <ReflectionContainer id={id} label={t('clientDetails.title', { defaultValue: 'Client details' })}>
      <DrawerHeader
        media={(
          <fieldset disabled={access?.canUpdate !== true}><EntityImageUpload
            entityType="client"
            entityId={editedClient.client_id}
            entityName={editedClient.client_name}
            imageUrl={editedClient.logoUrl ?? null}
            wideImageUrl={editedClient.logoWideUrl ?? null}
            uploadAction={uploadClientLogo}
            deleteAction={deleteClientLogo}
            recropAction={recropClientLogo}
            canModify={access?.canUpdate === true && canChangeClientLogo(access.redactedFields, access.writeRestrictedFields ?? [])}
            cropWideToSquare
            previewShape="auto"
            onImageChange={(newLogoUrl, newWideUrl) => {
              setEditedClient((prev) => prev ? { ...prev, logoUrl: newLogoUrl, logoWideUrl: newWideUrl ?? null } : prev);
            }}
            size="sm"
          /></fieldset>
        )}
        title={editedClient.client_name}
        actions={(
          <>
            {isInDrawer && (
              <Button
                id={`${id}-open-in-new-tab-button`}
                onClick={() => window.open(`/msp/clients/${editedClient.client_id}`, '_blank')}
                variant="soft"
                size="sm"
              >
                <ExternalLink className="h-4 w-4 mr-toolbar" />
                {t('clientDetails.openInNewTab', { defaultValue: 'Open in new tab' })}
              </Button>
            )}
            <div className="contents" data-print-hide>
              {access?.canUpdate === true && showEntraSyncAction && (
                <div className="flex flex-col items-end gap-fact">
                  <Button
                    id={`${id}-sync-entra-now-button`}
                    onClick={handleSyncEntraNow}
                    variant="outline"
                    size="sm"
                    className="flex items-center"
                    disabled={isSyncingEntra}
                  >
                    {isSyncingEntra ? (
                      <RefreshCw className="h-4 w-4 mr-toolbar animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4 mr-toolbar" />
                    )}
                    {t('clientDetails.syncEntraNow', { defaultValue: 'Sync Entra now' })}
                  </Button>
                  {entraSyncStatus ? (
                    <p
                      className="text-xs text-muted-foreground"
                      id={`${id}-sync-entra-status`}
                      title={entraSyncRunId || undefined}
                    >
                      {entraSyncStatus}
                    </p>
                  ) : null}
                </div>
              )}
              <PrintButton id={`${id}-print-button`} variant="outline" size="sm" />
              {access?.canDelete === true && <Button
                id={`${id}-delete-client-button`}
                onClick={handleDeleteClient}
                variant="destructive"
                size="sm"
                className="flex items-center"
              >
                <Trash2 className="h-4 w-4 mr-toolbar" />
                {t('common.actions.delete', { defaultValue: 'Delete' })}
              </Button>}
            </div>
          </>
        )}
      />

      <div data-print-region data-print-title={editedClient.client_name}>
        {saveError && (
          <Alert variant="destructive">
            <AlertDescription>{saveError}</AlertDescription>
          </Alert>
        )}
        <CustomTabs
          tabs={[{
            id: 'details',
            label: t('clientDetails.details', { defaultValue: 'Details' }),
            content: (
              <ClientDetailsTabContent
                id={id}
                enforceQuickViewAccess
                editedClient={editedClient}
                tags={canReadTags ? tags : []}
                internalUsers={internalUsers}
                isLoadingUsers={isLoadingUsers}
                clientActiveContacts={defaultContactOptions}
                quickViewDefaultContactId={defaultContactOptions.find((contact) => contact.isDefault)?.contact_name_id}
                fieldErrors={fieldErrors}
                hasAttemptedSubmit={hasAttemptedSubmit}
                slaPolicies={slaPolicies}
                isLoadingSlaPolicies={isLoadingSlaPolicies}
                isInDrawer={isInDrawer}
                locationsRefreshKey={locationsRefreshKey}
                sourceProjectId={sourceProjectId}
                loadQuickViewLocations={loadAuthorizedQuickViewLocations}
                updateQuickViewLocation={updateAuthorizedQuickViewLocation}
                surveySummary={null}
                inboundDestinationOptions={inboundDestinationOptions}
                isInboundDestinationOptionsLoading={isInboundDestinationOptionsLoading}
                inboundEmailDomains={inboundEmailDomains}
                inboundDomainDraft={inboundDomainDraft}
                setInboundDomainDraft={setInboundDomainDraft}
                isInboundDomainBusy={isInboundDomainBusy}
                normalizeInboundDomain={normalizeInboundDomain}
                clientNameAliases={clientNameAliases}
                aliasDraft={aliasDraft}
                setAliasDraft={setAliasDraft}
                isAliasBusy={isAliasBusy}
                isSaving={isSaving}
                onFieldChange={handleFieldChange}
                onDefaultContactChange={handleDefaultContactChange}
                onQuickViewContactAdded={handleQuickViewContactAdded}
                onAddInboundDomain={handleAddInboundDomain}
                onRemoveInboundDomain={handleRemoveInboundDomain}
                onToggleInboundDomainAutoCreate={handleToggleInboundDomainAutoCreate}
                onAddClientNameAlias={handleAddClientNameAlias}
                onRemoveClientNameAlias={handleRemoveClientNameAlias}
                onTagsChange={canReadTags ? setTags : undefined}
                onManageLocations={() => { if (access?.canManageLocations === true) setIsLocationsDialogOpen(true); }}
                onSave={handleSave}
                contactGroupsRevision={contactGroupsRevision}
                onContactGroupsChanged={handleContactGroupsChanged}
                onOpenContactGroups={() => setActiveTab('contact-groups')}
                onAddTicket={() => { if (access?.canCreateTicket === true) setIsQuickAddTicketOpen(true); }}
                renderSurveySummaryCard={renderSurveySummaryCard}
              />
            ),
          }, {
            id: 'contact-groups',
            label: t('clientDetails.contactGroupsTab', { defaultValue: 'Contact groups' }),
            content: (
              <Suspense fallback={<Spinner size="sm" />}>
                <ClientContactGroupsTab
                  clientId={editedClient.client_id}
                  revision={contactGroupsRevision}
                  onChanged={handleContactGroupsChanged}
                />
              </Suspense>
            ),
          }]}
          value={activeTab}
          onTabChange={setActiveTab}
        />

        {access?.canCreateTicket === true && isQuickAddTicketOpen && <ForceModalContext value={true}>{renderQuickAddTicket({
          id: `${id}-quick-add-ticket`,
          open: isQuickAddTicketOpen,
          onOpenChange: setIsQuickAddTicketOpen,
          onTicketAdded: () => setIsQuickAddTicketOpen(false),
          prefilledClient: {
            id: editedClient.client_id,
            name: editedClient.client_name,
          },
        })}</ForceModalContext>}

        {isLocationsDialogOpen && access?.canManageLocations === true && <Dialog
          isOpen
          onClose={() => {
            setIsLocationsDialogOpen(false);
            setLocationsRefreshKey((prev) => prev + 1);
          }}
          title={t('clientDetails.manageLocations', { defaultValue: 'Manage locations' })}
        >
          <DialogContent className="max-w-4xl">
            <ClientLocations
              key={locationsRefreshKey}
              clientId={editedClient.client_id}
              isEditing={true}
              creationAccess={access}
              loadLocations={loadAuthorizedQuickViewLocations}
              updateLocation={updateAuthorizedQuickViewLocation}
              mutateLocation={mutateAuthorizedQuickViewLocation}
              sourceProjectId={sourceProjectId}
            />
          </DialogContent>
        </Dialog>}

        <DeleteEntityDialog
          id="delete-client-dialog"
          isOpen={isDeleteDialogOpen}
          onClose={resetDeleteState}
          onConfirmDelete={confirmDelete}
          onAlternativeAction={handleDeleteAlternativeAction}
          entityName={editedClient.client_name}
          validationResult={deleteValidation}
          isValidating={isDeleteValidating}
          isDeleting={isDeleteProcessing}
        />

        <ConfirmationDialog
          id="deactivate-client-dialog"
          isOpen={isDeactivateDialogOpen}
          onClose={() => setIsDeactivateDialogOpen(false)}
          onConfirm={() => handleDeactivateClient(true)}
          title={t('clientDetails.deactivateClient', { defaultValue: 'Deactivate client' })}
          message={
            <div className="space-y-block">
              <p>
                {t('clientDetails.deactivatePrompt', {
                  defaultValue: 'This client has {{count}} active contact(s). Would you like to deactivate them as well?',
                  count: activeContactsToDeactivate.length,
                })}
              </p>
              {activeContactsToDeactivate.length > 0 && (
                <div className="mt-block">
                  <p className="text-sm font-medium text-[rgb(var(--color-text-700))] mb-head">
                    {t('clientDetails.activeContacts', { defaultValue: 'Active contacts:' })}
                  </p>
                  <ul className="list-disc list-inside space-y-fact text-sm text-[rgb(var(--color-text-600))] max-h-40 overflow-y-auto">
                    {activeContactsToDeactivate.map((contact) => (
                      <li key={contact.contact_name_id}>
                        {contact.full_name || contact.email}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          }
          confirmLabel={t('clientDetails.deactivateClientAndContacts', { defaultValue: 'Deactivate client & contacts' })}
          cancelLabel={t('clientDetails.clientOnly', { defaultValue: 'Client only' })}
          onCancel={() => handleDeactivateClient(false)}
        />

        <ConfirmationDialog
          id="reactivate-client-dialog"
          isOpen={isReactivateDialogOpen}
          onClose={() => setIsReactivateDialogOpen(false)}
          onConfirm={() => handleReactivateClient(true)}
          title={t('clientDetails.reactivateClient', { defaultValue: 'Reactivate client' })}
          message={
            <div className="space-y-block">
              <p>
                {t('clientDetails.reactivatePrompt', {
                  defaultValue: 'This client has {{count}} inactive contact(s). Would you like to reactivate them as well?',
                  count: inactiveContactsToReactivate.length,
                })}
              </p>
              {inactiveContactsToReactivate.length > 0 && (
                <div className="mt-block">
                  <p className="text-sm font-medium text-[rgb(var(--color-text-700))] mb-head">
                    {t('clientDetails.inactiveContacts', { defaultValue: 'Inactive contacts:' })}
                  </p>
                  <ul className="list-disc list-inside space-y-fact text-sm text-[rgb(var(--color-text-600))] max-h-40 overflow-y-auto">
                    {inactiveContactsToReactivate.map((contact) => (
                      <li key={contact.contact_name_id}>
                        {contact.full_name || contact.email}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          }
          confirmLabel={t('clientDetails.reactivateClientAndContacts', { defaultValue: 'Reactivate client & contacts' })}
          cancelLabel={t('clientDetails.clientOnly', { defaultValue: 'Client only' })}
          onCancel={() => handleReactivateClient(false)}
        />
      </div>
    </ReflectionContainer>
  );
}

export default ClientQuickView;
