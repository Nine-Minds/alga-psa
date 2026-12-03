'use client';

import React, { useCallback, useMemo, useState } from 'react';
import type { IContactGroup } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ContactGroupCreateDialog } from './ContactGroupCreateDialog';
import { ContactGroupsTable } from './groups/ContactGroupsTable';
import { filterContactGroups, type ContactGroupStatusFilter } from './groups/contactGroupFilters';

interface ContactGroupsProps {
  initialGroups: IContactGroup[];
  /** True when a parent shell (the Individuals/Groups tabs) already shows the heading. */
  hideHeading?: boolean;
  /** True when the parent shell owns the page padding. */
  contained?: boolean;
}

/**
 * The sidebar Groups screen: every contact group the caller can see, across
 * all clients. The page seeds the first render from a server action; the
 * shared table loads members on expand and opens quick view/edit in the drawer.
 */
export default function ContactGroups({ initialGroups, hideHeading = false, contained = false }: ContactGroupsProps) {
  const { t } = useTranslation('msp/contacts');
  const [groups, setGroups] = useState<IContactGroup[]>(initialGroups);
  const [statusFilter, setStatusFilter] = useState<ContactGroupStatusFilter>('active');
  const [searchTerm, setSearchTerm] = useState('');
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filteredGroups = useMemo(
    () => filterContactGroups(groups, { status: statusFilter, search: searchTerm }),
    [groups, searchTerm, statusFilter],
  );

  const handleGroupChanged = useCallback((updated: IContactGroup) => {
    setGroups((prev) => prev.map((group) => (
      group.group_id === updated.group_id
        ? { ...group, ...updated, client_name: updated.client_name ?? group.client_name, client_logo_url: group.client_logo_url }
        : group
    )));
  }, []);

  const handleGroupDeleted = useCallback((groupId: string) => {
    setGroups((prev) => prev.filter((group) => group.group_id !== groupId));
  }, []);

  return (
    <div className={contained ? 'px-6 pb-6' : 'p-6'}>
      <div className="flex justify-between items-center mb-4">
        {hideHeading
          ? <span aria-hidden="true" />
          : <h1 className="text-2xl font-bold">{t('contactGroupsPage.heading', { defaultValue: 'Groups' })}</h1>}
        <Button id="add-new-contact-group-btn" onClick={() => { setError(null); setIsCreateOpen(true); }}>
          {t('clientContactGroupsList.actions.addGroup', { defaultValue: 'Add group' })}
        </Button>
      </div>
      {error && !isCreateOpen && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="bg-[rgb(var(--color-card))] shadow rounded-lg p-4">
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <CustomSelect
            id="contact-groups-status-filter"
            value={statusFilter}
            onValueChange={(value) => setStatusFilter(value as ContactGroupStatusFilter)}
            options={[
              { value: 'active', label: t('clientContactGroupsList.filter.active', { defaultValue: 'Active groups' }) },
              { value: 'inactive', label: t('clientContactGroupsList.filter.inactive', { defaultValue: 'Inactive groups' }) },
              { value: 'all', label: t('clientContactGroupsList.filter.all', { defaultValue: 'All groups' }) },
            ]}
            className="min-w-[180px]"
          />
          <SearchInput
            id="contact-groups-search"
            placeholder={t('contactGroupsPage.searchPlaceholder', { defaultValue: 'Search groups and clients...' })}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onClear={() => setSearchTerm('')}
            className="w-64"
          />
        </div>
        <ContactGroupsTable
          idPrefix="contact-groups"
          groups={filteredGroups}
          showClientColumn
          onGroupChanged={handleGroupChanged}
          onGroupDeleted={handleGroupDeleted}
          onError={setError}
        />
      </div>

      <ContactGroupCreateDialog
        isOpen={isCreateOpen}
        error={error}
        onClose={() => setIsCreateOpen(false)}
        onCreated={(created) => {
          setIsCreateOpen(false);
          setGroups((prev) => [created, ...prev]);
        }}
      />
    </div>
  );
}