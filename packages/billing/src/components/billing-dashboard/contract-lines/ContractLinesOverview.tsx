'use client';

import React, { useState, useEffect, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast'; // Import toast
import { getErrorMessage, handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { Button } from '@alga-psa/ui/components/Button';
import { MoreVertical, Plus, XCircle } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { ContractLineDialog } from '../ContractLineDialog';
import { getContractLinePresets, deleteContractLinePreset } from '@alga-psa/billing/actions/contractLinePresetActions';
import { IContractLinePreset } from '@alga-psa/types';
import { getServiceTypesForSelection } from '@alga-psa/billing/actions/serviceActions'; // Added import for fetching types
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import { CONTRACT_LINE_TYPE_VALUES } from '@alga-psa/billing/constants/billing';
import {
  useFormatBillingFrequency,
  useFormatContractLineType,
} from '@alga-psa/billing/hooks/useBillingEnumOptions';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { PageHeaderActions } from '@alga-psa/ui/components/PageHeaderActions';

const ContractLinesOverview: React.FC = () => {
  const { t } = useTranslation('msp/contract-lines');
  const formatBillingFrequency = useFormatBillingFrequency();
  const formatContractLineType = useFormatContractLineType();
  const [contractLines, setContractLines] = useState<IContractLinePreset[]>([]);
  const [editingPlan, setEditingPlan] = useState<IContractLinePreset | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [allServiceTypes, setAllServiceTypes] = useState<
    { id: string; name: string; is_standard: boolean }[]
  >([]); // Added state for service types
  const [isLoading, setIsLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [filterType, setFilterType] = useState<string>('all');
  const router = useRouter();

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Handle page size change - reset to page 1
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  useEffect(() => {
    fetchContractLines();
    fetchAllServiceTypes(); // Fetch service types on mount
  }, []);

  const fetchContractLines = async () => {
    setIsLoading(true);
    try {
      const presets = await getContractLinePresets();
      if (isActionMessageError(presets) || isActionPermissionError(presets)) {
        setError(getErrorMessage(presets));
        setContractLines([]);
        return;
      }
      setContractLines(presets);
      setError(null);
    } catch (error) {
      console.error('Error fetching contract line presets:', error);
      setError(t('overview.errors.failedToFetchContractLinePresets', {
        defaultValue: 'Failed to fetch contract line presets',
      }));
    } finally {
      setIsLoading(false);
    }
  };

  // Function to fetch all service types
  const fetchAllServiceTypes = async () => {
    try {
      const types = await getServiceTypesForSelection();
      if (isActionMessageError(types) || isActionPermissionError(types)) {
        setError(getErrorMessage(types));
        setAllServiceTypes([]);
        return;
      }
      setAllServiceTypes(types);
    } catch (error) {
      console.error('Error fetching service types:', error);
      // Optionally set an error state specific to service types
    }
  };

  const handleDeletePlan = async (presetId: string) => {
    try {
      const result = await deleteContractLinePreset(presetId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        handleError(result, getErrorMessage(result));
        return;
      }
      await fetchContractLines();
      toast.success(t('overview.toast.contractLinePresetDeletedSuccessfully', {
        defaultValue: 'Contract line preset deleted successfully',
      }));
    } catch (error) {
      handleError(error, t('overview.errors.unexpectedDeleteError', {
        defaultValue: 'An unexpected error occurred while deleting the contract line preset.',
      }));
    }
  };

  // Filter contract line presets based on search term and contract line type
  const filteredContractLines = useMemo(() => {
    return contractLines.filter(preset => {
      // Search filter
      const matchesSearch = preset.preset_name?.toLowerCase().includes(searchTerm.toLowerCase());

      // Type filter
      const matchesType = filterType === 'all' || preset.contract_line_type === filterType;

      return matchesSearch && matchesType;
    });
  }, [contractLines, searchTerm, filterType]);

  // Contract line type filter options
  const typeFilterOptions = [
    { value: 'all', label: t('overview.filters.type.allTypes', { defaultValue: 'All types' }) },
    ...CONTRACT_LINE_TYPE_VALUES.map((value) => ({
      value,
      label: formatContractLineType(value),
    })),
  ];

  const contractLineColumns: ColumnDefinition<IContractLinePreset>[] = [
    {
      title: t('overview.columns.contractLineName', { defaultValue: 'Contract line name' }),
      dataIndex: 'preset_name',
    },
    {
      title: t('overview.columns.billingFrequency', { defaultValue: 'Billing frequency' }),
      dataIndex: 'billing_frequency',
      keep: 2,
      render: (value) => formatBillingFrequency(value),
    },
    {
      title: t('overview.columns.contractLineType', { defaultValue: 'Contract line type' }),
      dataIndex: 'contract_line_type',
      keep: 1,
      render: (value) => formatContractLineType(value),
    },
    {
      title: t('overview.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'preset_id',
      keep: 'always',
      render: (value, record) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id="contract-line-actions-menu"
              variant="ghost"
              className="h-8 w-8 p-0"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">
                {t('common.actions.openMenu', { defaultValue: 'Open menu' })}
              </span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              id="edit-contract-line-menu-item"
              onClick={(e) => {
                e.stopPropagation();
                if (record.preset_id) {
                  router.push(`/msp/billing?tab=contract-lines&presetId=${record.preset_id}`);
                }
              }}
            >
              {t('common.actions.edit', { defaultValue: 'Edit' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id="delete-contract-line-menu-item"
              className="text-red-600 focus:text-red-600"
              onClick={async (e) => {
                e.stopPropagation();
                if (record.preset_id) {
                  handleDeletePlan(record.preset_id);
                }
              }}
            >
              {t('common.actions.delete', { defaultValue: 'Delete' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  const handleContractLineClick = (preset: IContractLinePreset) => {
    if (preset.preset_id) {
      router.push(`/msp/billing?tab=contract-lines&presetId=${preset.preset_id}`);
    }
  };

  return (
    <ListPage edge="shell">
      <PageHeaderActions>
        <ContractLineDialog
          onPlanAdded={(newPresetId) => {
            if (newPresetId) {
              // Refresh the contract lines list to show the new preset
              fetchContractLines();
            }
          }}
          editingPlan={editingPlan}
          onClose={() => setEditingPlan(null)}
          triggerButton={
            <Button id='add-contract-line-button'>
              <Plus className="h-4 w-4 mr-2" />
              {t('overview.actions.addContractLinePreset', { defaultValue: 'Add contract line preset' })}
            </Button>
          }
          allServiceTypes={allServiceTypes} // Pass the fetched service types
        />
      </PageHeaderActions>
      <ListCard>
        <ListToolbarSurface>
          <ListToolbarRow>
            {/* Search bar */}
            <div className="relative">
              <SearchInput
                id="contract-line-search"
                placeholder={t('overview.filters.searchPlaceholder', {
                  defaultValue: 'Search contract line presets',
                })}
                className="w-64 text-sm"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                onClear={() => setSearchTerm('')}
              />
            </div>

            {/* Type filter */}
            <div className="relative z-10">
              <CustomSelect
                id="contract-line-type-filter"
                options={typeFilterOptions}
                value={filterType}
                onValueChange={(value) => setFilterType(value)}
                placeholder={t('overview.filters.type.selectTypePlaceholder', {
                  defaultValue: 'Select type',
                })}
                customStyles={{
                  content: 'mt-label'
                }}
              />
            </div>

            {/* Clear filters button */}
            {(searchTerm || filterType !== 'all') && (
              <Button
                id="clear-contract-line-filters-button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearchTerm('');
                  setFilterType('all');
                }}
                className="flex items-center gap-label bg-card"
              >
                <XCircle className="h-4 w-4" />
                <span>{t('common.actions.reset', { defaultValue: 'Reset' })}</span>
              </Button>
            )}
          </ListToolbarRow>
        </ListToolbarSurface>
        <ListCardBody>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {isLoading ? (
            <LoadingIndicator
              layout="stacked"
              className="text-muted-foreground"
              spinnerProps={{ size: 'md' }}
              text={t('overview.loading', { defaultValue: 'Loading contract line presets' })}
            />
          ) : (
            <DataTable id="contract-lines-overview-table"
              data={filteredContractLines.filter(preset => preset.preset_id !== undefined)}
              columns={contractLineColumns}
              pagination={true}
              currentPage={currentPage}
              onPageChange={setCurrentPage}
              pageSize={pageSize}
              onItemsPerPageChange={handlePageSizeChange}
              onRowClick={handleContractLineClick}
              rowClassName={() => "cursor-pointer"}
            />
          )}
        </ListCardBody>
      </ListCard>
    </ListPage>
  );
};

export default ContractLinesOverview;
