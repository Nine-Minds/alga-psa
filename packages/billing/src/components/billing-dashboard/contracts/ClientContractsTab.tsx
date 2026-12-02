'use client';

import React, { useEffect, useState } from 'react';
import { Card, Box } from '@radix-ui/themes';
import { useRouter } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import { MoreVertical, Wand2, Search, Plus } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { ColumnDefinition } from '@alga-psa/types';
import { IContractWithClient } from '@alga-psa/types';
import {
  deleteContract,
  getContractsWithClients,
} from '@alga-psa/billing/actions/contractActions';
import {
  getDraftContractForResume,
  type DraftContractWizardData,
} from '@alga-psa/billing/actions/contractWizardActions';
import {
  createRenewalDraftForQueueItem,
  listRenewalQueueRows,
  listLapsedAutoRenewAssignments,
  markRenewalQueueItemNonRenewing,
  markRenewalQueueItemRenewing,
  replaceRenewalDraftForQueueItem,
  type LapsedAutoRenewRow,
  type RenewalQueueAction,
  type RenewalQueueRow,
} from '@alga-psa/billing/actions/renewalsQueueActions';
import { activateClientContractForBilling, updateClientContractForBilling } from '@alga-psa/billing/actions/billingClientsActions';
import { toCalendarDisplayDate } from '@alga-psa/core';
import { ContractWizard } from './ContractWizard';
import { ContractDialog } from './ContractDialog';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { useFormatBillingFrequency } from '@alga-psa/billing/hooks/useBillingEnumOptions';
import { resolveEffectiveContractCadence } from '@shared/billingClients/clientCadenceFrequencyRule';
import { useFormatClientBillingCycleLabel } from './ClientCadenceFrequencyNotice';

interface ClientContractsTabProps {
  onRefreshNeeded?: () => void;
  refreshTrigger?: number;
}

type UpcomingRenewalWindow = '30' | '60' | '90' | 'all';
type PendingUpcomingRenewalAction = Extract<
  RenewalQueueAction,
  'mark_renewing' | 'mark_non_renewing' | 'create_renewal_draft' | 'replace_renewal_draft'
>;

const getAvailableActionsForStatus = (
  status: RenewalQueueRow['status'],
  options: { hasLiveDraft?: boolean } = {}
): RenewalQueueAction[] => {
  const draftAction: RenewalQueueAction = options.hasLiveDraft ? 'replace_renewal_draft' : 'create_renewal_draft';
  if (status === 'pending') {
    return ['mark_renewing', 'mark_non_renewing', draftAction, 'snooze', 'assign_owner'];
  }
  if (status === 'renewing') {
    return ['mark_non_renewing', draftAction, 'snooze', 'assign_owner'];
  }
  if (status === 'non_renewing') {
    return ['mark_renewing', 'assign_owner'];
  }
  if (status === 'snoozed') {
    return ['mark_renewing', 'mark_non_renewing', draftAction, 'assign_owner'];
  }
  return ['assign_owner'];
};

/** The same live-draft signal the server computes: a linked draft still in draft status. */
const rowHasLiveDraft = (row: Pick<RenewalQueueRow, 'created_draft_contract_id' | 'created_draft_contract_name'>): boolean =>
  Boolean(row.created_draft_contract_id && row.created_draft_contract_name);

const toWidgetRenewalRows = (rows: RenewalQueueRow[]): RenewalQueueRow[] =>
  rows.filter((row) => row.contract_type === 'fixed-term' || row.contract_type === 'evergreen');

const ClientContractsTab: React.FC<ClientContractsTabProps> = ({ onRefreshNeeded, refreshTrigger }) => {
  const { t } = useTranslation('msp/contracts');
  const { formatDate } = useFormatters();
  const formatBillingFrequency = useFormatBillingFrequency();
  // A client cycle has spellings (bi-weekly, semi-annually) the line-frequency
  // enum does not carry; same helper the contract header uses.
  const formatClientBillingCycleLabel = useFormatClientBillingCycleLabel();
  const router = useRouter();
  const [clientContracts, setClientContracts] = useState<IContractWithClient[]>([]);
  const [renewalRows, setRenewalRows] = useState<RenewalQueueRow[]>([]);
  const [lapsedAutoRenewRows, setLapsedAutoRenewRows] = useState<LapsedAutoRenewRow[]>([]);
  // All lapses are accessible through bounded pages.
  const [lapsedAutoRenewBounds, setLapsedAutoRenewBounds] = useState<{ lookbackDays: number | null; truncated: boolean }>({
    lookbackDays: null,
    truncated: false,
  });
  const [loadingLapsed, setLoadingLapsed] = useState(false);
  const loadMoreLapsed = async () => {
    setLoadingLapsed(true);
    try {
      const result = await listLapsedAutoRenewAssignments(lapsedAutoRenewRows.length);
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
        return;
      }
      setLapsedAutoRenewRows((rows) => [...rows, ...result.rows]);
      setLapsedAutoRenewBounds((bounds) => ({ ...bounds, truncated: result.truncated }));
    } catch (error) {
      handleError(error);
    } finally {
      setLoadingLapsed(false);
    }
  };
  const [renewalDraftToReplace, setRenewalDraftToReplace] = useState<{
    clientContractId: string;
    contractName: string;
    draftName: string;
    draftDates: string;
  } | null>(null);
  const [showClientWizard, setShowClientWizard] = useState(false);
  const [draftToResume, setDraftToResume] = useState<DraftContractWizardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [clientSearchTerm, setClientSearchTerm] = useState('');
  const [renewalsSearchTerm, setRenewalsSearchTerm] = useState('');
  const [renewalsWindow, setRenewalsWindow] = useState<UpcomingRenewalWindow>('30');
  const [contractsViewTab, setContractsViewTab] = useState('contracts');
  const [pendingUpcomingRenewalActions, setPendingUpcomingRenewalActions] = useState<Record<string, PendingUpcomingRenewalAction | undefined>>({});
  const [contractToDelete, setContractToDelete] = useState<{
    contractId: string;
    contractName: string;
    clientName?: string;
  } | null>(null);
  const [contractToTerminate, setContractToTerminate] = useState<{
    clientContractId: string;
    contractName: string;
    clientName?: string;
  } | null>(null);
  const [isDeletingContract, setIsDeletingContract] = useState(false);
  const [isTerminatingContract, setIsTerminatingContract] = useState(false);

  useEffect(() => {
    void fetchClientContracts();
  }, [refreshTrigger]);

  const syncRenewalRows = (rows: RenewalQueueRow[]) => {
    const rowsForWidget = toWidgetRenewalRows(rows);
    setRenewalRows(rowsForWidget);
  };

  const refreshRenewalRows = async () => {
    const renewalsView = await listRenewalQueueRows();
    if (isActionPermissionError(renewalsView)) {
      handleError(renewalsView.permissionError);
      return;
    }
    syncRenewalRows(renewalsView.rows);
    setLapsedAutoRenewRows(renewalsView.lapsed_auto_renewals);
    setLapsedAutoRenewBounds({
      lookbackDays: renewalsView.lapsed_auto_renewals_lookback_days,
      truncated: renewalsView.lapsed_auto_renewals_truncated,
    });
  };

  const fetchClientContracts = async () => {
    try {
      setIsLoading(true);
      const [fetchedAssignments, renewalsView] = await Promise.all([
        getContractsWithClients(),
        listRenewalQueueRows(),
      ]);
      if (isActionMessageError(fetchedAssignments) || isActionPermissionError(fetchedAssignments)) {
        setError(getErrorMessage(fetchedAssignments));
        return;
      }
      if (isActionPermissionError(renewalsView)) {
        handleError(renewalsView.permissionError);
        return;
      }
      syncRenewalRows(renewalsView.rows);
      setLapsedAutoRenewRows(renewalsView.lapsed_auto_renewals);
      setLapsedAutoRenewBounds({
        lookbackDays: renewalsView.lapsed_auto_renewals_lookback_days,
        truncated: renewalsView.lapsed_auto_renewals_truncated,
      });
      setClientContracts(fetchedAssignments.filter((assignment) => Boolean(assignment.client_id)));
      setError(null);
    } catch (err) {
      console.error('Error fetching client contracts:', err);
      setError(t('clientContracts.errors.failedToFetch', { defaultValue: 'Failed to fetch client contracts' }));
    } finally {
      setIsLoading(false);
    }
  };

  const confirmDeleteContract = async () => {
    if (!contractToDelete) return;
    setIsDeletingContract(true);
    try {
      const result = await deleteContract(contractToDelete.contractId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        handleError(getErrorMessage(result));
        // The delete may have been refused after the list went stale; show current state.
        await fetchClientContracts();
        setContractToDelete(null);
        return;
      }
      await fetchClientContracts();
      onRefreshNeeded?.();
      setContractToDelete(null);
    } catch (err) {
      const message = err instanceof Error
        ? err.message
        : t('clientContracts.toasts.failedToDelete', { defaultValue: 'Failed to delete contract' });
      toast.error(message);
      await fetchClientContracts();
    } finally {
      setIsDeletingContract(false);
    }
  };

  const handleTerminateContract = async (clientContractId?: string) => {
    setIsTerminatingContract(true);
    try {
      if (!clientContractId) {
        throw new Error('Missing client contract identifier');
      }
      const result = await updateClientContractForBilling(clientContractId, { is_active: false });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      await fetchClientContracts();
      onRefreshNeeded?.();
      setContractToTerminate(null);
    } catch (err) {
      const message = err instanceof Error
        ? err.message
        : t('clientContracts.toasts.failedToTerminate', { defaultValue: 'Failed to terminate contract' });
      toast.error(message);
    } finally {
      setIsTerminatingContract(false);
    }
  };

  const handleRestoreContract = async (clientContractId?: string) => {
    try {
      if (!clientContractId) {
        throw new Error('Missing client contract identifier');
      }
      const result = await updateClientContractForBilling(clientContractId, { is_active: true });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      await fetchClientContracts();
      onRefreshNeeded?.();
    } catch (err) {
      const message = err instanceof Error
        ? err.message
        : t('clientContracts.toasts.failedToRestore', { defaultValue: 'Failed to restore contract' });
      toast.error(message);
    }
  };

  const handleSetToActive = async (clientContractId?: string) => {
    try {
      if (!clientContractId) {
        throw new Error('Missing client contract identifier');
      }
      const result = await activateClientContractForBilling(clientContractId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        await fetchClientContracts();
        onRefreshNeeded?.();
        return;
      }
      toast.success(t('contractsList.toasts.contractActivated', { defaultValue: 'Contract activated' }));
      await fetchClientContracts();
      onRefreshNeeded?.();
    } catch (err) {
      const message = err instanceof Error
        ? err.message
        : t('clientContracts.toasts.failedToActivate', { defaultValue: 'Failed to activate contract' });
      toast.error(message);
    }
  };

  const handleResumeDraft = async (contractId: string) => {
    try {
      setIsLoading(true);
      const draftData = await getDraftContractForResume(contractId);
      if (isActionPermissionError(draftData)) {
        handleError(draftData.permissionError);
        return;
      }
      if (isActionMessageError(draftData)) {
        toast.error(getErrorMessage(draftData));
        return;
      }
      setDraftToResume(draftData);
      setShowClientWizard(true);
    } catch (err) {
      const message = err instanceof Error
        ? err.message
        : t('clientContracts.toasts.failedToResumeDraft', { defaultValue: 'Failed to resume draft' });
      toast.error(message);
    } finally {
      setIsLoading(false);
    }
  };

  const navigateToContract = (contractId?: string, clientContractId?: string) => {
    if (contractId) {
      const params = new URLSearchParams();
      if (clientContractId) {
        // Client contract - use client-contracts tab
        params.set('tab', 'client-contracts');
        params.set('contractId', contractId);
        params.set('clientContractId', clientContractId);
      } else {
        // Template contract - use contract-templates tab
        params.set('tab', 'contract-templates');
        params.set('contractId', contractId);
      }
      router.push(`/msp/billing?${params.toString()}`);
    }
  };

  const renderStatusBadge = (status: string) => {
    const normalized = (status || 'draft').toLowerCase();
    const statusConfig: Record<string, { variant: 'success' | 'default-muted' | 'warning' | 'error' | 'info'; label: string }> = {
      active: { variant: 'success', label: t('status.active', { defaultValue: 'Active' }) },
      scheduled: { variant: 'info', label: t('status.scheduled', { defaultValue: 'Scheduled' }) },
      draft: { variant: 'default-muted', label: t('status.draft', { defaultValue: 'Draft' }) },
      terminated: { variant: 'warning', label: t('status.terminated', { defaultValue: 'Terminated' }) },
      expired: { variant: 'error', label: t('status.expired', { defaultValue: 'Expired' }) },
      published: { variant: 'success', label: t('contractsList.status.published', { defaultValue: 'Published' }) },
      archived: { variant: 'default-muted', label: t('contractsList.status.archived', { defaultValue: 'Archived' }) },
    };
    const config = statusConfig[normalized] ?? statusConfig.draft;
    return <Badge variant={config.variant}>{config.label}</Badge>;
  };

  // start_date/end_date are calendar days stored in timestamp columns; pin the day with
  // toCalendarDisplayDate before handing it to formatDate.
  const formatDateValue = (value: unknown): string => {
    const displayDate = toCalendarDisplayDate(value as string | Date | null | undefined);
    return displayDate
      ? formatDate(displayDate)
      : t('contractsList.empty.dash', { defaultValue: '—' });
  };

  const clientContractColumns: ColumnDefinition<IContractWithClient>[] = [
    {
      title: t('clientContracts.columns.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name',
      width: '15%',
      headerClassName: 'min-w-[11rem]',
      cellClassName: 'min-w-[11rem] max-w-none',
      render: (value, record) => <ClientNameCell clientName={value as string | null | undefined} clientId={record.client_id} logoUrl={record.logoUrl ?? null} />,
    },
    {
      title: t('clientContracts.columns.sourceTemplate', { defaultValue: 'Source Template' }),
      dataIndex: 'template_contract_name',
      width: '12%',
      headerClassName: 'min-w-[10rem]',
      cellClassName: 'min-w-[10rem] max-w-none',
      render: (value: string | null) =>
        value && value.trim().length > 0 ? value : t('contractsList.empty.dash', { defaultValue: '—' }),
    },
    {
      title: t('clientContracts.columns.contractName', { defaultValue: 'Contract Name' }),
      dataIndex: 'contract_name',
      width: '20%',
      headerClassName: 'min-w-[13rem]',
      cellClassName: 'min-w-[13rem] max-w-none',
      render: (value: string | null, record) => {
        const hasName = typeof value === 'string' && value.trim().length > 0;
        const isSystemManagedDefault = record.is_system_managed_default === true;
        return (
          <div className="space-y-1">
            <span>{hasName ? value : t('contractsList.empty.dash', { defaultValue: '—' })}</span>
            {isSystemManagedDefault ? (
              <>
                <Badge variant="info">
                  {t('contractDetail.systemManaged.title', { defaultValue: 'System-managed default contract' })}
                </Badge>
                <p className="text-xs text-muted-foreground">
                  {t('contractDetail.systemManaged.createdAutomatically', {
                    defaultValue: 'Created automatically for uncontracted work.',
                  })}
                </p>
              </>
            ) : null}
          </div>
        );
      },
    },
    {
      title: t('clientContracts.columns.startDate', { defaultValue: 'Start Date' }),
      dataIndex: 'start_date',
      width: '8.5rem',
      headerClassName: 'min-w-[8.5rem]',
      cellClassName: 'min-w-[8.5rem] max-w-none whitespace-nowrap',
      render: (value: unknown) => formatDateValue(value),
    },
    {
      title: t('clientContracts.columns.endDate', { defaultValue: 'End Date' }),
      dataIndex: 'end_date',
      width: '8.5rem',
      headerClassName: 'min-w-[8.5rem]',
      cellClassName: 'min-w-[8.5rem] max-w-none whitespace-nowrap',
      render: (value: unknown) => formatDateValue(value),
    },
    {
      title: t('clientContracts.columns.billingFrequency', { defaultValue: 'Billing Frequency' }),
      dataIndex: 'billing_frequency',
      width: '9rem',
      headerClassName: 'min-w-[9rem]',
      cellClassName: 'min-w-[9rem] max-w-none whitespace-nowrap',
      // The cadence the engine bills this contract on, which is what the
      // contract's own header shows: client-cadence lines follow the owning
      // client's billing cycle, contract-cadence lines their own frequency, and
      // the stored contract frequency is never read. Lines on more than one
      // cadence say "Mixed" rather than naming one of them.
      render: (value: string | null, record) => {
        const cadence = resolveEffectiveContractCadence({
          contractCadenceFrequencies: record.contract_cadence_billing_frequencies ?? [],
          hasClientCadenceLines: (record.client_cadence_line_count ?? 0) > 0,
          clientBillingCycle: record.owner_client_billing_cycle,
        });
        if (cadence.status === 'mixed') {
          return t('clientContracts.values.mixedFrequency', { defaultValue: 'Mixed' });
        }
        if (cadence.status === 'single') {
          return cadence.fromClientCycle
            ? formatClientBillingCycleLabel(cadence.cadence)
            : formatBillingFrequency(cadence.cadence);
        }
        // No lines yet: whatever is added follows the client's schedule by
        // default, so the cell keeps naming that cycle.
        if ((record.contract_cadence_line_count ?? 0) === 0 && record.owner_client_billing_cycle) {
          return formatClientBillingCycleLabel(record.owner_client_billing_cycle);
        }
        return formatBillingFrequency(value ?? record.billing_frequency);
      },
    },
    {
      title: t('clientContracts.columns.poIndicator', { defaultValue: 'PO' }),
      // DataTable keys columns by dataIndex; sharing 'contract_id' with the Actions
      // column made the Actions cell render this column's text instead of its menu.
      dataIndex: 'po_required',
      width: '8rem',
      headerClassName: 'min-w-[8rem]',
      cellClassName: 'min-w-[8rem] max-w-none',
      render: (_: string, record: IContractWithClient & { po_required?: boolean }) => (
        record.po_required
          ? t('clientContracts.po.required', { defaultValue: 'Required' })
          : t('clientContracts.po.notRequired', { defaultValue: 'Not required' })
      ),
    },
    {
      title: t('clientContracts.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'assignment_status',
      width: '7rem',
      headerClassName: 'min-w-[7rem] text-center',
      cellClassName: 'min-w-[7rem] max-w-none text-center',
      render: (value: string | null, record) => renderStatusBadge(value ?? record.status),
    },
    {
      title: t('clientContracts.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'contract_id',
      width: '4rem',
      headerClassName: 'min-w-[4rem] text-center',
      cellClassName: 'min-w-[4rem] max-w-none text-center',
      render: (value, record) => {
        const isSystemManagedDefault = record.is_system_managed_default === true;
        return (
          <div className="flex justify-center">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  id="contract-actions-menu"
                  variant="ghost"
                  className="h-8 w-8 p-0"
                  onClick={(event) => event.stopPropagation()}
                >
                  <span className="sr-only">
                    {t('contractsList.actions.openMenu', { defaultValue: 'Open menu' })}
                  </span>
                  <MoreVertical className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  id={(record.assignment_status ?? record.status) === 'draft' ? 'resume-contract-menu-item' : 'edit-contract-menu-item'}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!record.contract_id) return;
                    if ((record.assignment_status ?? record.status) === 'draft' && !isSystemManagedDefault) {
                      void handleResumeDraft(record.contract_id);
                      return;
                    }
                    navigateToContract(record.contract_id, record.client_contract_id);
                  }}
                >
                  {(record.assignment_status ?? record.status) === 'draft' && !isSystemManagedDefault
                    ? t('contractsList.actions.resume', { defaultValue: 'Resume' })
                    : t('clientContracts.actions.viewDetails', { defaultValue: 'View details' })}
                </DropdownMenuItem>
                {/* A scheduled contract is confirmed and can be terminated before it starts. */}
                {!isSystemManagedDefault && ['active', 'scheduled'].includes(record.assignment_status ?? record.status) && (
                  <DropdownMenuItem
                    id="terminate-contract-menu-item"
                    className="text-orange-600 focus:text-orange-600"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!record.client_contract_id) return;
                      setContractToTerminate({
                        clientContractId: record.client_contract_id,
                        contractName: record.contract_name?.trim()
                          || t('contractsList.empty.untitledContract', { defaultValue: 'Untitled contract' }),
                        clientName: record.client_name?.trim() || undefined,
                      });
                    }}
                  >
                    {t('contractsList.actions.terminate', { defaultValue: 'Terminate' })}
                  </DropdownMenuItem>
                )}
                {!isSystemManagedDefault && (record.assignment_status ?? record.status) === 'terminated' && (
                  <DropdownMenuItem
                    id="restore-contract-menu-item"
                    className="text-green-600 focus:text-green-600"
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleRestoreContract(record.client_contract_id);
                    }}
                  >
                    {t('contractsList.actions.restore', { defaultValue: 'Restore' })}
                  </DropdownMenuItem>
                )}
                {!isSystemManagedDefault && (record.assignment_status ?? record.status) === 'scheduled' && (
                  // Already active: "Set to Active" would be a no-op, so explain the start date instead.
                  <DropdownMenuItem id="scheduled-start-menu-item" disabled>
                    {t('status.startsOn', {
                      defaultValue: 'Starts {{date}}',
                      date: formatDateValue(record.start_date),
                    })}
                  </DropdownMenuItem>
                )}
                {!isSystemManagedDefault && (record.assignment_status ?? record.status) === 'draft' && (
                  <DropdownMenuItem
                    id="set-to-active-menu-item"
                    className="text-green-600 focus:text-green-600"
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleSetToActive(record.client_contract_id);
                    }}
                  >
                    {t('contractsList.actions.setToActive', { defaultValue: 'Set to Active' })}
                  </DropdownMenuItem>
                )}
                {!isSystemManagedDefault ? (
                  <DropdownMenuItem
                    id="client-contracts-tab-delete-menu-item"
                    className="text-red-600 focus:text-red-600"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (record.contract_id) {
                        setContractToDelete({
                          contractId: record.contract_id,
                          contractName: record.contract_name?.trim()
                            || t('contractsList.empty.untitledContract', { defaultValue: 'Untitled contract' }),
                          clientName: record.client_name?.trim() || undefined,
                        });
                      }
                    }}
                  >
                    {t('common.actions.delete', { defaultValue: 'Delete' })}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        );
      },
    },
  ];

  const filteredClientContracts = clientContracts.filter((contract) => {
    if (!clientSearchTerm) {
      return true;
    }
    const search = clientSearchTerm.toLowerCase();
    return (
      contract.contract_name?.toLowerCase().includes(search) ||
      contract.template_contract_name?.toLowerCase().includes(search) ||
      contract.client_name?.toLowerCase().includes(search)
    );
  });
  const renderRenewalStatusBadge = (status: RenewalQueueRow['status']) => {
    if (status === 'renewing') {
      return <Badge variant="success">{t('clientContracts.upcoming.status.renewing', { defaultValue: 'Renewing' })}</Badge>;
    }
    if (status === 'non_renewing') {
      return <Badge variant="warning">{t('clientContracts.upcoming.status.nonRenewing', { defaultValue: 'Non-renewing' })}</Badge>;
    }
    if (status === 'snoozed') {
      return <Badge variant="info">{t('clientContracts.upcoming.status.snoozed', { defaultValue: 'Snoozed' })}</Badge>;
    }
    if (status === 'completed') {
      return <Badge variant="default-muted">{t('clientContracts.upcoming.status.completed', { defaultValue: 'Completed' })}</Badge>;
    }
    return <Badge variant="default">{t('clientContracts.upcoming.status.pending', { defaultValue: 'Pending' })}</Badge>;
  };

  const handleMarkRenewalRowRenewing = async (row: RenewalQueueRow) => {
    const rowId = row.client_contract_id;
    setPendingUpcomingRenewalActions((current) => ({ ...current, [rowId]: 'mark_renewing' }));
    setRenewalRows((current) =>
      current.map((candidate) =>
        candidate.client_contract_id === rowId
          ? {
              ...candidate,
              status: 'renewing',
              available_actions: getAvailableActionsForStatus('renewing', { hasLiveDraft: rowHasLiveDraft(candidate) }),
            }
          : candidate
      )
    );

    try {
      const result = await markRenewalQueueItemRenewing(rowId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        await refreshRenewalRows();
        return;
      }
      await refreshRenewalRows();
      onRefreshNeeded?.();
    } catch (mutationError) {
      const message = mutationError instanceof Error
        ? mutationError.message
        : t('clientContracts.toasts.failedToMarkRenewing', { defaultValue: 'Failed to mark renewal as renewing' });
      toast.error(message);
      await refreshRenewalRows();
    } finally {
      setPendingUpcomingRenewalActions((current) => ({ ...current, [rowId]: undefined }));
    }
  };

  const handleMarkRenewalRowNonRenewing = async (row: RenewalQueueRow) => {
    const rowId = row.client_contract_id;
    setPendingUpcomingRenewalActions((current) => ({ ...current, [rowId]: 'mark_non_renewing' }));
    setRenewalRows((current) =>
      current.map((candidate) =>
        candidate.client_contract_id === rowId
          ? {
              ...candidate,
              status: 'non_renewing',
              available_actions: getAvailableActionsForStatus('non_renewing', { hasLiveDraft: rowHasLiveDraft(candidate) }),
            }
          : candidate
      )
    );

    try {
      const result = await markRenewalQueueItemNonRenewing(rowId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        await refreshRenewalRows();
        return;
      }
      await refreshRenewalRows();
      onRefreshNeeded?.();
    } catch (mutationError) {
      const message = mutationError instanceof Error
        ? mutationError.message
        : t('clientContracts.toasts.failedToMarkNonRenewing', { defaultValue: 'Failed to mark renewal as non-renewing' });
      toast.error(message);
      await refreshRenewalRows();
    } finally {
      setPendingUpcomingRenewalActions((current) => ({ ...current, [rowId]: undefined }));
    }
  };

  /**
   * "Create renewal draft" from the queue (and from the lapsed list): builds the successor
   * contract from the expiring one and opens it for review. A row that already has a live
   * linked draft links to it and offers the explicit replacement instead.
   */
  const handleCreateRenewalDraft = async (
    row: { client_contract_id: string },
    options: { replace?: boolean } = {}
  ) => {
    const rowId = row.client_contract_id;
    const action: PendingUpcomingRenewalAction = options.replace ? 'replace_renewal_draft' : 'create_renewal_draft';
    setPendingUpcomingRenewalActions((current) => ({ ...current, [rowId]: action }));

    try {
      const result = options.replace
        ? await replaceRenewalDraftForQueueItem(rowId)
        : await createRenewalDraftForQueueItem(rowId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        await refreshRenewalRows();
        return;
      }
      await refreshRenewalRows();
      onRefreshNeeded?.();
      // A lapsed term's successor cannot open the day after an end date months in the past
      // (that would back-bill the gap), so it opens today. Say so: the dates on the draft
      // that opens next are not the ones the operator would expect from the old term.
      if (result.starts_after_lapse && result.start_date) {
        toast.success(
          t('clientContracts.toasts.renewalDraftStartsToday', {
            defaultValue:
              'This term had already ended, so the renewal draft starts today ({{date}}), not the day after the old end date. Review its dates before activating it.',
            date: formatDateValue(result.start_date),
          }),
          { duration: 8000 },
        );
      }
      navigateToContract(result.created_draft_contract_id, result.draft_client_contract_id);
    } catch (mutationError) {
      const message = mutationError instanceof Error
        ? mutationError.message
        : t('clientContracts.toasts.failedToCreateRenewalDraft', { defaultValue: 'Failed to create the renewal draft' });
      toast.error(message);
      await refreshRenewalRows();
    } finally {
      setPendingUpcomingRenewalActions((current) => ({ ...current, [rowId]: undefined }));
      setRenewalDraftToReplace(null);
    }
  };

  const describeLinkedDraftDates = (row: {
    created_draft_start_date?: string | null;
    created_draft_end_date?: string | null;
  }): string => {
    const start = formatDateValue(row.created_draft_start_date ?? undefined);
    const end = row.created_draft_end_date
      ? formatDateValue(row.created_draft_end_date)
      : t('clientContracts.upcoming.openEnded', { defaultValue: 'open-ended' });
    return `${start} – ${end}`;
  };

  const renderLinkedDraftCell = (row: {
    created_draft_contract_id?: string | null;
    created_draft_contract_name?: string | null;
    created_draft_client_contract_id?: string | null;
    created_draft_start_date?: string | null;
    created_draft_end_date?: string | null;
  }) => {
    if (!row.created_draft_contract_id || !row.created_draft_contract_name) {
      return <span className="text-[rgb(var(--color-text-400))]">{t('contractsList.empty.dash', { defaultValue: '—' })}</span>;
    }
    return (
      <button
        type="button"
        data-testid="upcoming-renewals-linked-draft-link"
        className="text-left text-[rgb(var(--color-primary-600))] hover:underline"
        onClick={(event) => {
          event.stopPropagation();
          navigateToContract(row.created_draft_contract_id!, row.created_draft_client_contract_id ?? undefined);
        }}
      >
        <span className="block">{row.created_draft_contract_name}</span>
        <span className="block text-xs text-[rgb(var(--color-text-500))]">{describeLinkedDraftDates(row)}</span>
      </button>
    );
  };

  const renderRenewalModeCell = (row: RenewalQueueRow) => {
    if (row.status === 'non_renewing') {
      return <span>{t('clientContracts.upcoming.status.nonRenewing', { defaultValue: 'Non-renewing' })}</span>;
    }
    if (row.status === 'completed') {
      return <span>{t('clientContracts.upcoming.status.completed', { defaultValue: 'Completed' })}</span>;
    }
    if (row.effective_renewal_mode === 'auto' && row.contract_type === 'fixed-term' && row.auto_renews_on) {
      return (
        <span data-testid="upcoming-renewals-auto-renew-cell">
          {t('clientContracts.upcoming.renewal.auto', {
            defaultValue: 'Auto-renews {{date}}',
            date: formatDateValue(row.auto_renews_on),
          })}
          {row.renewal_term_months
            ? ` · ${t('clientContracts.upcoming.renewal.termMonths', {
              defaultValue: '{{count}} mo',
              count: row.renewal_term_months,
            })}`
            : row.auto_renews_until
              ? ` · ${t('clientContracts.upcoming.renewal.until', {
                defaultValue: 'until {{date}}',
                date: formatDateValue(row.auto_renews_until),
              })}`
              : ''}
        </span>
      );
    }
    if (row.effective_renewal_mode === 'manual') {
      return <span>{t('clientContracts.upcoming.renewal.manual', { defaultValue: 'Manual' })}</span>;
    }
    if (row.effective_renewal_mode === 'none') {
      return <span>{t('clientContracts.upcoming.renewal.none', { defaultValue: 'None' })}</span>;
    }
    return <span className="text-[rgb(var(--color-text-400))]">{t('contractsList.empty.dash', { defaultValue: '—' })}</span>;
  };

  const upcomingRenewalColumns: ColumnDefinition<RenewalQueueRow>[] = [
    {
      title: t('clientContracts.upcoming.columns.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name',
      render: (value, record) => <ClientNameCell clientName={value as string | null | undefined} clientId={record.client_id} logoUrl={record.logoUrl ?? null} />,
    },
    {
      title: t('clientContracts.upcoming.columns.contract', { defaultValue: 'Contract' }),
      dataIndex: 'contract_name',
      render: (value: string | null, record) =>
        typeof value === 'string' && value.trim().length > 0 ? value : record.contract_id,
    },
    {
      title: t('clientContracts.upcoming.columns.type', { defaultValue: 'Type' }),
      dataIndex: 'contract_type',
      render: (value: RenewalQueueRow['contract_type']) => (
        <Badge variant={value === 'evergreen' ? 'info' : 'default'}>
          {value === 'evergreen'
            ? t('clientContracts.upcoming.type.evergreen', { defaultValue: 'Evergreen' })
            : t('clientContracts.upcoming.type.fixedTerm', { defaultValue: 'Fixed-term' })}
        </Badge>
      ),
    },
    {
      title: t('clientContracts.upcoming.columns.renewal', { defaultValue: 'Renewal' }),
      dataIndex: 'effective_renewal_mode',
      render: (_value: RenewalQueueRow['effective_renewal_mode'], record) => renderRenewalModeCell(record),
    },
    {
      title: t('clientContracts.upcoming.columns.renewalDraft', { defaultValue: 'Renewal draft' }),
      dataIndex: 'created_draft_contract_id',
      render: (_value: string | null | undefined, record) => renderLinkedDraftCell(record),
    },
    {
      title: t('clientContracts.upcoming.columns.decisionDue', { defaultValue: 'Decision Due' }),
      dataIndex: 'decision_due_date',
      render: (value: string | undefined) => formatDateValue(value),
    },
    {
      title: t('clientContracts.upcoming.columns.daysUntilDue', { defaultValue: 'Days Until Due' }),
      dataIndex: 'days_until_due',
      render: (value: number | undefined) => {
        if (typeof value !== 'number') {
          return t('contractsList.empty.dash', { defaultValue: '—' });
        }
        // An overdue decision stays visible (the term itself has not ended yet).
        return value < 0 ? (
          <Badge variant="warning" data-testid="upcoming-renewals-overdue-badge">
            {t('clientContracts.upcoming.overdueDays', { defaultValue: '{{count}} days overdue', count: Math.abs(value) })}
          </Badge>
        ) : (
          String(value)
        );
      },
    },
    {
      title: t('clientContracts.upcoming.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'status',
      render: (value: RenewalQueueRow['status']) => renderRenewalStatusBadge(value),
    },
    {
      title: t('clientContracts.upcoming.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'client_contract_id',
      render: (_value: string, row: RenewalQueueRow) => {
        const hasMarkRenewing = row.available_actions.includes('mark_renewing');
        const hasMarkNonRenewing = row.available_actions.includes('mark_non_renewing');
        const hasCreateRenewalDraft = row.available_actions.includes('create_renewal_draft');
        const hasReplaceRenewalDraft = row.available_actions.includes('replace_renewal_draft');
        const isPending = Boolean(pendingUpcomingRenewalActions[row.client_contract_id]);

        if (!hasMarkRenewing && !hasMarkNonRenewing && !hasCreateRenewalDraft && !hasReplaceRenewalDraft) {
          return <span className="text-[rgb(var(--color-text-400))]">{t('contractsList.empty.dash', { defaultValue: '—' })}</span>;
        }

        return (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                id={`upcoming-renewals-row-actions-${row.client_contract_id}`}
                variant="ghost"
                size="sm"
                className="h-8 w-8 p-0"
                data-testid="upcoming-renewals-row-actions-trigger"
                disabled={isPending}
              >
                <span className="sr-only">
                  {t('clientContracts.upcoming.actions.openMenu', { defaultValue: 'Open renewal actions' })}
                </span>
                <MoreVertical className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                data-testid="upcoming-renewals-action-edit"
                onClick={(event) => {
                  event.stopPropagation();
                  navigateToContract(row.contract_id, row.client_contract_id);
                }}
              >
                {t('common.actions.edit', { defaultValue: 'Edit' })}
              </DropdownMenuItem>
              {hasMarkRenewing && (
                <DropdownMenuItem
                  data-testid="upcoming-renewals-action-mark-renewing"
                  disabled={isPending}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleMarkRenewalRowRenewing(row);
                  }}
                >
                  {t('clientContracts.upcoming.actions.markRenewing', { defaultValue: 'Mark renewing' })}
                </DropdownMenuItem>
              )}
              {hasMarkNonRenewing && (
                <DropdownMenuItem
                  data-testid="upcoming-renewals-action-mark-non-renewing"
                  disabled={isPending}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleMarkRenewalRowNonRenewing(row);
                  }}
                >
                  {t('clientContracts.upcoming.actions.markNonRenewing', { defaultValue: 'Mark non-renewing' })}
                </DropdownMenuItem>
              )}
              {hasCreateRenewalDraft && (
                <DropdownMenuItem
                  data-testid="upcoming-renewals-action-create-renewal-draft"
                  disabled={isPending}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleCreateRenewalDraft(row);
                  }}
                >
                  {t('clientContracts.upcoming.actions.createRenewalDraft', { defaultValue: 'Create renewal draft' })}
                </DropdownMenuItem>
              )}
              {hasReplaceRenewalDraft && (
                <DropdownMenuItem
                  data-testid="upcoming-renewals-action-replace-renewal-draft"
                  disabled={isPending}
                  onClick={(event) => {
                    event.stopPropagation();
                    setRenewalDraftToReplace({
                      clientContractId: row.client_contract_id,
                      contractName: row.contract_name ?? row.contract_id,
                      draftName: row.created_draft_contract_name ?? row.created_draft_contract_id ?? '',
                      draftDates: describeLinkedDraftDates(row),
                    });
                  }}
                >
                  {t('clientContracts.upcoming.actions.replaceRenewalDraft', { defaultValue: 'Replace renewal draft' })}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        );
      },
    },
  ];

  /**
   * Read-only listing of auto-renew assignments whose term already ended (pre-fix silent
   * stops and any future missed run). Nothing here revives or back-bills: the operator
   * creates a renewal draft, adjusts its dates and activates it — or confirms non-renewal.
   */
  const lapsedAutoRenewColumns: ColumnDefinition<LapsedAutoRenewRow>[] = [
    {
      title: t('clientContracts.upcoming.columns.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name',
      render: (value, record) => <ClientNameCell clientName={value as string | null | undefined} clientId={record.client_id} logoUrl={record.logoUrl ?? null} />,
    },
    {
      title: t('clientContracts.upcoming.columns.contract', { defaultValue: 'Contract' }),
      dataIndex: 'contract_name',
      render: (value: string | null, record) =>
        typeof value === 'string' && value.trim().length > 0 ? value : record.contract_id,
    },
    {
      title: t('clientContracts.lapsed.columns.endedOn', { defaultValue: 'Term ended' }),
      dataIndex: 'end_date',
      render: (value: string) => formatDateValue(value),
    },
    {
      title: t('clientContracts.lapsed.columns.daysSinceEnd', { defaultValue: 'Days since end' }),
      dataIndex: 'days_since_end',
      render: (value: number) => String(value),
    },
    {
      title: t('clientContracts.upcoming.columns.renewalDraft', { defaultValue: 'Renewal draft' }),
      dataIndex: 'created_draft_contract_id',
      render: (_value: string | null | undefined, record) => renderLinkedDraftCell(record),
    },
    {
      title: t('clientContracts.upcoming.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'client_contract_id',
      render: (_value: string, row: LapsedAutoRenewRow) => {
        const isPending = Boolean(pendingUpcomingRenewalActions[row.client_contract_id]);
        const hasReplaceRenewalDraft = row.available_actions.includes('replace_renewal_draft');
        return (
          <Button
            id={`lapsed-auto-renew-create-draft-${row.client_contract_id}`}
            variant="ghost"
            size="sm"
            disabled={isPending}
            data-testid="lapsed-auto-renew-action-create-renewal-draft"
            onClick={(event) => {
              event.stopPropagation();
              if (hasReplaceRenewalDraft) {
                setRenewalDraftToReplace({
                  clientContractId: row.client_contract_id,
                  contractName: row.contract_name ?? row.contract_id,
                  draftName: row.created_draft_contract_name ?? row.created_draft_contract_id ?? '',
                  draftDates: describeLinkedDraftDates(row),
                });
                return;
              }
              void handleCreateRenewalDraft(row);
            }}
          >
            {hasReplaceRenewalDraft
              ? t('clientContracts.upcoming.actions.replaceRenewalDraft', { defaultValue: 'Replace renewal draft' })
              : t('clientContracts.upcoming.actions.createRenewalDraft', { defaultValue: 'Create renewal draft' })}
          </Button>
        );
      },
    },
  ];

  const totalUpcomingRenewals = renewalRows.length;

  const renewalBucketOptions: SelectOption[] = [
    { value: '30', label: t('clientContracts.upcoming.window.next30', { defaultValue: 'Next 30 days' }) },
    { value: '60', label: t('clientContracts.upcoming.window.next60', { defaultValue: 'Next 60 days' }) },
    { value: '90', label: t('clientContracts.upcoming.window.next90', { defaultValue: 'Next 90 days' }) },
    { value: 'all', label: t('clientContracts.upcoming.window.all', { defaultValue: 'All' }) },
  ];

  const filteredUpcomingRenewals = renewalRows.filter((row) => {
    const daysUntilDue = row.days_until_due ?? Number.MAX_SAFE_INTEGER;
    // Overdue rows (negative days) stay in every window: their term has not ended yet, so
    // an upcoming auto-renewal can still be marked non-renewing in time.
    if (renewalsWindow !== 'all' && daysUntilDue > Number(renewalsWindow)) {
      return false;
    }

    if (!renewalsSearchTerm.trim()) {
      return true;
    }

    const search = renewalsSearchTerm.toLowerCase();
    const formattedDecisionDueDate = formatDateValue(row.decision_due_date).toLowerCase();
    return (
      row.client_name?.toLowerCase().includes(search) ||
      row.contract_name?.toLowerCase().includes(search) ||
      row.client_id.toLowerCase().includes(search) ||
      row.contract_id.toLowerCase().includes(search) ||
      row.decision_due_date?.toLowerCase().includes(search) ||
      formattedDecisionDueDate.includes(search)
    );
  });

  if (isLoading) {
    return (
      <Card size="2">
        <Box p="4">
          <LoadingIndicator
            className="py-12 text-muted-foreground"
            layout="stacked"
            spinnerProps={{ size: 'md' }}
            text={t('clientContracts.loading', { defaultValue: 'Loading client contracts...' })}
            textClassName="text-muted-foreground"
          />
        </Box>
      </Card>
    );
  }

  if (error) {
    return (
      <Card size="2">
        <Box p="4">
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        </Box>
      </Card>
    );
  }

  return (
    <>
      <Card size="2">
        <Box p="4">
          <Tabs
            value={contractsViewTab}
            onValueChange={setContractsViewTab}
            data-testid="client-contracts-upcoming-renewals-tabs"
          >
            <TabsList className="mb-4">
              <TabsTrigger value="contracts" data-testid="client-contracts-tab-trigger">
                {t('clientContracts.tabs.contracts', { defaultValue: 'Contracts' })}
              </TabsTrigger>
              <TabsTrigger value="upcoming-renewals" data-testid="upcoming-renewals-tab-trigger">
                {t('clientContracts.tabs.upcomingRenewals', {
                  defaultValue: 'Upcoming Renewals ({{count}})',
                  count: totalUpcomingRenewals,
                })}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="contracts">
              <div className="mb-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                <div className="relative max-w-md w-full">
                  <Search
                    className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    type="text"
                    placeholder={t('clientContracts.search.placeholder', {
                      defaultValue: 'Search by client or contract...',
                    })}
                    value={clientSearchTerm}
                    onChange={(event) => setClientSearchTerm(event.target.value)}
                    className="pl-10"
                    aria-label={t('clientContracts.search.ariaLabel', { defaultValue: 'Search client contracts' })}
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  <ContractDialog
                    onContractSaved={() => {
                      void fetchClientContracts();
                      onRefreshNeeded?.();
                    }}
                    triggerButton={
                      <Button
                        id="quick-add-contract-button"
                        variant="outline"
                        className="inline-flex items-center gap-2"
                      >
                        <Plus className="h-4 w-4" />
                        {t('contractsList.actions.quickAdd', { defaultValue: 'Quick Add' })}
                      </Button>
                    }
                  />
                  <Button
                    id="client-wizard-button"
                    onClick={() => {
                      setDraftToResume(null);
                      setShowClientWizard(true);
                    }}
                    className="inline-flex items-center gap-2 bg-gradient-to-r from-blue-600 to-[rgb(var(--color-primary-600))] text-white hover:from-blue-700 hover:to-[rgb(var(--color-primary-700))]"
                  >
                    <Wand2 className="h-4 w-4" />
                    {t('contractsList.actions.createContract', { defaultValue: 'Create Contract' })}
                  </Button>
                </div>
              </div>

              {filteredClientContracts.length === 0 ? (
                <div className="py-8 text-center text-muted-foreground">
                  {t('clientContracts.empty.noMatches', { defaultValue: 'No client contracts match your search.' })}
                </div>
              ) : (
                <DataTable id="client-account-contracts-table"
                  data={filteredClientContracts}
                  columns={clientContractColumns}
                  pagination
                  onRowClick={(record) => navigateToContract(record.contract_id, record.client_contract_id)}
                  rowClassName={() => 'cursor-pointer'}
                />
              )}
            </TabsContent>

            <TabsContent value="upcoming-renewals">
              <section
                data-testid="upcoming-renewals-widget"
                className="mb-4 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-100))] p-4"
              >
                <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                  <div>
                    <h3 className="text-sm font-semibold">
                      {t('clientContracts.upcoming.title', { defaultValue: 'Upcoming Renewals' })}
                    </h3>
                    <p className="text-xs text-[rgb(var(--color-text-500))]">
                      {t('clientContracts.upcoming.description', {
                        defaultValue: 'Contracts with renewal decisions due within the selected window.',
                      })}
                    </p>
                  </div>
                  <div
                    className="w-full md:w-[240px]"
                    data-testid="upcoming-renewals-bucket-filter-dropdown"
                  >
                    <CustomSelect
                      id="upcoming-renewals-bucket-filter-select"
                      options={renewalBucketOptions}
                      value={renewalsWindow}
                      onValueChange={(value) => setRenewalsWindow(value as UpcomingRenewalWindow)}
                      placeholder={t('clientContracts.upcoming.windowPlaceholder', {
                        defaultValue: 'Select renewal window',
                      })}
                    />
                  </div>
                </div>
              </section>

              <div className="mb-4 relative max-w-md w-full">
                <Search
                  className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  type="text"
                  placeholder={t('clientContracts.upcoming.filterPlaceholder', {
                    defaultValue: 'Filter upcoming renewals...',
                  })}
                  value={renewalsSearchTerm}
                  onChange={(event) => setRenewalsSearchTerm(event.target.value)}
                  className="pl-10"
                  aria-label={t('clientContracts.upcoming.filterAriaLabel', {
                    defaultValue: 'Filter upcoming renewals',
                  })}
                  data-testid="upcoming-renewals-list-filter"
                />
              </div>

              {filteredUpcomingRenewals.length === 0 ? (
                <div
                  className="rounded-md border border-dashed border-[rgb(var(--color-border-200))] p-4 text-sm text-[rgb(var(--color-text-500))]"
                  data-testid="upcoming-renewals-empty-state"
                >
                  {t('clientContracts.upcoming.empty', {
                    defaultValue: 'No upcoming renewals for the selected window.',
                  })}
                </div>
              ) : (
                <DataTable id="client-contract-renewals-table"
                  data={filteredUpcomingRenewals}
                  columns={upcomingRenewalColumns}
                  pagination
                  onRowClick={(record) => navigateToContract(record.contract_id, record.client_contract_id)}
                  rowClassName={() => 'cursor-pointer'}
                />
              )}

              {lapsedAutoRenewRows.length > 0 && (
                <section className="mt-6" data-testid="lapsed-auto-renewals-section">
                  <h3 className="text-sm font-semibold">
                    {t('clientContracts.lapsed.title', { defaultValue: 'Lapsed auto-renew contracts' })}
                  </h3>
                  <p className="mb-3 text-xs text-[rgb(var(--color-text-500))]">
                    {t('clientContracts.lapsed.description', {
                      defaultValue: 'Auto-renew contracts whose term already ended. They are not renewed or back-billed automatically: create a renewal draft, adjust its dates and activate it, or confirm non-renewal.',
                    })}
                    {' '}
                    {lapsedAutoRenewBounds.truncated && (
                      <>
                        {' '}
                        <span data-testid="lapsed-auto-renewals-truncated">
                          {t('clientContracts.lapsed.truncated', {
                            defaultValue: 'Only the most recent {{shown}} are listed.',
                            shown: lapsedAutoRenewRows.length,
                          })}
                        </span>
                      </>
                    )}
                  </p>
                  <DataTable id="client-contract-lapsed-auto-renewals-table"
                    data={lapsedAutoRenewRows}
                    columns={lapsedAutoRenewColumns}
                    pagination
                    onRowClick={(record) => navigateToContract(record.contract_id, record.client_contract_id)}
                    rowClassName={() => 'cursor-pointer'}
                  />
                  {lapsedAutoRenewBounds.truncated && (
                    <Button id="load-more-lapsed-renewals" disabled={loadingLapsed} onClick={loadMoreLapsed}>
                      {t('clientContracts.lapsed.loadMore', { defaultValue: 'Next' })}
                    </Button>
                  )}
                </section>
              )}
            </TabsContent>
          </Tabs>
        </Box>
      </Card>
      <ContractWizard
        open={showClientWizard}
        onOpenChange={(open) => {
          if (!open) {
            setDraftToResume(null);
          }
          setShowClientWizard(open);
        }}
        onComplete={() => {
          setShowClientWizard(false);
          setDraftToResume(null);
          void fetchClientContracts();
          onRefreshNeeded?.();
        }}
        editingContract={draftToResume}
      />
      <ConfirmationDialog
        id="client-contracts-tab-replace-renewal-draft-confirmation"
        isOpen={!!renewalDraftToReplace}
        onClose={() => setRenewalDraftToReplace(null)}
        onConfirm={() => {
          if (renewalDraftToReplace) {
            void handleCreateRenewalDraft(
              { client_contract_id: renewalDraftToReplace.clientContractId },
              { replace: true }
            );
          }
        }}
        title={t('clientContracts.dialogs.replaceRenewalDraft.title', { defaultValue: 'Replace renewal draft?' })}
        message={
          renewalDraftToReplace
            ? t('clientContracts.dialogs.replaceRenewalDraft.message', {
              defaultValue: 'The renewal draft "{{draftName}}" ({{draftDates}}) is linked to {{contractName}}. Replacing it unlinks that draft — it stays as an ordinary draft contract and will no longer complete this renewal — and creates a new draft for the term now ending.',
              draftName: renewalDraftToReplace.draftName,
              draftDates: renewalDraftToReplace.draftDates,
              contractName: renewalDraftToReplace.contractName,
            })
            : ''
        }
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        confirmLabel={t('clientContracts.upcoming.actions.replaceRenewalDraft', { defaultValue: 'Replace renewal draft' })}
      />
      <ConfirmationDialog
        id="client-contracts-tab-delete-confirmation"
        isOpen={!!contractToDelete}
        onClose={() => {
          if (!isDeletingContract) {
            setContractToDelete(null);
          }
        }}
        onConfirm={confirmDeleteContract}
        title={t('contractsList.dialogs.deleteClient.title', { defaultValue: 'Delete client contract?' })}
        message={
          contractToDelete
            ? t('contractsList.dialogs.deleteClient.message', {
              defaultValue: 'Are you sure you want to permanently delete the client contract "{{contractName}}"{{clientSuffix}}? This action cannot be undone.',
              contractName: contractToDelete.contractName,
              clientSuffix: contractToDelete.clientName
                ? t('contractsList.dialogs.deleteClient.clientSuffix', {
                  defaultValue: ' for {{clientName}}',
                  clientName: contractToDelete.clientName,
                })
                : '',
            })
            : ''
        }
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        confirmLabel={isDeletingContract
          ? t('contractsList.actions.deleting', { defaultValue: 'Deleting…' })
          : t('common.actions.delete', { defaultValue: 'Delete' })}
        isConfirming={isDeletingContract}
      />
      <ConfirmationDialog
        id="client-contracts-tab-terminate-confirmation"
        isOpen={!!contractToTerminate}
        onClose={() => {
          if (!isTerminatingContract) {
            setContractToTerminate(null);
          }
        }}
        onConfirm={() => void handleTerminateContract(contractToTerminate?.clientContractId)}
        title={t('clientContracts.dialogs.terminate.title', { defaultValue: 'Terminate client contract?' })}
        message={
          contractToTerminate
            ? t('clientContracts.dialogs.terminate.message', {
              defaultValue: 'Are you sure you want to terminate "{{contractName}}"{{clientSuffix}}?',
              contractName: contractToTerminate.contractName,
              clientSuffix: contractToTerminate.clientName
                ? t('clientContracts.dialogs.terminate.clientSuffix', {
                  defaultValue: ' for {{clientName}}',
                  clientName: contractToTerminate.clientName,
                })
                : '',
            })
            : ''
        }
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        confirmLabel={isTerminatingContract
          ? t('contractsList.actions.deleting', { defaultValue: 'Deleting…' })
          : t('contractsList.actions.terminate', { defaultValue: 'Terminate' })}
        isConfirming={isTerminatingContract}
      />
    </>
  );
};

export default ClientContractsTab;
