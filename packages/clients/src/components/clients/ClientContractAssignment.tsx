'use client';

import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Card } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Plus, MoreVertical, Calendar, AlertCircle } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import { IClientContract } from '@alga-psa/types';
import {
  getClientContracts,
  getDetailedClientContract,
  updateClientContract,
  deactivateClientContract,
  type ClientContractMutationResult,
} from '@alga-psa/clients/actions';
import { getClientById } from '@alga-psa/clients/actions';
import { useClientCrossFeature } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { UNASSIGNED_BILLING_PROFILE_VALUE } from '@alga-psa/ui/components/BillingProfilePicker';
import { useClientBillingProfiles } from '@alga-psa/ui/hooks/useClientBillingProfiles';
import { toast } from 'react-hot-toast';
import {
  assignBillingProfile,
  getClientBillingProfiles,
} from '../../actions/clientBillingProfileActions';
import { ClientContractDialog, ClientContractDialogSubmission } from './ClientContractDialog';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

interface ClientContractAssignmentProps {
  clientId: string;
  onAssignmentsChanged?: () => Promise<void> | void;
}

interface DetailedClientContract extends IClientContract {
  contract_name: string;
  billing_profile_id?: string | null;
  description?: string;
  contract_line_count: number;
  contract_line_names?: string[];
}

const loadClientBillingProfiles = (clientId: string) => getClientBillingProfiles(clientId);

const isClientContractActionError = (
  result: ClientContractMutationResult,
): result is Exclude<ClientContractMutationResult, IClientContract> => (
  isActionMessageError(result) || isActionPermissionError(result)
);

const ClientContractAssignment: React.FC<ClientContractAssignmentProps> = ({ clientId, onAssignmentsChanged }) => {
  const { t } = useTranslation('msp/clients');
  const { formatDate } = useFormatters();
  const router = useRouter();
  const { renderContractWizard, renderContractQuickAdd } = useClientCrossFeature();
  const [clientContracts, setClientContracts] = useState<DetailedClientContract[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [clientName, setClientName] = useState<string>('');
  const [editingContract, setEditingContract] = useState<DetailedClientContract | null>(null);
  const [isWizardOpen, setIsWizardOpen] = useState(false);
  const [isQuickAddOpen, setIsQuickAddOpen] = useState(false);

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Handle page size change - reset to page 1
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  useEffect(() => {
    if (clientId) {
      fetchData();
    }
  }, [clientId]);

  const fetchData = async () => {
    setIsLoading(true);
    setError(null);

    try {
      // Fetch client name
      const client = await getClientById(clientId);
      setClientName(client?.client_name || '');

      const clientContractsData = await getClientContracts(clientId);

      const detailedContracts: DetailedClientContract[] = [];
      for (const contract of clientContractsData) {
        if (contract.client_contract_id) {
          const detailedContract = await getDetailedClientContract(contract.client_contract_id);
          if (detailedContract) {
            detailedContracts.push({
              ...contract,
              contract_name: detailedContract.contract_name,
              description: detailedContract.description,
              contract_line_count: detailedContract.contract_line_count || 0,
              contract_line_names: detailedContract.contract_line_names || []
            });
          }
        }
      }

      setClientContracts(detailedContracts);
    } catch (error) {
      console.error('Error fetching data:', error);
      setError(t('clientContractAssignment.loadError', { defaultValue: 'Failed to load contracts data' }));
    } finally {
      setIsLoading(false);
    }
  };

  const handleWizardComplete = async () => {
    setIsWizardOpen(false);
    await fetchData();
    await onAssignmentsChanged?.();
  };

  const handleQuickAddSaved = async () => {
    setIsQuickAddOpen(false);
    await fetchData();
    await onAssignmentsChanged?.();
  };

  const formatActionError = (error: unknown, fallback: string) => {
    let errorMsg = fallback;
    const actionMessage = getErrorMessage(error);

    if (actionMessage !== 'An unexpected error occurred') {
      errorMsg = actionMessage;
    } else if ((error as any)?.response?.data?.message) {
      errorMsg = (error as any).response.data.message;
    }

    if (clientName && errorMsg.includes(clientId)) {
      errorMsg = errorMsg.replaceAll(clientId, clientName);
    }

    return errorMsg;
  };

  const handleDeactivateContract = async (clientContractId: string) => {
    try {
      const result = await deactivateClientContract(clientContractId);
      if (isClientContractActionError(result)) {
        setError(formatActionError(result, t('clientContractAssignment.deactivateError', { defaultValue: 'Failed to deactivate contract' })));
        return;
      }
      await fetchData(); // Refresh data
      await onAssignmentsChanged?.();
    } catch (error: any) {
      console.error('Error deactivating client contract:', error);
      setError(formatActionError(error, t('clientContractAssignment.deactivateError', { defaultValue: 'Failed to deactivate contract' })));
    }
  };

  const handleEditContract = (contract: DetailedClientContract) => {
    setEditingContract(contract);
  };

  // Mirrors the canonical client-contract route built by the Billing contract
  // list (`ClientContractsTab.navigateToContract`). Kept local because importing
  // from @alga-psa/billing would add a Clients -> Billing package dependency.
  const navigateToContract = (contractId?: string | null, clientContractId?: string | null) => {
    if (!contractId || !clientContractId) {
      return;
    }
    const params = new URLSearchParams();
    params.set('tab', 'client-contracts');
    params.set('contractId', contractId);
    params.set('clientContractId', clientContractId);
    router.push(`/msp/billing?${params.toString()}`);
  };

  const handleContractUpdated = async (
    clientContractId: string,
    payload: ClientContractDialogSubmission
  ) => {
    try {
      const result = await updateClientContract(clientContractId, {
        start_date: payload.startDate,
        end_date: payload.endDate,
        use_tenant_renewal_defaults: payload.endDate ? payload.use_tenant_renewal_defaults : undefined,
        renewal_mode: payload.endDate ? payload.renewal_mode : 'none',
        notice_period_days: payload.endDate ? payload.notice_period_days : undefined,
        renewal_term_months: payload.endDate ? payload.renewal_term_months : undefined,
      });
      if (isClientContractActionError(result)) {
        throw new Error(formatActionError(result, t('clientContractAssignment.updateError', { defaultValue: 'Failed to update contract' })));
      }
      await fetchData(); // Refresh data
      setEditingContract(null);
      await onAssignmentsChanged?.();
    } catch (error: any) {
      console.error('Error updating client contract:', error);
      const errorMsg = formatActionError(error, t('clientContractAssignment.updateError', { defaultValue: 'Failed to update contract' }));
      setError(errorMsg);
      throw new Error(errorMsg);
    }
  };

  const formatDateOrOngoing = (value: string | Date | null | undefined): string =>
    value ? formatDate(value) : t('clientContractAssignment.ongoing', { defaultValue: 'Ongoing' });

  const getRenewalSummary = (contract: DetailedClientContract): string => {
    if (!contract.end_date) {
      return t('clientContractAssignment.ongoing', { defaultValue: 'Ongoing' });
    }

    const renewalMode = contract.effective_renewal_mode ?? contract.renewal_mode ?? 'manual';
    if (renewalMode === 'auto') {
      return t('clientContractAssignment.autoRenew', { defaultValue: 'Auto-renew' });
    }
    if (renewalMode === 'none') {
      return t('clientContractAssignment.nonRenewing', { defaultValue: 'Non-renewing' });
    }
    if (contract.decision_due_date) {
      return t('clientContractAssignment.manualDue', {
        defaultValue: 'Manual (due {{date}})',
        date: formatDate(contract.decision_due_date)
      });
    }
    return t('clientContractAssignment.manualRenewal', { defaultValue: 'Manual renewal' });
  };

  // Billing profile assignment (F044). The column exists only while the client
  // holds more than one profile — decision D6, read through the one hook that
  // owns that rule.
  const { profiles: billingProfiles, isSegmented } = useClientBillingProfiles(
    clientId,
    loadClientBillingProfiles,
  );

  const handleAssignContractProfile = async (
    clientContractId: string,
    billingProfileId: string | null,
  ) => {
    try {
      await assignBillingProfile({
        target: { kind: 'contract', clientContractId },
        billingProfileId,
      });
      setClientContracts((current) =>
        current.map((contract) =>
          contract.client_contract_id === clientContractId
            ? { ...contract, billing_profile_id: billingProfileId }
            : contract,
        ),
      );
      toast.success(t('clientContractAssignment.billingProfileUpdated', {
        defaultValue: 'Billing profile updated',
      }));
    } catch (assignError) {
      toast.error(getErrorMessage(assignError));
    }
  };

  const billingProfileColumn: ColumnDefinition<DetailedClientContract> = {
    title: t('clientContractAssignment.billingProfile', { defaultValue: 'Billing profile' }),
    dataIndex: 'billing_profile_id',
    kind: 'control',
    keep: 7,
    render: (_value, record) => (
      <CustomSelect
        id={`contract-billing-profile-${record.client_contract_id}`}
        value={record.billing_profile_id ?? UNASSIGNED_BILLING_PROFILE_VALUE}
        onValueChange={(next) =>
          void handleAssignContractProfile(
            record.client_contract_id!,
            next === UNASSIGNED_BILLING_PROFILE_VALUE ? null : next,
          )
        }
        options={[
          {
            value: UNASSIGNED_BILLING_PROFILE_VALUE,
            label: t('clientContractAssignment.billingProfileUnassigned', {
              defaultValue: 'Not assigned',
            }),
          },
          ...billingProfiles.map((profile) => ({
            value: profile.billing_profile_id,
            label: profile.is_default
              ? t('clientContractAssignment.billingProfileDefault', { name: profile.name, defaultValue: '{{name}} (default)' })
              : profile.name,
          })),
        ]}
        size="sm"
      />
    ),
  };

  const contractColumns: ColumnDefinition<DetailedClientContract>[] = [
    {
      title: t('clientContractAssignment.contractName', { defaultValue: 'Contract name' }),
      dataIndex: 'contract_name',
      kind: 'name',
      render: (value, record) => (
        <button
          type="button"
          id={`view-client-contract-details-${record.client_contract_id}`}
          data-testid={`client-contract-name-${record.client_contract_id}`}
          className="text-left font-medium whitespace-normal break-words text-[rgb(var(--color-primary-600))] dark:text-[rgb(var(--color-primary-300))] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-primary-500))] focus-visible:ring-offset-1 rounded"
          title={typeof value === 'string' ? value : undefined}
          onClick={(event) => {
            event.stopPropagation();
            navigateToContract(record.contract_id, record.client_contract_id);
          }}
        >
          {value}
        </button>
      ),
    },
    {
      title: t('clientContractAssignment.description', { defaultValue: 'Description' }),
      dataIndex: 'description',
      kind: 'longText',
      keep: 6,
      render: (value) => value || t('clientContractAssignment.noDescription', { defaultValue: 'No description' }),
    },
    {
      title: t('clientContractAssignment.startDate', { defaultValue: 'Start date' }),
      dataIndex: 'start_date',
      kind: 'date',
      keep: 4,
      render: (value) => formatDateOrOngoing(value),
    },
    {
      title: t('clientContractAssignment.endDate', { defaultValue: 'End date' }),
      dataIndex: 'end_date',
      kind: 'date',
      keep: 2,
      render: (value) => formatDateOrOngoing(value),
    },
    {
      title: t('clientContractAssignment.renewal', { defaultValue: 'Renewal' }),
      dataIndex: 'effective_renewal_mode',
      kind: 'text',
      keep: 3,
      render: (_value, record) => getRenewalSummary(record),
    },
    {
      title: t('clientContractAssignment.status', { defaultValue: 'Status' }),
      dataIndex: 'assignment_status',
      kind: 'status',
      keep: 1,
      render: (_value, record) => {
        const rec = record as any;
        const rawStatus: string = (rec.assignment_status ?? rec.contract_status ?? (record.is_active ? 'active' : 'inactive')).toString().toLowerCase();
        const variantByStatus: Record<string, 'success' | 'warning' | 'default-muted' | 'error' | 'info'> = {
          active: 'success',
          scheduled: 'info',
          draft: 'default-muted',
          expired: 'error',
          terminated: 'warning',
          archived: 'default-muted',
          published: 'success',
          inactive: 'default-muted',
        };
        const labelByStatus: Record<string, string> = {
          active: t('common.states.active', { defaultValue: 'Active' }),
          scheduled: t('common.states.scheduled', { defaultValue: 'Scheduled' }),
          draft: t('common.states.draft', { defaultValue: 'Draft' }),
          expired: t('common.states.expired', { defaultValue: 'Expired' }),
          terminated: t('common.states.terminated', { defaultValue: 'Terminated' }),
          archived: t('common.states.archived', { defaultValue: 'Archived' }),
          published: t('common.states.published', { defaultValue: 'Published' }),
          inactive: t('common.states.inactive', { defaultValue: 'Inactive' }),
        };
        return (
          <Badge variant={variantByStatus[rawStatus] ?? 'default-muted'}>
            {labelByStatus[rawStatus] ?? rawStatus}
          </Badge>
        );
      },
    },
    {
      title: t('clientContractAssignment.contractLines', { defaultValue: 'Contract lines' }),
      dataIndex: 'contract_line_names',
      kind: 'text',
      keep: 5,
      render: (contractLineNames: string[] | undefined) => {
        if (!contractLineNames || contractLineNames.length === 0) {
          return '0';
        }
        return contractLineNames.join(', ');
      },
    },
    ...(isSegmented ? [billingProfileColumn] : []),
    {
      title: t('clientContractAssignment.actions', { defaultValue: 'Actions' }),
      dataIndex: 'client_contract_id',
      kind: 'actions',
      keep: 'always',
      render: (value, record) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id="client-contract-actions-menu"
              variant="ghost"
              className="h-control w-control p-0"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">{t('clientContractAssignment.openMenu', { defaultValue: 'Open menu' })}</span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              id={`view-client-contract-details-menu-item-${record.client_contract_id}`}
              onClick={(event) => {
                event.stopPropagation();
                navigateToContract(record.contract_id, record.client_contract_id);
              }}
            >
              {t('clientContractAssignment.viewDetails', { defaultValue: 'View details' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id="edit-client-contract-menu-item"
              onClick={(event) => {
                event.stopPropagation();
                handleEditContract(record);
              }}
            >
              <Calendar className="h-4 w-4 mr-toolbar" />
              {t('common.actions.edit', { defaultValue: 'Edit' })}
            </DropdownMenuItem>
            {record.is_active && (
              <DropdownMenuItem
                id="deactivate-client-contract-menu-item"
                className="text-red-600 focus:text-red-600"
                onClick={(e) => {
                  e.stopPropagation(); // Prevent event bubbling to row click
                  handleDeactivateContract(value);
                }}
              >
                {t('clientContractAssignment.unassign', { defaultValue: 'Unassign' })}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  return (
    <Card>
      <div className="p-card">
        <h3 className="text-lg font-medium mb-head">{t('clientContractAssignment.title', { defaultValue: 'Contracts' })}</h3>

        {error && (
          <Alert variant="destructive" className="mb-block">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {isLoading ? (
          <div className="text-center py-empty">{t('clientContractAssignment.loading', { defaultValue: 'Loading contracts...' })}</div>
        ) : (
          <>
            <div className="mb-block">
              {clientContracts.length === 0 ? (
                <div className="text-center py-empty text-[rgb(var(--color-text-500))]">
                  {t('clientContractAssignment.empty', { defaultValue: 'No contracts have been assigned to this client yet.' })}
                </div>
              ) : (
                <DataTable
                  id="client-contract-assignment-table"
                  data={clientContracts}
                  columns={contractColumns}
                  pagination={true}
                  currentPage={currentPage}
                  onPageChange={setCurrentPage}
                  pageSize={pageSize}
                  onItemsPerPageChange={handlePageSizeChange}
                  onRowClick={handleEditContract} // Keep row click handler
                  rowClassName={() => 'cursor-pointer'} // Use function for type compatibility
                />
              )}
            </div>
            
            <div className="flex flex-wrap gap-toolbar mt-field justify-end">
              <Button
                id="quick-add-contract-button"
                variant="outline"
                className="inline-flex items-center gap-toolbar"
                onClick={() => setIsQuickAddOpen(true)}
                disabled={!renderContractQuickAdd}
              >
                <Plus className="h-4 w-4" />
                {t('clientContractAssignment.quickAdd', { defaultValue: 'Quick add' })}
              </Button>
              <CreateButton
                id="create-contract-button"
                className="bg-gradient-to-r from-blue-600 to-[rgb(var(--color-primary-600))] text-white hover:from-blue-700 hover:to-[rgb(var(--color-primary-700))]"
                onClick={() => setIsWizardOpen(true)}
                disabled={!renderContractWizard}
                label={t('clientContractAssignment.createContract', { defaultValue: 'Add contract' })}
              />
            </div>
          </>
        )}
      </div>

      {renderContractWizard?.({
        open: isWizardOpen,
        onOpenChange: setIsWizardOpen,
        onComplete: handleWizardComplete,
        clientId,
      })}

      {renderContractQuickAdd?.({
        open: isQuickAddOpen,
        onOpenChange: setIsQuickAddOpen,
        onSaved: handleQuickAddSaved,
        clientId,
      })}

      {editingContract && (
        <ClientContractDialog
          isOpen={true}
          onClose={() => setEditingContract(null)}
          onContractAssigned={(payload: ClientContractDialogSubmission) =>
            handleContractUpdated(editingContract.client_contract_id, payload)
          }
          initialStartDate={editingContract.start_date}
          initialEndDate={editingContract.end_date}
          initialRenewalMode={editingContract.renewal_mode}
          initialNoticePeriodDays={editingContract.notice_period_days}
          initialRenewalTermMonths={editingContract.renewal_term_months}
          initialUseTenantRenewalDefaults={editingContract.use_tenant_renewal_defaults}
          contractLineNames={editingContract.contract_line_names}
        />
      )}

      {/* Removed the separate details dialog */}
    </Card>
  );
};

export default ClientContractAssignment;
