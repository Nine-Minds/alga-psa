'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ColumnDefinition, IContact, IInteraction, IInteractionType } from '@alga-psa/types';
import type { IUser } from '@shared/interfaces/user.interfaces';
import {
  getAllInteractionTypes,
  getInteractionStatuses,
  getInteractionsPage,
  getClientById,
} from '@alga-psa/clients/actions';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { useClientNames } from '@alga-psa/ui/hooks';
import { useClientDrawer, useDrawer } from '@alga-psa/ui';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import ClientAvatar from '@alga-psa/ui/components/ClientAvatar';
import ContactAvatar from '@alga-psa/ui/components/ContactAvatar';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ListCard } from '@alga-psa/ui/components/ListToolbar';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import {
  clientFilter,
  contactFilter,
  dateRangeFilter,
  selectFilter,
  userFilter,
} from '@alga-psa/ui/components/ListFilters';
import InteractionIcon from '@alga-psa/ui/components/InteractionIcon';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import InteractionDetails from './InteractionDetails';
import { QuickAddInteraction } from './QuickAddInteraction';
import ClientQuickView from '../clients/ClientQuickView';
import QuickAddContact from '../contacts/QuickAddContact';
import { useContactQuickViewDrawer } from '../contacts/bento/useContactQuickViewDrawer';

interface OverallInteractionsFeedProps {
  users: IUser[];
  contacts: IContact[];
  onOpenUser?: (userId: string, onUpdate?: () => void) => void;
}

type InteractionTableRow = IInteraction & { id: string };

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

// Match the compact, colored-dot status pills used by the ticket dashboard.
const STATUS_PILL_HUES = [
  'var(--color-primary-500)',
  'var(--color-secondary-500)',
  'var(--color-accent-500)',
  'var(--color-primary-700)',
  'var(--color-secondary-700)',
  'var(--color-accent-700)',
  'var(--color-text-500)',
] as const;

const hashStatus = (value: string): number => {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash);
};

function InteractionStatusPill({ name, isClosed }: { name?: string; isClosed?: boolean }) {
  if (!name) return <span className="text-[rgb(var(--color-text-400))]">—</span>;

  const hue = isClosed
    ? 'var(--color-status-success)'
    : STATUS_PILL_HUES[hashStatus(name) % STATUS_PILL_HUES.length];

  return (
    <span
      className="inline-flex min-w-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium text-[rgb(var(--color-text-700))]"
      style={{ backgroundColor: `rgb(${hue} / 0.14)`, borderColor: `rgb(${hue} / 0.30)` }}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: `rgb(${hue})` }} />
      <span className="truncate">{name}</span>
    </span>
  );
}

function EntityLinkCell({
  id,
  name,
  ariaLabel,
  avatar,
  onOpen,
}: {
  id: string;
  name: string | null | undefined;
  ariaLabel: string;
  avatar: React.ReactNode;
  onOpen?: () => void;
}) {
  if (!name) return <span className="text-[rgb(var(--color-text-400))]">—</span>;

  const content = (
    <span className="flex min-w-0 items-center gap-toolbar">
      {avatar}
      <span className="truncate font-medium transition-colors group-hover:text-[rgb(var(--color-primary-700))]">
        {name}
      </span>
    </span>
  );

  if (!onOpen) return content;

  return (
    <button
      id={id}
      type="button"
      aria-label={ariaLabel}
      className="group block max-w-full border-0 bg-transparent p-0 text-left text-[rgb(var(--color-text-700))]"
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
    >
      {content}
    </button>
  );
}

export default function OverallInteractionsFeed({
  users,
  contacts,
  onOpenUser,
}: OverallInteractionsFeedProps) {
  const { t } = useTranslation('msp/clients');
  const { openDrawer } = useDrawer();
  const clientDrawer = useClientDrawer();
  const openContactDrawer = useContactQuickViewDrawer();
  const latestRequestRef = useRef(0);
  const [interactions, setInteractions] = useState<IInteraction[]>([]);
  const [total, setTotal] = useState(0);
  const [totalExact, setTotalExact] = useState(true);
  const cursorsRef = useRef<{ filters: string; byPage: Record<number, string | null> }>({ filters: '', byPage: {} });
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [interactionTypes, setInteractionTypes] = useState<IInteractionType[]>([]);
  const [statuses, setStatuses] = useState<Array<{ status_id: string; name: string }>>([]);
  const [allContacts, setAllContacts] = useState(contacts);
  const [isQuickAddContactOpen, setIsQuickAddContactOpen] = useState(false);
  const [isQuickAddInteractionOpen, setIsQuickAddInteractionOpen] = useState(false);
  const [userAvatarUrls, setUserAvatarUrls] = useState<Record<string, string | null>>({});

  useEffect(() => {
    setAllContacts(contacts);
  }, [contacts]);

  const list = useListController({
    id: 'overall-interactions',
    search: { placeholder: t('interactions.feed.searchPlaceholder', { defaultValue: 'Search interactions' }) },
    filters: [
      selectFilter({
        key: 'typeId',
        name: t('interactions.overall.columns.type', { defaultValue: 'Type' }),
        options: [
          { value: 'all', label: t('interactions.feed.allTypes', { defaultValue: 'All types' }) },
          ...interactionTypes.map((type) => ({ value: type.type_id, label: type.type_name })),
        ],
        optionsLoadLater: true,
        all: 'all',
      }),
      userFilter({
        key: 'userId',
        name: t('interactions.overall.columns.user', { defaultValue: 'User' }),
        anyone: t('interactions.overall.allUsers', { defaultValue: 'All users' }),
        users,
        getUserAvatarUrlsBatch: getUserAvatarUrlsBatchAction,
      }),
      clientFilter({ key: 'clientId', name: t('interactions.overall.columns.client', { defaultValue: 'Client' }), offers: 'all' }),
      contactFilter({
        key: 'contactId',
        name: t('interactions.overall.columns.contact', { defaultValue: 'Contact' }),
        contacts: allContacts,
        clientKey: 'clientId',
        onAddNew: () => setIsQuickAddContactOpen(true),
      }),
      selectFilter({
        key: 'statusId',
        name: t('interactions.overall.columns.status', { defaultValue: 'Status' }),
        options: [
          { value: 'all', label: t('interactions.overall.allStatuses', { defaultValue: 'All statuses' }) },
          ...statuses.map((status) => ({ value: status.status_id, label: status.name })),
        ],
        optionsLoadLater: true,
        all: 'all',
      }),
      dateRangeFilter({ key: 'date', name: t('interactions.overall.columns.date', { defaultValue: 'Date' }), time: true }),
    ],
    // The contacts on offer follow the client.
    adjust: (next, previous) => (next.clientId === previous.clientId ? next : { ...next, contactId: '' }),
  });
  const { query } = list;
  const selectedClient = query.values.clientId;

  useEffect(() => {
    void Promise.all([getAllInteractionTypes(), getInteractionStatuses()])
      .then(([typesResult, statusesResult]) => {
        if (!isReturnedActionError(typesResult)) {
          setInteractionTypes([...typesResult].sort((a, b) => a.type_name.localeCompare(b.type_name)));
        }
        if (!isReturnedActionError(statusesResult)) {
          setStatuses(statusesResult);
        }
      })
      .catch((error) => console.error('Error loading interaction filter options:', error));
  }, []);

  useEffect(() => {
    const requestId = ++latestRequestRef.current;
    setIsLoading(true);
    setLoadError(null);

    const { userId, contactId, clientId, statusId, typeId, date } = query.values;
    const search = query.search.trim();
    const filters = {
      search: search || undefined,
      userId: userId || undefined,
      contactId: contactId || undefined,
      clientId: clientId || undefined,
      statusId: statusId === 'all' ? undefined : statusId,
      typeId: typeId === 'all' ? undefined : typeId,
      dateFrom: date.from ? new Date(date.from) : undefined,
      dateTo: date.to ? new Date(date.to) : undefined,
      pageSize: query.pageSize,
    };
    // A cursor only leads on within the same filters and page size.
    const filtersKey = JSON.stringify(filters);
    if (cursorsRef.current.filters !== filtersKey) cursorsRef.current = { filters: filtersKey, byPage: {} };
    const cursors = cursorsRef.current.byPage;

    void getInteractionsPage({ ...filters, page: query.page, cursor: cursors[query.page] ?? undefined })
      .then((result) => {
        if (requestId !== latestRequestRef.current) return;
        if (isReturnedActionError(result)) {
          setInteractions([]);
          setTotal(0);
          setTotalExact(false);
          setLoadError(getErrorMessage(result));
          return;
        }
        setInteractions(result.interactions);
        setTotal(result.total);
        setTotalExact(result.totalExact);
        cursors[query.page + 1] = result.nextCursor ?? null;
        setHasMore(result.hasMore ?? false);
      })
      .catch((error) => {
        if (requestId !== latestRequestRef.current) return;
        console.error('Error fetching interactions:', error);
        setInteractions([]);
        setTotal(0);
        setTotalExact(false);
        setLoadError(t('interactions.feed.loadFailed', {
          defaultValue: 'Interactions could not be loaded. Please try again.',
        }));
      })
      .finally(() => {
        if (requestId === latestRequestRef.current) setIsLoading(false);
      });
  }, [query, reloadVersion, t]);

  useEffect(() => {
    const visibleUserIds = Array.from(new Set(interactions.map((interaction) => interaction.user_id).filter(Boolean)));
    const tenant = interactions[0]?.tenant
      ?? users.find((user) => visibleUserIds.includes(user.user_id))?.tenant;
    if (!tenant || visibleUserIds.length === 0) return;

    let cancelled = false;
    void getUserAvatarUrlsBatchAction(visibleUserIds, tenant)
      .then((avatarMap) => {
        if (!cancelled) setUserAvatarUrls(Object.fromEntries(avatarMap));
      })
      .catch((error) => console.error('Error loading interaction user avatars:', error));

    return () => {
      cancelled = true;
    };
  }, [interactions, users]);

  const refreshInteractions = useCallback(() => {
    setReloadVersion((version) => version + 1);
  }, []);

  const handleInteractionClick = useCallback((interaction: IInteraction) => {
    openDrawer(
      <InteractionDetails
        interaction={interaction}
        onInteractionDeleted={refreshInteractions}
        onInteractionUpdated={refreshInteractions}
      />,
    );
  }, [openDrawer, refreshInteractions]);

  // Logos for the clients on the visible page, by id. The tenant's client list is never loaded.
  const pageClientIds = useMemo(
    () => Array.from(new Set(interactions.map((interaction) => interaction.client_id).filter((id): id is string => !!id))),
    [interactions],
  );
  const { clients: clientsById } = useClientNames(pageClientIds, searchClientsForPicker);
  const contactsById = useMemo(
    () => new Map(allContacts.map((contact) => [contact.contact_name_id, contact])),
    [allContacts],
  );
  const usersById = useMemo(
    () => new Map(users.map((user) => [user.user_id, user])),
    [users],
  );

  const handleClientClick = useCallback((clientId: string) => {
    if (clientDrawer) {
      clientDrawer.openClientDrawer(clientId);
      return;
    }

    void getClientById(clientId).then((client) => {
      if (client) {
        openDrawer(<ClientQuickView client={client} isInDrawer quickView />);
      }
    }).catch((error) => {
      console.error('Error fetching client details:', error);
    });
  }, [clientDrawer, openDrawer]);

  const columns = useMemo<ColumnDefinition<InteractionTableRow>[]>(() => [
    {
      title: t('interactions.overall.columns.title', { defaultValue: 'Title' }),
      dataIndex: 'title',
      kind: 'name',
      sortable: false,
      render: (value, interaction) => (
        <div className="flex min-w-0 items-start gap-toolbar">
          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))]">
            <InteractionIcon icon={interaction.icon} typeName={interaction.type_name} />
          </span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <button
              id={`overall-interaction-title-${interaction.interaction_id}`}
              type="button"
              aria-label={t('interactions.overall.openInteraction', {
                defaultValue: 'Open interaction {{title}}',
                title: value || interaction.type_name,
              })}
              className="max-w-full truncate border-0 bg-transparent p-0 text-left font-semibold text-[rgb(var(--color-text-900))] hover:text-[rgb(var(--color-primary-700))]"
              onClick={(event) => {
                event.stopPropagation();
                handleInteractionClick(interaction);
              }}
            >
              {value || '—'}
            </button>
            <span className="truncate text-[11px] capitalize leading-tight text-[rgb(var(--color-text-500))]">
              {interaction.type_name || '—'}
            </span>
          </span>
        </div>
      ),
    },
    {
      title: t('interactions.overall.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'status_name',
      kind: 'status',
      keep: 5,
      sortable: false,
      render: (_value, interaction) => (
        <InteractionStatusPill name={interaction.status_name} isClosed={interaction.is_status_closed} />
      ),
    },
    {
      title: t('interactions.overall.columns.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name',
      kind: 'person',
      keep: 1,
      sortable: false,
      render: (_value, interaction) => {
        const client = interaction.client_id ? clientsById[interaction.client_id] : undefined;
        const name = client?.client_name ?? interaction.client_name;
        return (
          <EntityLinkCell
            id={`overall-interaction-client-${interaction.interaction_id}`}
            name={name}
            ariaLabel={t('interactions.overall.openClient', {
              defaultValue: 'Open client {{name}}',
              name,
            })}
            avatar={name && interaction.client_id ? (
              <ClientAvatar
                clientId={interaction.client_id}
                clientName={name}
                logoUrl={client?.logoUrl ?? null}
                size="xs"
              />
            ) : null}
            onOpen={interaction.client_id ? () => handleClientClick(interaction.client_id!) : undefined}
          />
        );
      },
    },
    {
      title: t('interactions.overall.columns.contact', { defaultValue: 'Contact' }),
      dataIndex: 'contact_name',
      kind: 'person',
      keep: 3,
      sortable: false,
      render: (_value, interaction) => {
        const contact = interaction.contact_name_id ? contactsById.get(interaction.contact_name_id) : undefined;
        const name = contact?.full_name ?? interaction.contact_name;
        return (
          <EntityLinkCell
            id={`overall-interaction-contact-${interaction.interaction_id}`}
            name={name}
            ariaLabel={t('interactions.overall.openContact', {
              defaultValue: 'Open contact {{name}}',
              name,
            })}
            avatar={name && interaction.contact_name_id ? (
              <ContactAvatar
                contactId={interaction.contact_name_id}
                contactName={name}
                avatarUrl={contact?.avatarUrl ?? null}
                size="xs"
              />
            ) : null}
            onOpen={interaction.contact_name_id
              ? () => void openContactDrawer(interaction.contact_name_id!, { onChangesSaved: refreshInteractions })
              : undefined}
          />
        );
      },
    },
    {
      title: t('interactions.overall.columns.user', { defaultValue: 'User' }),
      dataIndex: 'user_name',
      kind: 'person',
      keep: 4,
      sortable: false,
      render: (_value, interaction) => {
        const user = usersById.get(interaction.user_id);
        const fullName = [user?.first_name, user?.last_name].filter(Boolean).join(' ');
        const name = fullName || interaction.user_name;
        return (
          <EntityLinkCell
            id={`overall-interaction-user-${interaction.interaction_id}`}
            name={name}
            ariaLabel={t('interactions.overall.openUser', {
              defaultValue: 'Open user {{name}}',
              name,
            })}
            avatar={name ? (
              <UserAvatar
                userId={interaction.user_id}
                userName={name}
                avatarUrl={userAvatarUrls[interaction.user_id] ?? null}
                size="xs"
              />
            ) : null}
            onOpen={onOpenUser ? () => onOpenUser(interaction.user_id, refreshInteractions) : undefined}
          />
        );
      },
    },
    {
      title: t('interactions.overall.columns.date', { defaultValue: 'Date' }),
      dataIndex: 'interaction_date',
      kind: 'date',
      keep: 2,
      sortable: false,
      render: (value) => {
        if (!value) return <span className="text-[rgb(var(--color-text-400))]">—</span>;
        const date = new Date(value);
        return (
          <span className="flex flex-col leading-tight">
            <span className="font-medium text-[rgb(var(--color-text-700))]">
              {date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
            </span>
            <span className="text-[11px] text-[rgb(var(--color-text-400))]">
              {date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
            </span>
          </span>
        );
      },
    },
  ], [clientsById, contactsById, handleClientClick, handleInteractionClick, onOpenUser, openContactDrawer, refreshInteractions, t, userAvatarUrls, usersById]);

  const tableData = useMemo<InteractionTableRow[]>(
    () => interactions.map((interaction) => ({ ...interaction, id: interaction.interaction_id })),
    [interactions],
  );

  return (
    <ListCard role="region" className="overflow-hidden" id="overall-interactions-feed" aria-label={t('interactions.overall.title', { defaultValue: 'Recent interactions' })}>
      <div className="border-b border-[rgb(var(--color-border-200))] p-tile" data-list-toolbar>
        <ListFilterToolbar
          controller={list}
          end={
            <CreateButton
              id="overall-interactions-add"
              onClick={() => setIsQuickAddInteractionOpen(true)}
              label={t('interactions.feed.newInteraction', { defaultValue: 'New interaction' })}
            />
          }
        />
      </div>

      {loadError ? <p className="m-card-x rounded border border-red-200 bg-red-50 p-tile text-sm text-red-700" role="alert">{loadError}</p> : null}
      {isLoading ? (
        <p className="p-card text-sm text-[rgb(var(--color-text-500))]" id="overall-interactions-loading">{t('interactions.overall.loading', { defaultValue: 'Loading interactions…' })}</p>
      ) : (
        <>
          {tableData.length === 0 ? (
            <p className="p-card text-sm text-[rgb(var(--color-text-500))]" id="overall-interactions-empty">
              {hasMore
                ? t('interactions.overall.incompleteEmpty', { defaultValue: 'More interactions remain to search.' })
                : t('interactions.overall.empty', { defaultValue: 'No interactions match these filters.' })}
            </p>
          ) : null}
          {(tableData.length > 0 || hasMore || query.page > 1) ? (
            <DataTable
              id="overall-interactions-table"
              data={tableData}
              columns={columns}
              pagination
              {...list.paging}
              totalItems={total}
              totalItemsExact={totalExact}
              hasMorePages={hasMore}
              rowClassName={() => 'cursor-pointer outline-none focus:outline-none focus-visible:outline-none focus-within:outline-none hover:!bg-table-hover'}
              onRowClick={handleInteractionClick}
            />
          ) : null}
        </>
      )}

      <QuickAddContact
        isOpen={isQuickAddContactOpen}
        onClose={() => setIsQuickAddContactOpen(false)}
        onContactAdded={(newContact) => {
          setAllContacts((previousContacts) => [
            ...previousContacts.filter((contact) => contact.contact_name_id !== newContact.contact_name_id),
            newContact,
          ]);
          list.setFilter('contactId', newContact.contact_name_id);
          setIsQuickAddContactOpen(false);
        }}
        selectedClientId={selectedClient || undefined}
      />
      <QuickAddInteraction
        id="overall-interactions-quick-add"
        isOpen={isQuickAddInteractionOpen}
        onClose={() => setIsQuickAddInteractionOpen(false)}
        onInteractionAdded={() => {
          setIsQuickAddInteractionOpen(false);
          refreshInteractions();
        }}
      />
    </ListCard>
  );
}
