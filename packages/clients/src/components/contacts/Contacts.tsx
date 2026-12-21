'use client';

import { flushSync } from 'react-dom';
import React, { useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from 'react';
import type { DeletionValidationResult, IContact } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import { formatPhoneForDisplay, formatPhoneLabel } from '@alga-psa/validation';
import {
  exportContactsList, getAllContacts, getContactListOutput, getContactsByClient,
  searchContactListIds, type loadContactsPage,
} from '@alga-psa/clients/actions';
import { exportContactsToCSV, deleteContact, updateContact, getContactLastUsagePhoneTypes, deleteOrphanedPhoneTypes } from '@alga-psa/clients/actions';
import { findTagsByEntityIds, isTagActionError } from '@alga-psa/tags/actions';
import { phoneSearchDigits } from '../../lib/contactSearchMatch';
import { groupContactTags, matchesContactListText } from '../../lib/contactListQuery';
import { useContactsListPage } from '../../hooks/useContactsListPage';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import {
  DropdownMenuContent as StyledDropdownMenuContent,
  DropdownMenuItem as StyledDropdownMenuItem,
  DropdownMenuSeparator as StyledDropdownMenuSeparator,
} from '@alga-psa/ui/components/DropdownMenu';
import { usePrintAction } from '@alga-psa/ui/components/PrintButton';
import {
  PrintOptionsDialog,
  type PrintColumnOption,
  usePrintColumnSelection,
} from '@alga-psa/ui/components/PrintOptionsDialog';
import { PrintableTable } from '@alga-psa/ui/components/PrintableTable';
import { AsyncClientPicker } from '@alga-psa/ui/components/AsyncClientPicker';
import { useClientPickerSearch } from '@alga-psa/ui/context';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Pen, Eye, CloudDownload, MoreVertical, Upload, Trash2, XCircle, ExternalLink, Power, RotateCcw, Printer, Settings2, Share2 } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useDrawer, useClientDrawer } from "@alga-psa/ui";
import { DataTable } from '@alga-psa/ui/components/DataTable';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import { ColumnDefinition } from '@alga-psa/types';
import { contactLocationCell } from '../../lib/contactLocationDisplay';
import { TagFilter } from '@alga-psa/ui/components';
import { TagManager } from '@alga-psa/tags/components';
import { useListTagChoices } from '../../hooks/useListTagChoices';
import { useListTagPermissions } from '../../hooks/useListTagPermissions';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { EntraContactBadge } from './EntraContactBadge';
import { getCurrentUserAsync } from '../../lib/usersHelpers';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import ContactAvatar from '@alga-psa/ui/components/ContactAvatar';
import { isPlainLeftClick } from '@alga-psa/ui/lib/plainLeftClick';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import ContactsSkeleton from './ContactsSkeleton';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ShortcutActiveRegion, usePageCreateShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import { useListViews } from '@alga-psa/list-views/hooks';
import { ListViewPicker } from '@alga-psa/list-views/components';
import {
  createContactListViewAdapter,
  type ContactListLiveState,
} from '../../lib/clientListViewAdapters';

import { CONTACTS_PAGE_SIZE_SETTING, DEFAULT_CONTACTS_PAGE_SIZE } from '../../lib/contactListPreferences';

export type ContactsPageData = Awaited<ReturnType<typeof loadContactsPage>>;

const QuickAddContact = lazy(() => import('./QuickAddContact'));
const ContactsImportDialog = lazy(() => import('./ContactsImportDialog'));
const ContactQuickView = lazy(() => import('./bento/ContactQuickView'));
const ClientQuickView = lazy(() => import('../clients/ClientQuickView'));

/**
 * Folds contacts returned by a CSV import into the list: a contact the import
 * updated is merged over its existing row in place, and only contacts with new
 * ids are appended.
 *
 * The import returns bare contact rows, without the list-only fields
 * `getAllContacts` adds (`avatarUrl`, `client_name`). Merging rather than
 * replacing keeps the existing avatar. The import dialog adds resolved client
 * names so re-assigned and new contacts stay searchable by client.
 */
function mergeContactsById(
  current: IContact[],
  imported: IContact[],
): IContact[] {
  const importedById = new Map(imported.map((contact) => [contact.contact_name_id, contact]));
  const merged = current.map((contact) => {
    const replacement = importedById.get(contact.contact_name_id);
    if (!replacement) return contact;
    importedById.delete(contact.contact_name_id);
    const sameClient = contact.client_id === replacement.client_id;
    return {
      ...contact,
      ...replacement,
      client_name: replacement.client_id
        ? replacement.client_name ?? (sameClient ? contact.client_name : null)
        : null,
      client_logo_url: sameClient ? contact.client_logo_url : null,
    };
  });
  return [...merged, ...importedById.values()];
}

/**
 * The clients saved views may name when the list opens. Only the opening view's clients were checked
 * on the server; the rest count as known until the list has looked them up.
 */
function initialKnownClientIds({ listViews, verifiedClientIds }: ContactsPageData): Set<string> {
  const known = new Set(listViews.collection.views.flatMap((view) => view.settings.filters?.clientIds ?? []));
  (listViews.view?.settings.filters?.clientIds ?? []).forEach((id) => known.delete(id));
  verifiedClientIds.forEach((id) => known.add(id));
  return known;
}

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ContactsProps {
  initialContacts: IContact[];
  initialPage?: ContactsPageData;
  clientId?: string;
  preSelectedClientId?: string;
  /** True when a parent shell (the Individuals/Groups tabs) already shows the heading. */
  hideHeading?: boolean;
  /** True when the parent shell owns the page padding. */
  contained?: boolean;
}

const Contacts: React.FC<ContactsProps> = ({ initialContacts, initialPage, clientId, preSelectedClientId, hideHeading = false, contained = false }) => {
  const { t } = useTranslation('msp/contacts');
  const tagPermissions = useListTagPermissions('contact', initialPage?.tagPermissions);
  const tagChoices = useListTagChoices('contact');

  // Use user preference for page size
  const {
    value: pageSize,
    setValue: setPageSize
  } = useUserPreference<number>(
    CONTACTS_PAGE_SIZE_SETTING,
    {
      defaultValue: DEFAULT_CONTACTS_PAGE_SIZE,
      userId: initialPage?.userId,
      initialServerValue: initialPage?.pageSize,
      localStorageKey: CONTACTS_PAGE_SIZE_SETTING,
      debounceMs: 300
    }
  );
  
  const [contacts, setContacts] = useState<IContact[]>(initialContacts);

  const currentUserId = useRef(initialPage?.userId);
  const [filterStatus, setFilterStatus] = useState<'all' | 'active' | 'inactive'>(initialPage?.live.filters.status ?? 'active');
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [printResult, setPrintResult] = useState<Awaited<ReturnType<typeof getContactListOutput>> | null>(null);
  const [indexedSearchContactIds, setIndexedSearchContactIds] = useState<Set<string> | null>(null);
  const [isQuickAddOpen, setIsQuickAddOpen] = useState(false);
  const [isImportDialogOpen, setIsImportDialogOpen] = useState(false);
  const [selectedTags, setSelectedTags] = useState<string[]>(initialPage?.live.filters.tags ?? []);
  const [selectedClientIds, setSelectedClientIds] = useState<string[]>(initialPage?.live.filters.clientIds ?? []);
  const [currentPage, setCurrentPage] = useState(1);
  const isFiltered = searchTerm !== '' || selectedTags.length > 0 || selectedClientIds.length > 0 || filterStatus !== 'active';
  const [sortBy, setSortBy] = useState<string>(initialPage?.live.sort.by ?? 'full_name');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>(initialPage?.live.sort.direction ?? 'asc');
  const openQuickAddContact = useCallback(() => setIsQuickAddOpen(true), []);
  usePageCreateShortcut(openQuickAddContact);
  const { openDrawer } = useDrawer();
  const clientDrawer = useClientDrawer();
  const router = useRouter();
  const [contactTags, setContactTags] = useState<Record<string, ITag[]>>(initialPage?.page.tags ?? {});
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [contactToDelete, setContactToDelete] = useState<IContact | null>(null);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const [lastUsagePhoneTypes, setLastUsagePhoneTypes] = useState<Array<{ contact_phone_type_id: string; label: string }>>([]);
  const [isLoading, setIsLoading] = useState(!initialPage);
  const [refreshKey, setRefreshKey] = useState(0);

  const paginated = !!initialPage && !clientId;
  const currentFilters = {
    status: filterStatus,
    sortBy,
    sortDirection,
    search: searchTerm.trim(),
    tags: selectedTags,
    clientIds: selectedClientIds,
  };
  const { result, current: pageResultCurrent, loading: pageLoading, loadError } = useContactsListPage(
    paginated ? initialPage : undefined,
    { ...currentFilters, search: debouncedSearch, page: currentPage, pageSize: Math.min(pageSize, 100) },
    refreshKey,
  );
  useEffect(() => {
    if (paginated && result) {
      setContacts(result.contacts);
      setContactTags(result.tags);
    }
  }, [paginated, result]);

  // The table is controlled by the page the user asked for; adopt the server's page only when it clamped a
  // request past the last page (e.g. after the last row of the last page was deleted).
  useEffect(() => {
    if (paginated && pageResultCurrent && result && result.page !== currentPage) setCurrentPage(result.page);
  }, [paginated, pageResultCurrent, result, currentPage]);

  useEffect(() => {
    if (!paginated) setContacts(initialContacts);
  }, [initialContacts, paginated]);

  const statusOptions = useMemo(() => [
    {
      value: 'all',
      label: t('contactsPage.statusOptions.all', { defaultValue: 'All contacts' })
    },
    {
      value: 'active',
      label: t('contactsPage.statusOptions.active', { defaultValue: 'Active contacts' })
    },
    {
      value: 'inactive',
      label: t('contactsPage.statusOptions.inactive', { defaultValue: 'Inactive contacts' })
    }
  ], [t]);

  const refreshContacts = async () => {
    // Force refresh by changing a key to trigger re-render
    setRefreshKey(prev => prev + 1);
  };

  // This list fetches its own data client-side, so router.refresh() (used by the global
  // quick-create) won't reload it. Listen for the quick-create "created" event and re-fetch.
  // Event name is mirrored in QuickCreateDialog.tsx.
  useEffect(() => {
    const onCreated = (event: Event) => {
      const detail = (event as CustomEvent<{ entity?: string }>).detail;
      if (detail?.entity === 'contact') {
        setRefreshKey(prev => prev + 1);
      }
    };
    window.addEventListener('alga:quick-create:created', onCreated);
    return () => window.removeEventListener('alga:quick-create:created', onCreated);
  }, []);

  const handleSortChange = (newSortBy: string, newSortDirection: 'asc' | 'desc') => {
    setSortBy(newSortBy);
    setSortDirection(newSortDirection);
    setCurrentPage(1); // Reset to first page when sorting changes
  };

  useEffect(() => {
    if (paginated) return;
    let cancelled = false;
    if (refreshKey > 0) setIsLoading(true);

    const request = clientId
      ? getContactsByClient(clientId, filterStatus, sortBy, sortDirection)
      : getAllContacts(filterStatus, sortBy, sortDirection);
    void request.then((rows) => {
      if (!cancelled) setContacts(rows);
    }).catch((error) => {
      if (!cancelled) console.error('Error fetching contacts:', error);
    }).finally(() => {
      if (!cancelled) setIsLoading(false);
    });
    return () => { cancelled = true; };
  }, [clientId, filterStatus, refreshKey, sortBy, sortDirection, paginated]);

  useEffect(() => {
    if (paginated || contacts.length === 0) return;
    let cancelled = false;
    const request = findTagsByEntityIds(contacts.map((contact) => contact.contact_name_id), 'contact');
    void request.then((tags) => {
      if (cancelled) return;
      if (isTagActionError(tags)) {
        console.error('Error loading contact tags:', tags);
        return;
      }
      setContactTags(groupContactTags(tags));
    }).catch((error) => {
      if (!cancelled) console.error('Error loading contact tags:', error);
    });
    return () => { cancelled = true; };
  }, [contacts, paginated]);

  const handleTagsChange = (contactId: string, updatedTags: ITag[]) => {
    setContactTags((current) => ({ ...current, [contactId]: updatedTags }));
  };

  const getContactClientName = useCallback((contact: IContact) => (
    typeof contact.client_name === 'string' && contact.client_name
      ? contact.client_name
      : t('contactsPage.unknownClient', { defaultValue: 'Unknown Client' })
  ), [t]);

  const handleContactAdded = (newContact: IContact) => {
    if (newContact.tags?.length) {
      handleTagsChange(newContact.contact_name_id, newContact.tags);
      tagChoices.invalidate();
    }

    if (paginated) setRefreshKey((previous) => previous + 1);
    else setContacts(prevContacts => [...prevContacts, newContact]);
  };



  const handleEditContact = (contact: IContact) => {
    // Navigate directly to the contact page for editing
    router.push(`/msp/contacts/${contact.contact_name_id}`);
  };

  const handleQuickView = async (contact: IContact) => {
    const currentUser = currentUserId.current ?? (await getCurrentUserAsync().catch((error) => {
      console.error('Error fetching current user for contact quick view:', error);
      return null;
    }))?.user_id;
    if (!currentUser) return;
    currentUserId.current = currentUser;

    let changed = false;
    openDrawer(
      <Suspense fallback={<ContactsSkeleton />}>
        <ContactQuickView
          contact={contact}
          clientName={contact.client_name ?? null}
          userId={currentUser}
          onChangesSaved={() => { changed = true; }}
        />
      </Suspense>,
      undefined,
      () => { if (changed) void refreshContacts(); },
    );
  };

  const runDeleteValidation = useCallback(async (contactId: string) => {
    setIsDeleteValidating(true);
    try {
      const result = await preCheckDeletion('contact', contactId);
      setDeleteValidation(result);
    } catch (error) {
      console.error('Failed to validate contact deletion:', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('contactsPage.deleteValidationError', {
          defaultValue: 'Failed to validate deletion. Please try again.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteValidating(false);
    }
  }, []);

  const handleDeleteContact = (contact: IContact) => {
    setContactToDelete(contact);
    setIsDeleteDialogOpen(true);
    void runDeleteValidation(contact.contact_name_id);
  };

  const confirmDelete = async () => {
    if (!contactToDelete) return;

    setIsDeleteProcessing(true);
    try {
      // Check for last-usage custom phone types before deleting
      const lastUsageTypes = await getContactLastUsagePhoneTypes(contactToDelete.contact_name_id);

      const result = await deleteContact(contactToDelete.contact_name_id);

      if (result.success) {
        setContacts(prevContacts =>
          prevContacts.filter(c => c.contact_name_id !== contactToDelete.contact_name_id)
        );

        if (paginated) setRefreshKey((previous) => previous + 1);
        resetDeleteState();
        toast.success(
          t('contactsPage.deleteSuccess', {
            defaultValue: '{{name}} has been deleted successfully.',
            name: contactToDelete.full_name
          })
        );

        // If there are orphaned phone types, ask the user what to do
        if (lastUsageTypes.length > 0) {
          setLastUsagePhoneTypes(lastUsageTypes);
        }
      } else {
        setDeleteValidation(result);
      }
    } catch (err) {
      handleError(
        err,
        t('contactsPage.deleteError', {
          defaultValue: 'Failed to delete contact. Please try again.'
        })
      );
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const handleDeleteAlternativeAction = async (action: string) => {
    if (action !== 'deactivate') {
      return;
    }

    setIsDeleteProcessing(true);
    try {
      await handleMarkContactInactive();
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const handleMarkContactInactive = async () => {
    if (!contactToDelete) return;

    try {
      const updatedContact = await updateContact({
        ...contactToDelete,
        is_inactive: true
      });
      if (isReturnedActionError(updatedContact)) {
        handleError(updatedContact);
        return;
      }

      // Update contact in the list to reflect inactive status
      setContacts(prevContacts =>
        prevContacts.map(c =>
          c.contact_name_id === contactToDelete.contact_name_id
            ? updatedContact
            : c
        )
      );

      if (paginated) setRefreshKey((previous) => previous + 1);
      resetDeleteState();
      toast.success(
        t('contactsPage.markInactiveSuccess', {
          defaultValue: '{{name}} has been marked as inactive successfully.',
          name: contactToDelete.full_name
        })
      );
    } catch (error: any) {
      handleError(
        error,
        t('contactsPage.markInactiveError', {
          defaultValue: 'An error occurred while marking the contact as inactive. Please try again.'
        })
      );
    }
  };

  const resetDeleteState = () => {
    setIsDeleteDialogOpen(false);
    setContactToDelete(null);
    setDeleteValidation(null);
  };

  const handleConfirmDeletePhoneTypes = async () => {
    try {
      const labels = lastUsagePhoneTypes.map(t => t.label);
      await deleteOrphanedPhoneTypes(labels);
    } catch (err) {
      console.error('Error deleting orphaned phone types:', err);
    }
    setLastUsagePhoneTypes([]);
  };

  const handleKeepPhoneTypes = () => {
    setLastUsagePhoneTypes([]);
  };

  const handleExportToCSV = async () => {
    try {
      const csvData = paginated
        ? await exportContactsList(currentFilters)
        : await exportContactsToCSV(filteredContacts, contactTags);

      const blob = new Blob([csvData], { type: 'text/csv;charset=utf-8;' });

      const link = document.createElement('a');
      if (link.download !== undefined) {
        const url = URL.createObjectURL(blob);
        link.setAttribute('href', url);
        link.setAttribute('download', 'contacts.csv');
        link.style.visibility = 'hidden';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      }
    } catch (error) {
      console.error('Error exporting contacts to CSV:', error);
    }
  };

  const handleImportComplete = (importedContacts: IContact[]) => {
    if (paginated) setRefreshKey((previous) => previous + 1);
    else setContacts(prev => mergeContactsById(prev, importedContacts));
    setIsImportDialogOpen(false);
    tagChoices.invalidate();
  };

  const handlePageChange = (page: number) => {
    setCurrentPage(page);
  };

  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1); // Reset to first page when page size changes
  };

  // ── Named list views ──────────────────────────────────────────────────────
  const [columnSizing, setColumnSizing] = useState<Record<string, number> | undefined>(initialPage?.live.columnSizing);

  const listViewLive = useMemo<ContactListLiveState>(() => ({
    filters: { status: filterStatus, tags: selectedTags, clientIds: selectedClientIds },
    sort: { by: sortBy, direction: sortDirection },
    pageSize: pageSize ?? DEFAULT_CONTACTS_PAGE_SIZE,
    columnSizing,
  }), [filterStatus, selectedTags, selectedClientIds, sortBy, sortDirection, pageSize, columnSizing]);

  const { searchClients } = useClientPickerSearch();
  /** Undefined until checked: nothing is dropped. */
  const [knownClientIds, setKnownClientIds] = useState<ReadonlySet<string> | undefined>(
    () => initialPage && initialKnownClientIds(initialPage),
  );
  const checkedClientIdsRef = useRef(new Set(initialPage?.listViews.view?.settings.filters?.clientIds));

  const contactListViewAdapter = useMemo(() => createContactListViewAdapter({
    defaultPageSize: DEFAULT_CONTACTS_PAGE_SIZE,
    // Tags load after the contacts; until then nothing is dropped.
    knownTags: tagChoices.tags && tagChoices.tags.length > 0 ? new Set(tagChoices.tags.map((tag) => tag.tag_text)) : undefined,
    knownClientIds,
  }), [tagChoices.tags, knownClientIds]);

  const handleListViewApply = useCallback((next: ContactListLiveState) => {
    const status = next.filters.status ?? 'active';
    const tags = next.filters.tags ?? [];
    // A view replaces the whole filter set; search text is not part of it.
    setSearchTerm('');
    setFilterStatus(status);
    setSelectedTags(tags);
    setSelectedClientIds(next.filters.clientIds ?? []);
    setSortBy(next.sort.by);
    setSortDirection(next.sort.direction);
    setPageSize(paginated ? Math.min(next.pageSize, 100) : next.pageSize);
    setColumnSizing(next.columnSizing);
    setCurrentPage(1);
  }, [paginated, setPageSize]);

  const listViews = useListViews({
    adapter: contactListViewAdapter,
    live: listViewLive,
    searchText: searchTerm,
    onApply: handleListViewApply,
    initial: initialPage?.listViews,
  });

  // Saved views name clients by id. Look up only those ids, so a view that points at a deleted or
  // unreadable client drops it when applied.
  useEffect(() => {
    if (listViews.isLoading) return;
    const referenced = new Set(listViews.views.flatMap((view) => view.settings.filters?.clientIds ?? []));
    const unchecked = Array.from(referenced).filter((id) => !checkedClientIdsRef.current.has(id));
    if (unchecked.length === 0) return;
    // Until the answer is in (or when it cannot be had) a reference is kept, never dropped.
    setKnownClientIds((previous) => new Set([...(previous ?? []), ...unchecked]));
    if (!searchClients) return;
    let cancelled = false;
    void (async () => {
      const existing = new Set<string>();
      try {
        // The picker's `ids` lookup takes at most 100 per call.
        for (let i = 0; i < unchecked.length; i += 100) {
          const { clients } = await searchClients({ ids: unchecked.slice(i, i + 100) });
          clients.forEach((client) => existing.add(client.client_id));
        }
      } catch (error) {
        console.error('Error checking the clients named by saved views:', error);
        return;
      }
      if (cancelled) return;
      unchecked.forEach((id) => checkedClientIdsRef.current.add(id));
      const missing = new Set(unchecked.filter((id) => !existing.has(id)));
      if (missing.size > 0) {
        setKnownClientIds((previous) => new Set([...(previous ?? [])].filter((id) => !missing.has(id))));
      }
    })();
    return () => { cancelled = true; };
  }, [listViews.isLoading, listViews.views, searchClients]);

  const handleClientFilterChange = (clientIds: string[]) => {
    setSelectedClientIds(clientIds);
    setCurrentPage(1);
    setKnownClientIds((previous) => previous && new Set([...previous, ...clientIds]));
  };


  const columns: ColumnDefinition<IContact>[] = [
    {
      title: t('contactsPage.table.name', { defaultValue: 'Name' }),
      dataIndex: 'full_name',
      width: '20%',
      render: (value, record): React.ReactNode => (
        <div className="flex min-w-0 items-center gap-2">
          <ContactAvatar
            contactId={record.contact_name_id}
            contactName={record.full_name}
            avatarUrl={record.avatarUrl ?? null}
            size="sm"
            className="mr-2"
          />
          {/* A real anchor, so Ctrl/Cmd+Click, middle-click and "Open link in
              new tab" reach the contact page the way a plain click does. */}
          <Link
            id={`contact-name-link-${record.contact_name_id}`}
            href={`/msp/contacts/${record.contact_name_id}`}
            prefetch={false}
            className="min-w-0 truncate text-blue-600 hover:underline cursor-pointer"
          >
            {record.full_name}
          </Link>
          {/* Renders nothing unless this contact is directory-maintained. */}
          <EntraContactBadge contact={record as unknown as Record<string, unknown>} />
          {record.contact_kind === 'shared_mailbox' && <Badge variant="default-muted">{t('contactsPage.sharedMailbox')}</Badge>}
        </div>
      ),
    },
    {
      title: t('contactsPage.table.created', { defaultValue: 'Created' }),
      dataIndex: 'created_at',
      width: '12%',
      render: (value, record): React.ReactNode => {
        if (!record.created_at) {
          return t('common.states.na', { defaultValue: 'N/A' });
        }
        const date = new Date(record.created_at);
        return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      },
    },
    {
      title: t('contactsPage.table.email', { defaultValue: 'Email' }),
      dataIndex: 'email',
      width: '18%',
      render: (value, record): React.ReactNode =>
        record.email || t('common.states.na', { defaultValue: 'N/A' }),
    },
    {
      title: t('contactsPage.table.phoneNumber', { defaultValue: 'Phone Number' }),
      dataIndex: 'default_phone_number',
      sortable: false,
      width: '15%',
      render: (value, record): React.ReactNode => {
        const defaultPhone = record.phone_numbers?.find((phoneNumber) => phoneNumber.is_default);
        return (
          <PhoneText
            value={record.default_phone_number || defaultPhone?.phone_number}
            extension={defaultPhone?.extension}
            fallback={t('common.states.na', { defaultValue: 'N/A' })}
          />
        );
      },
    },
    {
      title: t('contactsPage.table.location', { defaultValue: 'Location' }),
      dataIndex: 'primaryLocation',
      width: '12%',
      render: (value, record): React.ReactNode => {
        const cell = contactLocationCell(record);
        if (!cell.label) {
          return cell.isRemote
            ? t('contactLocations.arrangement.remote', { defaultValue: 'Remote' })
            : t('common.states.na', { defaultValue: 'N/A' });
        }
        return (
          <span className="truncate">
            {cell.label}
            {cell.extraCount > 0 ? (
              <span className="text-gray-500">
                {' '}
                {t('contactLocations.extraCount', { defaultValue: '+{{count}}', count: cell.extraCount })}
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      title: t('contactsPage.table.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name',
      width: '13%',
      render: (value, record): React.ReactNode => {
        const clientId = record.client_id;
        if (typeof clientId !== 'string' || !clientId) {
          return <ClientNameCell clientName={null} />;
        }

        const clientName = getContactClientName(record);

        const handleClientOpen = () => {
          if (clientDrawer) {
            clientDrawer.openClientDrawer(clientId);
            return;
          }
          // The quick view loads the client by id when it opens; no client list is held here.
          openDrawer(
            <Suspense fallback={<ContactsSkeleton />}>
              <ClientQuickView clientId={clientId} isInDrawer={true} quickView={true} />
            </Suspense>
          );
        };

        return (
          <ClientNameCell clientId={clientId} clientName={clientName} logoUrl={record.client_logo_url ?? null}>
            {/* Plain click keeps the drawer; modified and middle clicks are the
                browser's, so the client page can open in a new tab. */}
            <Link
              id={`contact-client-link-${record.contact_name_id}`}
              href={`/msp/clients/${clientId}`}
              prefetch={false}
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                handleClientOpen();
              }}
              className="text-blue-600 hover:underline cursor-pointer truncate"
            >
              {clientName}
            </Link>
          </ClientNameCell>
        );
      },
    },
    {
      title: t('contactsPage.table.tags', { defaultValue: 'Tags' }),
      dataIndex: 'tags',
      sortable: false,
      width: '15%',
      render: (value, record): React.ReactNode => {
        if (!record.contact_name_id) return null;

        return (
          <TagManager
            entityId={record.contact_name_id}
            entityType="contact"
            permissions={tagPermissions}
            sharedChoices={{
              ...tagChoices,
              invalidate: () => {
                tagChoices.invalidate();
                if (paginated) setRefreshKey((previous) => previous + 1);
              },
            }}
            initialTags={contactTags[record.contact_name_id] || []}
            onTagsChange={(tags) => handleTagsChange(record.contact_name_id, tags)}
          />
        );
      },
    },
    {
      title: t('contactsPage.table.actions', { defaultValue: 'Actions' }),
      dataIndex: 'actions',
      sortable: false,
      width: '3%',
      render: (value, record): React.ReactNode => (
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button
              variant="ghost"
              id="contacts-actions-menu"
              size="sm"
              className="h-8 w-8 p-0"
            >
              <span className="sr-only">
                {t('contactsPage.actionsMenuSrOnly', { defaultValue: 'Open menu' })}
              </span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content 
            align="end" 
            className="bg-white rounded-md shadow-lg p-1 border border-gray-200 min-w-[120px] z-50"
          >
            <DropdownMenu.Item 
              className="px-2 py-1 text-sm cursor-pointer hover:bg-gray-100 flex items-center rounded"
              onSelect={() => handleQuickView(record)}
            >
              <ExternalLink size={14} className="mr-2" />
              {t('contactsPage.quickView', { defaultValue: 'Quick View' })}
            </DropdownMenu.Item>
            <DropdownMenu.Item 
              className="px-2 py-1 text-sm cursor-pointer hover:bg-gray-100 flex items-center rounded"
              onSelect={() => handleEditContact(record)}
            >
              <Pen size={14} className="mr-2" />
              {t('common.actions.edit', { defaultValue: 'Edit' })}
            </DropdownMenu.Item>
            <DropdownMenu.Item 
              className="px-2 py-1 text-sm cursor-pointer hover:bg-red-100 dark:hover:bg-red-950/50 text-red-600 dark:text-red-400 flex items-center rounded"
              onSelect={() => handleDeleteContact(record)}
            >
              <Trash2 size={14} className="mr-2" />
              {t('common.actions.delete', { defaultValue: 'Delete' })}
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      ),
    },
  ];

  useEffect(() => {
    const query = searchTerm.trim();
    if (paginated) {
      if (!query) {
        setCurrentPage((page) => page === 1 ? page : 1);
        setDebouncedSearch('');
        return;
      }
      const timeout = setTimeout(() => {
        setDebouncedSearch(query);
        setCurrentPage(1);
      }, 300);
      return () => clearTimeout(timeout);
    }
    if (!query) {
      setIndexedSearchContactIds(null);
      return;
    }

    setIndexedSearchContactIds(null);
    let isCancelled = false;
    const timeout = setTimeout(() => {
      searchContactListIds(query)
        .then((contactIds) => {
          if (!isCancelled) {
            setIndexedSearchContactIds(new Set(contactIds));
          }
        })
        .catch((error) => {
          console.error('Error searching contacts:', error);
          if (!isCancelled) {
            setIndexedSearchContactIds(new Set());
          }
        });
    }, 300);

    return () => {
      isCancelled = true;
      clearTimeout(timeout);
    };
  }, [paginated, searchTerm]);

  const filteredContacts = useMemo(() => {
    if (paginated) return contacts;
    const searchDigits = phoneSearchDigits(searchTerm);
    const matchesLocally = (contact: IContact) => matchesContactListText(contact, searchTerm, searchDigits);

    return contacts.filter(contact => {
      const matchesSearch = !searchTerm ||
                          (indexedSearchContactIds
                            ? indexedSearchContactIds.has(contact.contact_name_id) || matchesLocally(contact)
                            : matchesLocally(contact));
      const matchesStatus = filterStatus === 'all' ||
        (filterStatus === 'active' && !contact.is_inactive) ||
        (filterStatus === 'inactive' && contact.is_inactive);

      const matchesTags = selectedTags.length === 0 || (
        contactTags[contact.contact_name_id]?.some(tag =>
          selectedTags.includes(tag.tag_text)
        )
      );

      const matchesClient = selectedClientIds.length === 0 ||
        (!!contact.client_id && selectedClientIds.includes(contact.client_id));

      return matchesSearch && matchesStatus && matchesTags && matchesClient;
    });
  }, [contacts, paginated, searchTerm, filterStatus, selectedTags, selectedClientIds, indexedSearchContactIds, contactTags]);

  // Memoize the data transformation for DataTable
  const tableData = useMemo(() => filteredContacts.map((contact) => ({
    ...contact,
    id: contact.contact_name_id
  })), [filteredContacts]);

  const printColumns = useMemo<PrintColumnOption<IContact>[]>(() => [
    {
      key: 'full_name',
      label: t('contactsPage.table.name', { defaultValue: 'Name' }),
      header: t('contactsPage.table.name', { defaultValue: 'Name' }),
      render: (contact) => contact.full_name,
    },
    {
      key: 'created_at',
      label: t('contactsPage.table.created', { defaultValue: 'Created' }),
      header: t('contactsPage.table.created', { defaultValue: 'Created' }),
      render: (contact) => contact.created_at
        ? new Date(contact.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
        : t('common.states.na', { defaultValue: 'N/A' }),
    },
    {
      key: 'email',
      label: t('contactsPage.table.email', { defaultValue: 'Email' }),
      header: t('contactsPage.table.email', { defaultValue: 'Email' }),
      render: (contact) => contact.email || t('contactsPage.print.emptyValue', { defaultValue: '-' }),
    },
    {
      key: 'default_phone_number',
      label: t('contactsPage.table.phoneNumber', { defaultValue: 'Phone Number' }),
      header: t('contactsPage.table.phoneNumber', { defaultValue: 'Phone Number' }),
      render: (contact) => {
        const phone = contact.phone_numbers?.find((phoneNumber) => phoneNumber.is_default)
          || contact.phone_numbers?.[0];
        const formattedPhone = formatPhoneForDisplay(
          contact.default_phone_number || phone?.phone_number,
          phone?.extension
        );
        return formatPhoneLabel(formattedPhone, t('common:phone.extension', { defaultValue: 'ext.' }))
          || t('contactsPage.print.emptyValue', { defaultValue: '-' });
      },
    },
    {
      key: 'client_name',
      label: t('contactsPage.table.client', { defaultValue: 'Client' }),
      header: t('contactsPage.table.client', { defaultValue: 'Client' }),
      render: (contact) => contact.client_id
        ? getContactClientName(contact)
        : t('contactsPage.noClient', { defaultValue: 'No Client' }),
    },
    {
      key: 'tags',
      label: t('contactsPage.table.tags', { defaultValue: 'Tags' }),
      header: t('contactsPage.table.tags', { defaultValue: 'Tags' }),
      render: (contact) => {
        const tags = (printResult?.tags ?? contactTags)[contact.contact_name_id] ?? [];
        return tags.length > 0
          ? tags.map((tag) => tag.tag_text).join(', ')
          : t('contactsPage.print.emptyValue', { defaultValue: '-' });
      },
    },
    {
      key: 'status',
      label: t('contactsPage.print.columns.status', { defaultValue: 'Status' }),
      header: t('contactsPage.print.columns.status', { defaultValue: 'Status' }),
      render: (contact) => contact.is_inactive
        ? t('common.states.inactive', { defaultValue: 'Inactive' })
        : t('common.states.active', { defaultValue: 'Active' }),
    },
  ], [t, getContactClientName, contactTags, printResult]);
  const {
    selectedColumnKeys: selectedContactPrintColumnKeys,
    selectedColumns: selectedContactPrintColumns,
    setSelectedColumnKeys: setSelectedContactPrintColumnKeys,
    resetSelectedColumnKeys: resetSelectedContactPrintColumnKeys,
  } = usePrintColumnSelection('print-columns:contacts-list', printColumns);

  const [isPrintOptionsOpen, setIsPrintOptionsOpen] = useState(false);

  const { triggerPrint: triggerPrintContacts, isPreparing: isPreparingContactPrint } = usePrintAction({
    onBeforePrint: async () => {
      if (paginated) {
        const printable = await getContactListOutput(currentFilters);
        flushSync(() => setPrintResult(printable));
      }
    },
    onAfterPrint: () => setPrintResult(null),
  });
  const printRows = printResult?.contacts ?? (paginated ? [] : filteredContacts);

  if (isLoading) {
    return <ContactsSkeleton />;
  }

  return (
    <div className={contained ? 'px-6 pb-6' : 'p-6'}>
        <div className="flex justify-between items-center mb-4">
          {hideHeading
            ? <span aria-hidden="true" />
            : (
              <h1 className="text-2xl font-bold">
                {t('contactsPage.heading', { defaultValue: 'Contacts' })}
              </h1>
            )}
          <div className="flex items-center gap-2">
            <Button
              id="new-contact-dialog-button"
              onClick={openQuickAddContact}
            >
              {t('contactsPage.addContact', { defaultValue: '+ Add Contact' })}
            </Button>
            <DropdownMenu.Root>
              <Tooltip content={t('contactsPage.shareTooltip', { defaultValue: 'Print, import and export' })}>
                <DropdownMenu.Trigger asChild>
                  <Button
                    id="contacts-actions-button"
                    variant="outline"
                    size="default"
                    className="w-10 px-0"
                    aria-label={t('contactsPage.shareTooltip', { defaultValue: 'Print, import and export' })}
                  >
                    <Share2 className="h-4 w-4" />
                  </Button>
                </DropdownMenu.Trigger>
              </Tooltip>
              <StyledDropdownMenuContent align="end" className="w-56">
                <StyledDropdownMenuItem
                  onSelect={(event) => { event.preventDefault(); void triggerPrintContacts(); }}
                  disabled={isPreparingContactPrint}
                  className="gap-2"
                >
                  <Printer className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                  <span className="flex-1">{t('actions.print', { defaultValue: 'Print' })}</span>
                </StyledDropdownMenuItem>
                <StyledDropdownMenuItem
                  onSelect={(event) => { event.preventDefault(); setIsPrintOptionsOpen(true); }}
                  className="gap-2"
                >
                  <Settings2 className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                  <span className="flex-1">{t('actions.printOptions', { defaultValue: 'Print options' })}</span>
                </StyledDropdownMenuItem>
                <StyledDropdownMenuSeparator />
                <StyledDropdownMenuItem
                  onSelect={() => setIsImportDialogOpen(true)}
                  className="gap-2"
                >
                  <Upload className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                  <span className="flex-1">{t('common.actions.uploadCsv', { defaultValue: 'Upload CSV' })}</span>
                </StyledDropdownMenuItem>
                <StyledDropdownMenuItem
                  onSelect={() => void handleExportToCSV()}
                  className="gap-2"
                >
                  <CloudDownload className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                  <span className="flex-1">{t('common.actions.downloadCsv', { defaultValue: 'Download CSV' })}</span>
                </StyledDropdownMenuItem>
              </StyledDropdownMenuContent>
            </DropdownMenu.Root>
          </div>
        </div>
        <div className="bg-white shadow rounded-lg p-4">
          <ReflectionContainer id='filters'>
            <div className="flex items-center mb-4 gap-4">
                <SearchInput
                  id='filter-contacts'
                  placeholder={t('contactsPage.searchPlaceholder', {
                    defaultValue: 'Search contacts, notes, and interactions'
                  })}
                  className="w-64"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  onClear={() => setSearchTerm('')}
                />

                <TagFilter
                  tags={tagChoices.tags ?? []}
                  onOpen={tagChoices.load}
                  selectedTags={selectedTags}
                  onToggleTag={(tag: string) => {
                    setCurrentPage(1);
                    setSelectedTags(prev => prev.includes(tag)
                      ? prev.filter(t => t !== tag)
                      : [...prev, tag]);
                  }}
                  onClearTags={() => { setSelectedTags([]); setCurrentPage(1); }}
                />

                <AsyncClientPicker
                  id="contacts-client-filter"
                  selectedClientIds={selectedClientIds}
                  onSelectedClientIdsChange={handleClientFilterChange}
                  placeholder={t('contactsPage.clientFilter.placeholder', { defaultValue: 'All clients' })}
                  fitContent
                  triggerButtonClassName="max-w-[16rem]"
                />

                <CustomSelect
                  id='filter-status'
                  value={filterStatus}
                  onValueChange={(value) => {
                    setCurrentPage(1);
                    setFilterStatus(value as 'all' | 'active' | 'inactive');
                  }}
                  options={statusOptions}
                  className="min-w-[180px]"
                />
                <Button
                  id="reset-filters-button"
                  variant="ghost"
                  size="sm"
                  className={`shrink-0 flex items-center gap-1 ${isFiltered ? 'text-gray-500 hover:text-gray-700' : 'invisible'}`}
                  onClick={() => {
                    setSearchTerm('');
                    setSelectedTags([]);
                    setSelectedClientIds([]);
                    setCurrentPage(1);
                    setFilterStatus('active');
                  }}
                  disabled={!isFiltered}
                >
                  <XCircle className="h-4 w-4" />
                  {t('contactsPage.resetFilters', { defaultValue: 'Reset' })}
                </Button>
                <div className="ml-auto shrink-0">
                  <ListViewPicker id="contacts-view-picker" controller={listViews} />
                </div>
            </div>
          </ReflectionContainer>
          {loadError && (
            <Alert id="contacts-load-error" variant="destructive">
              <AlertDescription>
                {t('contactsPage.loadFailed', { defaultValue: 'Could not load contacts.' })}
              </AlertDescription>
            </Alert>
          )}
          <ShortcutActiveRegion id="contacts-shortcut-region" className="outline-none">
            <div aria-busy={pageLoading}>
              <DataTable
                key={paginated ? 'server-pagination' : `${currentPage}-${pageSize}`}
                id="contacts-table"
                persistPageSize={false}
                data={tableData}
                columns={columns}
                pagination={true}
                currentPage={currentPage}
                onPageChange={handlePageChange}
                pageSize={paginated ? Math.min(pageSize, 100) : pageSize}
                totalItems={paginated ? result?.totalCount : undefined}
                onItemsPerPageChange={handlePageSizeChange}
                sortBy={sortBy}
                sortDirection={sortDirection}
                onSortChange={handleSortChange}
                manualSorting={true}
                columnSizing={columnSizing}
                onColumnSizingChange={setColumnSizing}
              />
            </div>
          </ShortcutActiveRegion>
          {(!paginated || printResult) && <div className="app-print-root app-print-only">
            <PrintableTable
              title={t('contactsPage.print.title', { defaultValue: 'Contacts' })}
              subtitle={t('contactsPage.print.subtitle', {
                count: printRows.length,
                defaultValue: '{{count}} contacts',
              })}
              rows={printRows}
              columns={selectedContactPrintColumns}
              getRowKey={(contact) => contact.contact_name_id}
              emptyMessage={t('contactsPage.print.noContacts', { defaultValue: 'No contacts to print' })}
            />
          </div>}
          <PrintOptionsDialog
            id="contacts-print-options-dialog"
            open={isPrintOptionsOpen}
            onOpenChange={setIsPrintOptionsOpen}
            title={t('contactsPage.print.optionsDialog.title', { defaultValue: 'Print options' })}
            description={t('contactsPage.print.optionsDialog.description', {
              defaultValue: 'Choose which columns to include when printing contacts.',
            })}
            columns={printColumns}
            selectedColumnKeys={selectedContactPrintColumnKeys}
            onSelectedColumnKeysChange={setSelectedContactPrintColumnKeys}
            onReset={resetSelectedContactPrintColumnKeys}
            onPrint={() => triggerPrintContacts()}
            isPrinting={isPreparingContactPrint}
          />
        </div>
        <Suspense fallback={null}>
          {isQuickAddOpen && (
            <QuickAddContact
              isOpen={isQuickAddOpen}
              onClose={() => setIsQuickAddOpen(false)}
              onContactAdded={handleContactAdded}
              selectedClientId={preSelectedClientId}
            />
          )}
          {isImportDialogOpen && (
            <ContactsImportDialog
              isOpen={isImportDialogOpen}
              onClose={() => setIsImportDialogOpen(false)}
              onImportComplete={handleImportComplete}
            />
          )}
        </Suspense>

        {/* ConfirmationDialog for Delete */}
        <DeleteEntityDialog
          id="delete-contact-dialog"
          isOpen={isDeleteDialogOpen}
          onClose={resetDeleteState}
          onConfirmDelete={confirmDelete}
          onAlternativeAction={handleDeleteAlternativeAction}
          entityName={
            contactToDelete?.full_name
            || t('contactsPage.thisContact', { defaultValue: 'this contact' })
          }
          validationResult={deleteValidation}
          isValidating={isDeleteValidating}
          isDeleting={isDeleteProcessing}
        />

        <ConfirmationDialog
          id="last-usage-phone-types-dialog"
          isOpen={lastUsagePhoneTypes.length > 0}
          onClose={handleKeepPhoneTypes}
          onConfirm={handleConfirmDeletePhoneTypes}
          onCancel={handleKeepPhoneTypes}
          title={t('contactsPage.lastPhoneTypeUsage.title', {
            defaultValue: 'Last Phone Type Usage'
          })}
          message={t('contactsPage.lastPhoneTypeUsage.message', {
            defaultValue:
              'The following custom phone types are no longer used by any contact: {{labels}}. Delete the type definitions, or keep them for future use?',
            count: lastUsagePhoneTypes.length,
            labels: lastUsagePhoneTypes.map(type => `"${type.label}"`).join(', ')
          })}
          confirmLabel={t('contactsPage.lastPhoneTypeUsage.deleteType', {
            defaultValue: 'Delete Type'
          })}
          thirdButtonLabel={t('contactsPage.lastPhoneTypeUsage.keepType', {
            defaultValue: 'Keep Type'
          })}
          cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        />
      </div>
  );
};

export default Contacts;
