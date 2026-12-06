'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { IContactGroup } from '@alga-psa/types';
import { getContactGroupsByClient } from '@alga-psa/clients/actions';
import { Button } from '@alga-psa/ui/components/Button';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ContactGroupCreateDialog } from './ContactGroupCreateDialog';
import { ContactGroupsTable } from './groups/ContactGroupsTable';
import { filterContactGroups, type ContactGroupStatusFilter } from './groups/contactGroupFilters';

interface ClientContactGroupsListProps {
  clientId: string;
  /** Default country for member phone display, from the parent client. */
  locationCountryCode?: string;
}

const isActionErrorValue = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * The client's contact groups. The list costs one scoped group query plus one
 * batched member-count query; the shared table fetches members only for rows
 * the user expands, so forty groups never cost forty member queries up front.
 */
const ClientContactGroupsList: React.FC<ClientContactGroupsListProps> = ({ clientId, locationCountryCode }) => {
  const { t } = useTranslation('msp/contacts');
  const [groups, setGroups] = useState<IContactGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<ContactGroupStatusFilter>('active');
  const [searchTerm, setSearchTerm] = useState('');
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const includeInactive = statusFilter !== 'active';

  const refreshGroups = useCallback(async () => {
    try {
      const data = await getContactGroupsByClient(clientId, includeInactive);
      if (isActionErrorValue(data)) {
        setLoadError(getErrorMessage(data));
        return;
      }
      setGroups(data as IContactGroup[]);
      setLoadError(null);
    } catch (err) {
      console.error('Error loading contact groups:', err);
      setLoadError(t('clientContactGroupsList.errors.load', { defaultValue: 'Failed to load groups. Please try again.' }));
    }
  }, [clientId, includeInactive, t]);

  useEffect(() => {
    setLoading(true);
    refreshGroups().finally(() => setLoading(false));
  }, [refreshGroups]);

  const filteredGroups = useMemo(
    () => filterContactGroups(groups, { status: statusFilter, search: searchTerm }),
    [groups, searchTerm, statusFilter],
  );

  const handleGroupChanged = useCallback((updated: IContactGroup) => {
    setGroups((prev) => prev.map((group) => (
      group.group_id === updated.group_id ? { ...group, ...updated } : group
    )));
  }, []);

  const handleGroupDeleted = useCallback((groupId: string) => {
    setGroups((prev) => prev.filter((group) => group.group_id !== groupId));
  }, []);

  if (loading) {
    return (
      <div className="animate-pulse flex flex-col space-y-4 w-full">
        <div className="h-8 bg-[rgb(var(--color-border-100))] rounded w-1/4"></div>
        <div className="h-12 bg-[rgb(var(--color-border-100))] rounded w-full"></div>
        <div className="space-y-2">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-10 bg-[rgb(var(--color-border-100))] rounded w-full"></div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {(loadError || (error && !isCreateOpen)) && (
        <Alert variant="destructive">
          <AlertDescription>{loadError ?? error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <CustomSelect
            id="contact-group-status-filter"
            value={statusFilter}
            onValueChange={(value) => setStatusFilter(value as ContactGroupStatusFilter)}
            options={[
              { value: 'active', label: t('clientContactGroupsList.filter.active', { defaultValue: 'Active groups' }) },
              { value: 'inactive', label: t('clientContactGroupsList.filter.inactive', { defaultValue: 'Inactive groups' }) },
              { value: 'all', label: t('clientContactGroupsList.filter.all', { defaultValue: 'All groups' }) },
            ]}
          />
          <SearchInput
            id="client-contact-groups-search"
            placeholder={t('clientContactGroupsList.filter.searchPlaceholder', { defaultValue: 'Search groups...' })}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onClear={() => setSearchTerm('')}
            className="w-full"
            containerClassName="w-[220px]"
          />
        </div>
        <Button id="add-new-contact-group-btn" onClick={() => { setError(null); setIsCreateOpen(true); }}>
          {t('clientContactGroupsList.actions.addGroup', { defaultValue: 'Add group' })}
        </Button>
      </div>

      <ContactGroupsTable
        idPrefix="client-contact-groups"
        groups={filteredGroups}
        defaultCountry={locationCountryCode}
        onGroupChanged={handleGroupChanged}
        onGroupDeleted={handleGroupDeleted}
        onError={setError}
      />

      <ContactGroupCreateDialog
        isOpen={isCreateOpen}
        clientId={clientId}
        error={error}
        onClose={() => setIsCreateOpen(false)}
        onCreated={async () => {
          setIsCreateOpen(false);
          await refreshGroups();
        }}
      />
    </div>
  );
};

export default ClientContactGroupsList;