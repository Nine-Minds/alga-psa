'use client';

import type { DocumentFilters } from '@alga-psa/types';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { IUser } from '@alga-psa/types';
import { Card } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { ArrowDown, ArrowUp, Eye } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import AssociatedEntityPicker from './AssociatedEntityPicker';

interface DocumentFiltersProps {
  filters: DocumentFilters;
  onFiltersChange: (filters: DocumentFilters) => void;
  onClearFilters: () => void;
  entityTypeOptions: SelectOption[];
  allUsersData: IUser[];
  onShowAllDocuments?: () => void;
  showAllDocumentsButton?: boolean;
}

// Define default sort orders for each field
const defaultSortOrders: Record<string, 'asc' | 'desc'> = {
  'updated_at': 'desc',      // Newest first
  'document_name': 'asc',    // A-Z
  'file_size': 'desc',       // Largest first
  'created_by_full_name': 'asc'  // A-Z
};

export default function DocumentFilters({
  filters,
  onFiltersChange,
  onClearFilters,
  entityTypeOptions,
  allUsersData,
  onShowAllDocuments,
  showAllDocumentsButton = false
}: DocumentFiltersProps) {
  const { t } = useTranslation('common');

  const documentTypes = useMemo<SelectOption[]>(
    () => [
      { value: 'all', label: t('documents.filters.typeOptions.all', 'All document types') },
      { value: 'application/pdf', label: t('documents.filters.typeOptions.pdf', 'PDF') },
      { value: 'image', label: t('documents.filters.typeOptions.image', 'Images') },
      { value: 'text', label: t('documents.filters.typeOptions.text', 'Documents') },
      { value: 'video', label: t('documents.filters.typeOptions.video', 'Video') },
      { value: 'application', label: t('documents.filters.typeOptions.other', 'Other') }
    ],
    [t]
  );

  const clientVisibilityOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'all', label: t('documents.filters.clientVisibility.all', 'All') },
      { value: 'visible', label: t('documents.filters.clientVisibility.visible', 'Client visible') },
      { value: 'hidden', label: t('documents.filters.clientVisibility.hidden', 'Internal only') },
    ],
    [t]
  );

  const sortOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'updated_at', label: t('documents.filters.sortOptions.updated_at', 'Date') },
      { value: 'document_name', label: t('documents.filters.sortOptions.document_name', 'Document name') },
      { value: 'file_size', label: t('documents.filters.sortOptions.file_size', 'File size') },
      { value: 'created_by_full_name', label: t('documents.filters.sortOptions.created_by_full_name', 'Created by') }
    ],
    [t]
  );

  const sortTooltip = (
    field: DocumentFilters['sortBy'],
    order: DocumentFilters['sortOrder']
  ) => {
    const sortField = field || 'updated_at';
    const sortOrder = order || defaultSortOrders[sortField] || 'desc';
    return t(`documents.filters.sortOrder.${sortField}.${sortOrder}`, {
      defaultValue:
        sortOrder === 'asc'
          ? t('documents.filters.sortOrder.default.asc', 'Show ascending order')
          : t('documents.filters.sortOrder.default.desc', 'Show descending order')
    });
  };

  return (
    <Card className="p-card sticky top-6">
      <div className="space-y-field">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-label">
            {t('documents.filters.searchLabel', 'Search documents')}
          </label>
          <SearchInput
            placeholder={t('documents.filters.searchPlaceholder', 'Search by document name...')}
            value={filters.searchTerm || ''}
            onChange={(e) => onFiltersChange({ ...filters, searchTerm: e.target.value })}
            onClear={() => onFiltersChange({ ...filters, searchTerm: '' })}
            className="w-full text-sm"
          />
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-label">
            {t('documents.filters.typeLabel', 'Document type')}
          </label>
          <CustomSelect
            options={documentTypes}
            value={filters.type || 'all'}
            onValueChange={(value: string) => {
              if (value === 'all') {
                const newFilters = { ...filters };
                delete newFilters.type;
                onFiltersChange(newFilters);
              } else {
                onFiltersChange({ ...filters, type: value });
              }
            }}
          />
        </div>

        <AssociatedEntityPicker
          id="documents-filters-associated-entity"
          entityType={filters.entityType || ''}
          entityId={filters.entityId || ''}
          selectedEntityLabel={filters.entityLabel}
          entityTypeOptions={entityTypeOptions}
          noEntityTypeValue="all_entities"
          noEntityTypeLabel={t('documents.filters.entityOptions.all', 'All entities')}
          entityTypeLabel={t('documents.filters.entityTypeLabel', 'Associated entity type')}
          onEntityTypeChange={(value: string) => {
            const newFilters = { ...filters, entityType: value };
            delete newFilters.entityId;
            delete newFilters.entityLabel;
            onFiltersChange(newFilters);
          }}
          onEntityChange={(value: string, label?: string) => {
            const newFilters = { ...filters };
            if (value) {
              newFilters.entityId = value;
              newFilters.entityLabel = label;
            } else {
              delete newFilters.entityId;
              delete newFilters.entityLabel;
            }
            onFiltersChange(newFilters);
          }}
        />

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-label">
            {t('documents.filters.uploadedByLabel', 'Uploaded by')}
          </label>
          <UserPicker
            users={allUsersData}
            value={filters.uploadedBy || ''}
            onValueChange={(value: string) => {
              onFiltersChange({ ...filters, uploadedBy: value });
            }}
            getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
            placeholder={t('documents.filters.uploadedByPlaceholder', 'All users')}
            buttonWidth="full"
            className="w-full"
          />
        </div>
        
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-label">
            <span className="flex items-center gap-toolbar">
              <Eye className="w-3.5 h-3.5" />
              {t('documents.filters.clientVisibilityLabel', 'Client visibility')}
            </span>
          </label>
          <CustomSelect
            options={clientVisibilityOptions}
            value={filters.clientVisibility || 'all'}
            onValueChange={(value: string) => {
              if (value === 'all') {
                const newFilters = { ...filters };
                delete newFilters.clientVisibility;
                onFiltersChange(newFilters);
              } else {
                onFiltersChange({ ...filters, clientVisibility: value as 'visible' | 'hidden' });
              }
            }}
          />
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-label">
            {t('documents.filters.updatedStartLabel', 'Updated date start')}
          </label>
          <DatePicker
            value={filters.updated_at_start ? new Date(filters.updated_at_start) : undefined}
            onChange={(date: Date | undefined) =>
              onFiltersChange({
                ...filters,
                updated_at_start: date ? date.toISOString().split('T')[0] : ''
              })
            }
            label={t('documents.filters.updatedStartLabel', 'Updated date start')}
            className="w-full"
          />
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-label">
            {t('documents.filters.updatedEndLabel', 'Updated date end')}
          </label>
          <DatePicker
            value={filters.updated_at_end ? new Date(filters.updated_at_end) : undefined}
            onChange={(date: Date | undefined) =>
              onFiltersChange({
                ...filters,
                updated_at_end: date ? date.toISOString().split('T')[0] : ''
              })
            }
            label={t('documents.filters.updatedEndLabel', 'Updated date end')}
            className="w-full"
          />
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-label">
            {t('documents.filters.sortByLabel', 'Sort by')}
          </label>
          <div className="flex items-center space-x-toolbar">
            <CustomSelect
              options={sortOptions}
              value={filters.sortBy || 'updated_at'}
              onValueChange={(value: string) => {
                const sortField = value as DocumentFilters['sortBy'];
                const defaultOrder = sortField ? defaultSortOrders[sortField] : 'desc';
                
                onFiltersChange({
                  ...filters,
                  sortBy: sortField,
                  sortOrder: defaultOrder
                });
              }}
              className="flex-1"
            />
            <Button
              id="document-filters-sort-order"
              onClick={() => {
                const newOrder = filters.sortOrder === 'asc' ? 'desc' : 'asc';
                onFiltersChange({
                  ...filters,
                  sortOrder: newOrder
                });
              }}
              variant="outline"
              size="icon"
              title={sortTooltip(filters.sortBy, filters.sortOrder)}
            >
              {filters.sortOrder === 'asc' ? (
                <ArrowUp className="h-4 w-4" />
              ) : (
                <ArrowDown className="h-4 w-4" />
              )}
            </Button>
          </div>
        </div>

        <div className="pt-block space-y-field">
          {showAllDocumentsButton && onShowAllDocuments && (
            <Button
              id="show-all-documents-button"
              onClick={onShowAllDocuments}
              variant="default"
              className="w-full"
            >
              {t('documents.filters.showAllDocuments', 'Show all documents')}
            </Button>
          )}
          <Button
            id="clear-filters-button"
            onClick={onClearFilters}
            variant="outline"
            className="w-full"
          >
            {t('documents.filters.clear', 'Clear filters')}
          </Button>
        </div>
      </div>
    </Card>
  );
}
