'use client';

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import dynamic from 'next/dynamic';
import { useSearchParams, useRouter } from 'next/navigation';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { AlertCircle, CalendarClock, FileText, Layers3, Package, Users, Save, Pencil, X, Check, File, Upload, Trash2, Eye } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Badge } from '@alga-psa/ui/components/Badge';
import BackNav from '@alga-psa/ui/components/BackNav';
import { useRecordCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { Button } from '@alga-psa/ui/components/Button';
import { Label } from '@alga-psa/ui/components/Label';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Switch } from '@alga-psa/ui/components/Switch';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useDrawer } from '@alga-psa/ui';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '../../../lib/catalog/marketplaceFlag';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import type {
  ColumnDefinition,
  IClient,
  IContract,
  IContractAssignmentSummary,
  IDocument,
  IStatus,
  IInvoiceTemplate,
  IQuote,
  InvoiceViewModel as BillingInvoiceViewModel
} from '@alga-psa/types';
import {
  getContractById,
  getContractSummary,
  getContractAssignments,
  updateContract,
  deleteContract,
} from '@alga-psa/billing/actions/contractActions';
import { getQuoteByConvertedContractId } from '@alga-psa/billing/actions/quoteActions';
import type { IContractSummary } from '@alga-psa/billing/actions/contractActions';
import {
  getClientContractByIdForBilling,
  updateClientContractForBilling,
  getClientByIdForBilling,
} from '@alga-psa/billing/actions/billingClientsActions';
import { getAllBoards } from '@alga-psa/reference-data/actions/boardActions';
import { getTicketStatuses } from '@alga-psa/reference-data/actions/status-actions/statusActions';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import { fetchInvoicesByContract } from '@alga-psa/billing/actions/invoiceQueries';
import { getInvoiceTemplates } from '@alga-psa/billing/actions/invoiceTemplates';

import { useBillingFrequencyOptions } from '@alga-psa/billing/hooks/useBillingEnumOptions';
import { resolveEffectiveContractCadence } from '@shared/billingClients/clientCadenceFrequencyRule';
import { useClientBillingSchedule } from '../../../hooks/useClientBillingSchedule';
import {
  ClientCadenceFrequencyNotice,
  ClientCadenceCycleUnavailableNotice,
  ContractCadenceFrequencyNotice,
} from './ClientCadenceFrequencyNotice';
import { AssignmentBillingProfileField } from './AssignmentBillingProfileField';
import { useTenant } from '@alga-psa/ui/components/providers/TenantProvider';
import ContractHeader from './ContractHeader';
import ContractLines from './ContractLines';
import ContractOverview from './ContractOverview';
import PricingSchedules from './PricingSchedules';
import ContractDiscounts from './ContractDiscounts';
import InvoicePreviewPanel from '../invoicing/InvoicePreviewPanel';
import { Temporal } from '@js-temporal/polyfill';
import { toPlainDate, toISODate, toCalendarDisplayDate } from '@alga-psa/core';
import { currencyFractionDigits, displayCurrencySymbol } from '@alga-psa/core/formatters';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';

import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { cn } from '@alga-psa/ui/lib/utils';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useUnsavedNavigationGuard } from '../../../hooks/useUnsavedNavigationGuard';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

interface ContractSimulatorProps {
  contractId: string;
  clientContractId: string | null;
  clientId: string | null;
}

// Dynamic import for the contract simulator (EE/OSS modular pattern)
// Uses dynamic import with type assertion due to TypeScript bundler mode resolution issues
// A component, not inline JSX, so the dynamic() loading copy can reach
// useTranslation from module scope.
function ContractSimulatorSkeleton() {
  const { t } = useTranslation('msp/contracts');
  return (
    <Card>
      <CardContent className="py-8">
        <LoadingIndicator
          layout="stacked"
          text={t('contractDetail.simulatorLoading', { defaultValue: 'Loading simulator...' })}
          spinnerProps={{ size: 'sm' }}
        />
      </CardContent>
    </Card>
  );
}

const ContractSimulator = dynamic(
  () =>
    import('@product/billing/entry').then(
      (mod) =>
        (mod as unknown as { ContractSimulator: React.ComponentType<ContractSimulatorProps> })
          .ContractSimulator
    ),
  {
    loading: () => <ContractSimulatorSkeleton />,
    ssr: false,
  }
);


const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const normalizeRenewalMode = (value: unknown): 'none' | 'manual' | 'auto' | undefined => {
  return value === 'none' || value === 'manual' || value === 'auto' ? value : undefined;
};

// Single source of truth for how an assignment is shaped when it enters the editor.
// Used both to seed edit state and as the baseline the dirty check compares against,
// so opening the editor without changing anything compares equal.
const normalizeAssignmentForEdit = (
  source: IContractAssignmentSummary
): IContractAssignmentSummary => ({
  ...source,
  start_date: source.start_date ? toISODate(toPlainDate(source.start_date)) : null,
  end_date: source.end_date ? toISODate(toPlainDate(source.end_date)) : null,
  use_tenant_renewal_defaults:
    typeof source.use_tenant_renewal_defaults === 'boolean'
      ? source.use_tenant_renewal_defaults
      : true,
  renewal_mode: normalizeRenewalMode(source.renewal_mode) ?? 'manual',
  notice_period_days:
    Number.isInteger(source.notice_period_days) && Number(source.notice_period_days) >= 0
      ? Number(source.notice_period_days)
      : undefined,
  renewal_term_months:
    Number.isInteger(source.renewal_term_months) && Number(source.renewal_term_months) > 0
      ? Number(source.renewal_term_months)
      : undefined,
  renewal_ticket_board_id: source.renewal_ticket_board_id ?? null,
  renewal_ticket_status_id: source.renewal_ticket_status_id ?? null,
});

const assignmentsDiffer = (
  first: IContractAssignmentSummary,
  second: IContractAssignmentSummary
): boolean => {
  const a = first as unknown as Record<string, unknown>;
  const b = second as unknown as Record<string, unknown>;
  return Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).some(
    (key) => (a[key] ?? null) !== (b[key] ?? null)
  );
};

function getCurrencyMeta(currencyCode: string): { fractionDigits: number; symbol: string } {
  // The product's own glyph, so a ZAR contract shows "R" and not Intl's "ZAR".
  return {
    fractionDigits: currencyFractionDigits(currencyCode),
    symbol: displayCurrencySymbol(currencyCode),
  };
}

interface ContractDetailProps {
  resolvedContractId?: string | null;
  resolvedClientContractId?: string | null;
  /** Documents fetched server-side when viewing documents tab */
  serverDocuments?: IDocument[] | null;
  /** Current user ID fetched server-side */
  serverUserId?: string | null;
  /** Optional injected UI for client quick view (e.g. @alga-psa/clients ClientDetails).
   *  If omitted, falls back to a minimal drawer with a link to open the client page. */
  renderClientDetails?: (args: { id: string; client: IClient }) => React.ReactNode;
}

interface ContractInvoicePreviewDrawerContentProps {
  invoiceId: string;
  templates: IInvoiceTemplate[];
  initialTemplateId: string;
  isFinalized: boolean;
}

const ContractInvoicePreviewDrawerContent: React.FC<ContractInvoicePreviewDrawerContentProps> = ({
  invoiceId,
  templates,
  initialTemplateId,
  isFinalized
}) => {
  const [selectedTemplateId, setSelectedTemplateId] = useState(initialTemplateId);

  return (
    <InvoicePreviewPanel
      invoiceId={invoiceId}
      templates={templates}
      selectedTemplateId={selectedTemplateId}
      onTemplateChange={setSelectedTemplateId}
      isFinalized={isFinalized}
    />
  );
};

const ContractDetail: React.FC<ContractDetailProps> = ({
  resolvedContractId,
  resolvedClientContractId,
  serverDocuments,
  serverUserId,
  renderClientDetails
}) => {
  const { t } = useTranslation('msp/contracts');
  const { formatCurrency, formatDate: formatInstant } = useFormatters();
  // Calendar days (assignment/invoice dates in timestamp columns) are pinned with
  // toCalendarDisplayDate; created_at/updated_at are true instants and use formatInstant.
  const formatDate = (value?: string | Date | null): string => {
    const displayDate = toCalendarDisplayDate(value);
    return displayDate ? formatInstant(displayDate, { dateStyle: 'medium' }) : '—';
  };
  const formatTimestamp = (value?: string | Date | null): string =>
    value ? formatInstant(value, { dateStyle: 'medium' }) : '—';
  const billingFrequencyOptions = useBillingFrequencyOptions();
  const searchParams = useSearchParams();
  const router = useRouter();
  const {
    enabled: contractSimulatorEnabled,
    loading: contractSimulatorFlagLoading,
  } = useFeatureFlag('contract-simulator', {
    defaultValue: false,
  });
  const marketplaceSubscriptionsFlag = useFeatureFlag(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, {
    defaultValue: false,
  });
  const marketplaceSubscriptionsEnabled =
    typeof marketplaceSubscriptionsFlag === 'boolean'
      ? marketplaceSubscriptionsFlag
      : !marketplaceSubscriptionsFlag?.loading &&
        !marketplaceSubscriptionsFlag?.error &&
        Boolean(marketplaceSubscriptionsFlag?.enabled);
  const contractId = (searchParams?.get('contractId') ?? resolvedContractId ?? null) as string | null;
  const clientContractId = searchParams?.get('clientContractId') ?? resolvedClientContractId ?? null;
  const urlFocusedContractLineId = searchParams?.get('contractLineId') ?? null;
  // Overview "Edit"/"View details" request: focus a line and (unless read-only) open it in edit mode.
  // Held in state, not the URL, so the edit intent is one-shot and never survives a reload.
  const [lineFocusRequest, setLineFocusRequest] = useState<{ lineId: string; edit: boolean; seq: number } | null>(null);
  const focusedContractLineId = lineFocusRequest?.lineId ?? urlFocusedContractLineId;
  const tenant = useTenant()!;
  const { getDocumentsByContractId, renderDocuments } = useDocumentsCrossFeature();

  const [contract, setContract] = useState<IContract | null>(null);
  useRecordCrumb(contract?.contract_name);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const validTabs = useMemo(() => new Set(['edit', 'lines', 'pricing', 'discounts', 'documents', 'invoices', 'simulator']), []);
  const initialTab = useMemo(() => {
    const requested = searchParams?.get('contractView');
    if (!requested || !validTabs.has(requested)) {
      return 'edit';
    }

    return requested === 'simulator' && !contractSimulatorEnabled ? 'edit' : requested;
  }, [contractSimulatorEnabled, searchParams, validTabs]);

  const [activeTab, setActiveTab] = useState(initialTab);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [summary, setSummary] = useState<IContractSummary | null>(null);
  const [assignments, setAssignments] = useState<IContractAssignmentSummary[]>([]);
  // Use server-provided documents if available, otherwise start empty
  const [documents, setDocuments] = useState<IDocument[]>(serverDocuments || []);
  const [contractInvoices, setContractInvoices] = useState<BillingInvoiceViewModel[]>([]);
  const [invoiceTemplates, setInvoiceTemplates] = useState<IInvoiceTemplate[]>([]);
  const [isLoadingInvoices, setIsLoadingInvoices] = useState(false);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  const [sourceQuote, setSourceQuote] = useState<IQuote | null>(null);
  // Use server-provided userId if available
  const [currentUserId, setCurrentUserId] = useState<string>(serverUserId || '');

  const { openDrawer, replaceDrawer } = useDrawer();

  // Confirmation dialog state
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  // Edit tab state
  const [editContractName, setEditContractName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editStatus, setEditStatus] = useState<string>('draft');
  const [editBillingFrequency, setEditBillingFrequency] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [isFormInitialized, setIsFormInitialized] = useState(false);
  // Normalised form values captured at initialisation; the dirty check compares against these.
  const [formBaseline, setFormBaseline] = useState<{
    name: string;
    description: string;
    status: string;
    billingFrequency: string;
  } | null>(null);
  // Per-assignment baseline overrides (e.g. a stale renewal status cleared on load).
  const [assignmentBaselineOverrides, setAssignmentBaselineOverrides] = useState<
    Record<string, IContractAssignmentSummary>
  >({});

  // Assignment editing state
  const [editingAssignmentId, setEditingAssignmentId] = useState<string | null>(null);
  const [editAssignments, setEditAssignments] = useState<Record<string, IContractAssignmentSummary>>({});
  const [preEditSnapshot, setPreEditSnapshot] = useState<IContractAssignmentSummary | null>(null);
  const [renewalTicketBoards, setRenewalTicketBoards] = useState<Array<{ value: string; label: string }>>([]);
  const [renewalTicketStatuses, setRenewalTicketStatuses] = useState<Array<{ value: string; label: string }>>([]);
  const [loadingRenewalTicketStatuses, setLoadingRenewalTicketStatuses] = useState(false);

  // Contract fields editing state
  const [isEditingName, setIsEditingName] = useState(false);
  const [isEditingDescription, setIsEditingDescription] = useState(false);

  // PO Amount input state for formatting (stores display value while editing)
  const [poAmountInputs, setPoAmountInputs] = useState<Record<string, string>>({});

  const currencyMeta = useMemo(() => {
    const currencyCode = contract?.currency_code ?? 'USD';
    const { fractionDigits, symbol } = getCurrencyMeta(currencyCode);

    return {
      currencyCode,
      fractionDigits,
      minorUnitFactor: Math.pow(10, fractionDigits),
      symbol,
    };
  }, [contract?.currency_code]);
  const formatMinorCurrency = useCallback((amountMinorUnits: number, currencyCode: string) => {
    const { fractionDigits } = getCurrencyMeta(currencyCode);
    const majorUnits = Number(amountMinorUnits) / Math.pow(10, fractionDigits);
    return formatCurrency(majorUnits, currencyCode);
  }, [formatCurrency]);

  const renewalModeOptions = useMemo(
    () => [
      { value: 'manual', label: t('renewal.modes.manual', { defaultValue: 'Manual renewal' }) },
      { value: 'auto', label: t('renewal.modes.auto', { defaultValue: 'Auto-renew' }) },
      { value: 'none', label: t('renewal.modes.none', { defaultValue: 'Non-renewing' }) },
    ],
    [t]
  );
  const primaryAssignment =
    assignments.find((assignment) => assignment.client_contract_id === clientContractId) ??
    assignments[0] ??
    null;
  const primaryAssignmentStatus = primaryAssignment?.assignment_status ?? 'draft';
  const isLiveClientContract =
    contract?.is_template === false && primaryAssignment !== null;
  const contractClientId = primaryAssignment?.client_id ?? contract?.owner_client_id ?? null;
  // The Contract Lines tab loads this too; the header needs it to name the cycle
  // its client-cadence lines actually bill on.
  const { schedule: contractClientSchedule } = useClientBillingSchedule(contractClientId);
  const contractClientBillingCycle = contractClientSchedule?.billingCycle ?? null;
  // Client-cadence lines on their billing profile's own cycle, and whether any
  // are left on the client's.
  const profileCycleLineCount = summary?.billedProfileCycleLineCount ?? 0;
  const hasLinesOnClientCycle = (summary?.billedClientCadenceLineCount ?? 0) > profileCycleLineCount;
  // With no billing line on the contract's own schedule, the engine derives
  // every line's service periods from the client's billing cycle and never reads
  // this frequency — so the header states the cycle instead of offering a
  // choice. Only once the summary has loaded: an unresolved summary is not "no
  // lines on the contract's own schedule", and saving the card on that
  // assumption would rewrite the stored frequency of a contract that has them.
  const headerFrequencyFollowsClient =
    summary !== null && summary.billedClientCadenceLineCount > 0 && summary.billedContractCadenceLineCount === 0;
  // What the contract actually bills on, derived from the lines' effective
  // schedules rather than the stored header value: a contract whose only line
  // is a quarterly contract-cadence line bills quarterly even though quick add
  // recorded the client's monthly cycle on the header. Mixed schedules say so
  // instead of naming one of them. Inactive lines bill nothing, so the summary
  // leaves them out of both counts.
  const headerBilledCadence = useMemo(
    () =>
      summary === null
        ? ({ status: 'unknown' } as const)
        : resolveEffectiveContractCadence({
            contractCadenceFrequencies: [
              ...(summary.billedContractCadenceFrequencies ?? []),
              ...(summary.billedProfileCycles ?? []),
            ],
            hasClientCadenceLines: hasLinesOnClientCycle,
            clientBillingCycle: contractClientBillingCycle,
          }),
    [summary, hasLinesOnClientCycle, contractClientBillingCycle],
  );
  // Lines on the contract's own schedule carry their own frequency, which is
  // the one the engine bills; this header column is never read for them. So the
  // select is replaced by what those lines bill rather than offering an edit
  // that saves a value nothing acts on (and that the derived stat ignores).
  const headerFrequencyFollowsLines = summary !== null && summary.billedContractCadenceLineCount > 0;
  // The select is offered only while neither the client's schedule nor a line's
  // own schedule decides the frequency — an empty contract, where the stored
  // value is still the default a first line is authored from.
  const headerFrequencyEditable = !headerFrequencyFollowsClient && !headerFrequencyFollowsLines;
  const isSystemManagedDefault = contract?.is_system_managed_default === true;
  const primaryAssignmentUsesTenantRenewalDefaults =
    primaryAssignment?.use_tenant_renewal_defaults !== false;
  const formatStatusLabel = useCallback((status?: string) => {
    if (status === 'active') return t('status.active', { defaultValue: 'Active' });
    if (status === 'scheduled') return t('status.scheduled', { defaultValue: 'Scheduled' });
    if (status === 'terminated') return t('status.terminated', { defaultValue: 'Terminated' });
    if (status === 'expired') return t('status.expired', { defaultValue: 'Expired' });
    return t('status.draft', { defaultValue: 'Draft' });
  }, [t]);
  const formatRenewalModeLabelInHeader = useCallback((value: unknown): string => {
    const mode = normalizeRenewalMode(value);
    if (mode === 'auto') return t('renewal.modes.auto', { defaultValue: 'Auto-renew' });
    if (mode === 'none') return t('renewal.modes.none', { defaultValue: 'Non-renewing' });
    return t('renewal.modes.manual', { defaultValue: 'Manual renewal' });
  }, [t]);

  useEffect(() => {
    let isMounted = true;

    const loadSourceQuote = async () => {
      if (!contractId) {
        if (isMounted) {
          setSourceQuote(null);
        }
        return;
      }

      try {
        const result = await getQuoteByConvertedContractId(contractId);
        if (!isMounted) {
          return;
        }

        if (result && !('permissionError' in result)) {
          setSourceQuote(result);
          return;
        }

        setSourceQuote(null);
      } catch (sourceQuoteError) {
        console.error('Failed to load source quote for contract detail:', sourceQuoteError);
        if (isMounted) {
          setSourceQuote(null);
        }
      }
    };

    void loadSourceQuote();

    return () => {
      isMounted = false;
    };
  }, [contractId]);
  const primaryAssignmentRenewalMode = normalizeRenewalMode(
    primaryAssignment?.effective_renewal_mode ?? primaryAssignment?.renewal_mode
  );
  const primaryAssignmentNoticePeriod =
    primaryAssignment?.effective_notice_period_days ?? primaryAssignment?.notice_period_days;
  const editingAssignment = editingAssignmentId ? editAssignments[editingAssignmentId] : null;
  const editingRenewalTicketBoardId = editingAssignment?.renewal_ticket_board_id ?? null;

  // Uses history.replaceState to avoid a Next.js soft navigation: router.replace
  // would re-render the billing route server-side on every subtab click, which
  // remounts the detail view and flashes a loading skeleton.
  const updateContractViewParam = useCallback((tabValue: string) => {
    if (typeof window === 'undefined') {
      return;
    }
    const params = new URLSearchParams(window.location.search);
    if (tabValue === 'edit') {
      params.delete('contractView');
    } else {
      params.set('contractView', tabValue);
    }
    const queryString = params.toString();
    window.history.replaceState(null, '', queryString ? `/msp/billing?${queryString}` : '/msp/billing');
  }, []);

  // Sync tab state FROM URL changes (e.g., browser back/forward)
  // Don't include activeTab in deps - handleTabChange handles state → URL direction
  useEffect(() => {
    const requested = searchParams?.get('contractView');
    if (requested === 'simulator' && !contractSimulatorEnabled) {
      setActiveTab('edit');
      if (!contractSimulatorFlagLoading) {
        updateContractViewParam('edit');
      }
      return;
    }

    if (requested && validTabs.has(requested)) {
      setActiveTab(requested);
    } else if (!requested) {
      setActiveTab('edit');
    }
  }, [
    contractSimulatorEnabled,
    contractSimulatorFlagLoading,
    searchParams,
    updateContractViewParam,
    validTabs,
  ]);

  // Sync documents from server props when they change (e.g., after router.refresh())
  useEffect(() => {
    if (serverDocuments !== undefined && serverDocuments !== null) {
      setDocuments(serverDocuments);
    }
  }, [serverDocuments]);

  // Sync userId from server props when it changes
  useEffect(() => {
    if (serverUserId) {
      setCurrentUserId(serverUserId);
    }
  }, [serverUserId]);

  useEffect(() => {
    let active = true;

    const loadRenewalTicketBoards = async () => {
      try {
        const boards = await getAllBoards(true);
        if (!active) {
          return;
        }

        setRenewalTicketBoards(
          boards.map((board) => ({
            value: board.board_id ?? '',
            label: board.board_name ?? t('contractDetail.unnamedBoard', { defaultValue: 'Unnamed board' }),
          }))
        );
      } catch (loadError) {
        if (active) {
          console.error('Failed to load renewal ticket boards:', loadError);
          setRenewalTicketBoards([]);
        }
      }
    };

    loadRenewalTicketBoards();

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;

    const loadRenewalTicketStatuses = async () => {
      if (!editingRenewalTicketBoardId) {
        setRenewalTicketStatuses([]);
        return;
      }

      try {
        setLoadingRenewalTicketStatuses(true);
        const statuses: IStatus[] = await getTicketStatuses(editingRenewalTicketBoardId);
        if (!active) {
          return;
        }

        setRenewalTicketStatuses(
          statuses.map((status: IStatus) => ({
            value: status.status_id,
            label: status.name,
          }))
        );

        setEditAssignments((current) => {
          if (!editingAssignmentId) {
            return current;
          }

          const currentAssignment = current[editingAssignmentId];
          if (!currentAssignment?.renewal_ticket_status_id) {
            return current;
          }

          const hasSelectedStatus = statuses.some(
            (status: IStatus) => status.status_id === currentAssignment.renewal_ticket_status_id
          );
          if (hasSelectedStatus) {
            return current;
          }

          return {
            ...current,
            [editingAssignmentId]: {
              ...currentAssignment,
              renewal_ticket_status_id: null,
            },
          };
        });

        // Clearing a stale status is a load-time normalisation, not a user edit:
        // apply it to the baseline too so it does not register as unsaved.
        setAssignmentBaselineOverrides((current) => {
          if (!editingAssignmentId) {
            return current;
          }
          const original = assignments.find((a) => a.client_contract_id === editingAssignmentId);
          const baseline = current[editingAssignmentId] ?? (original ? normalizeAssignmentForEdit(original) : null);
          if (
            !baseline?.renewal_ticket_status_id ||
            statuses.some((status: IStatus) => status.status_id === baseline.renewal_ticket_status_id)
          ) {
            return current;
          }
          return {
            ...current,
            [editingAssignmentId]: { ...baseline, renewal_ticket_status_id: null },
          };
        });
      } catch (loadError) {
        if (!active) {
          return;
        }

        console.error('Failed to load renewal ticket statuses:', loadError);
        setRenewalTicketStatuses([]);
      } finally {
        if (active) {
          setLoadingRenewalTicketStatuses(false);
        }
      }
    };

    loadRenewalTicketStatuses();

    return () => {
      active = false;
    };
  }, [editingAssignmentId, editingRenewalTicketBoardId]);

  const handleTabChange = useCallback((value: string) => {
    setActiveTab(value);
    updateContractViewParam(value);
  }, [updateContractViewParam]);

  const contractsListUrl = useMemo(() => (
    contract?.is_template
      ? '/msp/billing?tab=contract-templates'
      : '/msp/billing?tab=client-contracts'
  ), [contract?.is_template]);

  // Track if there are unsaved changes
  const hasUnsavedChanges = useMemo(() => {
    if (!contract || !isFormInitialized) {
      return false;
    }

    if (!formBaseline) {
      return false;
    }

    // Check contract field changes against the normalised baseline
    const contractChanged =
      editContractName !== formBaseline.name ||
      editDescription !== formBaseline.description ||
      (!isLiveClientContract && editStatus !== formBaseline.status) ||
      editBillingFrequency !== formBaseline.billingFrequency;

    // An assignment is dirty only when it differs from its normalised original
    const assignmentsChanged = Object.entries(editAssignments).some(([assignmentId, edited]) => {
      const original = assignments.find((a) => a.client_contract_id === assignmentId);
      if (!original) {
        return true;
      }
      const baseline = assignmentBaselineOverrides[assignmentId] ?? normalizeAssignmentForEdit(original);
      return assignmentsDiffer(normalizeAssignmentForEdit(edited), baseline);
    });

    return contractChanged || assignmentsChanged;
  }, [contract, formBaseline, assignments, assignmentBaselineOverrides, editContractName, editDescription, editStatus, editBillingFrequency, editAssignments, isFormInitialized, isLiveClientContract]);

  useEffect(() => {
    if (contractId || clientContractId) {
      loadContractData();
    }
  }, [contractId, clientContractId]);

  // Warn before leaving this editor with unsaved changes
  const {
    showConfirm: showNavigateAwayConfirm,
    confirmNavigation: handleNavigateAwayConfirm,
    cancelNavigation: handleNavigateAwayDismiss,
  } = useUnsavedNavigationGuard(hasUnsavedChanges);

  // Initialize edit form when contract loads
  useEffect(() => {
    if (contract) {
      // Use a microtask to ensure state updates happen together
      Promise.resolve().then(() => {
        setEditContractName(contract.contract_name);
        setEditDescription(contract.contract_description ?? '');
        setEditStatus(contract.status);
        setEditBillingFrequency(contract.billing_frequency);
        setFormBaseline({
          name: contract.contract_name,
          description: contract.contract_description ?? '',
          status: contract.status,
          billingFrequency: contract.billing_frequency,
        });
        setIsFormInitialized(true);
      });
    }
  }, [contract]);

  const loadContractData = async () => {
    setIsLoading(true);
    setError(null);
    setIsFormInitialized(false);
    setFormBaseline(null);
    setAssignmentBaselineOverrides({});
    setEditAssignments({});
    setEditingAssignmentId(null);
    setPreEditSnapshot(null);
    setPoAmountInputs({});

    try {
      const selectedClientContract = clientContractId
        ? await getClientContractByIdForBilling(clientContractId)
        : null;
      if (isReturnedActionError(selectedClientContract)) {
        setError(getErrorMessage(selectedClientContract));
        setContract(null);
        setSummary(null);
        setAssignments([]);
        setDocuments([]);
        return;
      }
      const detailContractId = selectedClientContract?.contract_id ?? contractId;

      if (!detailContractId) {
        setError(t('contractDetail.notFound', { defaultValue: 'Contract not found' }));
        setContract(null);
        setSummary(null);
        setAssignments([]);
        setDocuments([]);
        return;
      }

      const [contractData, summaryData, assignmentData] = await Promise.all([
        getContractById(detailContractId),
        getContractSummary(detailContractId),
        getContractAssignments(detailContractId),
      ]);
      const expectedLoadError = [contractData, summaryData, assignmentData].find(isReturnedActionError);
      if (expectedLoadError) {
        setError(getErrorMessage(expectedLoadError));
        setContract(null);
        setSummary(null);
        setAssignments([]);
        setDocuments([]);
        return;
      }

      // Load documents separately - permission errors should not prevent contract viewing
      let documentsData: any[] = [];
      try {
        const docsResult = await getDocumentsByContractId(detailContractId);
        if (docsResult && !('permissionError' in docsResult)) {
          documentsData = docsResult;
        }
      } catch {
        // User may lack document:read permission - contract is still viewable without documents
      }

      if (!contractData) {
        setError(t('contractDetail.notFound', { defaultValue: 'Contract not found' }));
        setContract(null);
        setSummary(null);
        setAssignments([]);
        setDocuments([]);
        return;
      }

      setContract(contractData);
      setSummary(summaryData);
      setAssignments(assignmentData);
      setDocuments(documentsData);
    } catch (err) {
      console.error('Error loading contract details:', err);
      setError(t('contractDetail.loadFailed', { defaultValue: 'Failed to load contract' }));
    } finally {
      setIsLoading(false);
    }
  };

  const loadContractInvoices = useCallback(async () => {
    const invoiceScopeClientContractId = clientContractId ?? assignments[0]?.client_contract_id ?? null;
    if (!invoiceScopeClientContractId) {
      setContractInvoices([]);
      setInvoiceTemplates([]);
      setInvoiceError(null);
      return;
    }

    setIsLoadingInvoices(true);
    setInvoiceError(null);

    try {
      const [invoices, templates] = await Promise.all([
        fetchInvoicesByContract(invoiceScopeClientContractId),
        getInvoiceTemplates()
      ]);

      if (isReturnedActionError(invoices)) {
        setInvoiceError(getErrorMessage(invoices));
        setContractInvoices([]);
        return;
      }
      if (isReturnedActionError(templates)) {
        setInvoiceError(getErrorMessage(templates));
        setInvoiceTemplates([]);
        return;
      }

      setContractInvoices(invoices);
      setInvoiceTemplates(templates);
    } catch (err) {
      console.error('Error loading contract invoices:', err);
      setInvoiceError(t('contractDetail.invoicesLoadFailed', { defaultValue: 'Failed to load invoices for this contract assignment.' }));
    } finally {
      setIsLoadingInvoices(false);
    }
  }, [assignments, clientContractId]);

  useEffect(() => {
    if (activeTab === 'invoices') {
      void loadContractInvoices();
    }
  }, [activeTab, loadContractInvoices]);

  const handleDeleteContract = async () => {
    const detailContractId = contract?.contract_id ?? contractId;
    if (!detailContractId) return;
    setIsDeleting(true);
    try {
      const result = await deleteContract(detailContractId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      router.push('/msp/billing?tab=client-contracts');
    } catch (err) {
      console.error('Error deleting contract:', err);
      setError(t('contractDetail.deleteFailed', { defaultValue: 'Failed to delete contract' }));
    } finally {
      setIsDeleting(false);
      setShowDeleteConfirm(false);
    }
  };

  const refreshSummary = async () => {
    const detailContractId = contract?.contract_id ?? contractId;
    if (!detailContractId) {
      return;
    }

    try {
      const [summaryData, assignmentData] = await Promise.all([
        getContractSummary(detailContractId),
        getContractAssignments(detailContractId)
      ]);
      const expectedRefreshError = [summaryData, assignmentData].find(isReturnedActionError);
      if (expectedRefreshError) {
        setError(getErrorMessage(expectedRefreshError));
        return;
      }
      setSummary(summaryData);
      setAssignments(assignmentData);
    } catch (error) {
      console.error('Error refreshing contract summary:', error);
    }
  };

  const handleContractLinesChanged = () => {
    refreshSummary();
  };

  const handleDocumentCreated = useCallback(async () => {
    // Trigger server re-fetch by refreshing the route
    // This causes page.tsx to re-run and fetch fresh documents server-side
    router.refresh();
  }, [router]);

  const handleOpenClientDrawer = async (clientId: string) => {
    openDrawer(
      <div className="p-4 text-sm text-gray-600">{t('contractDetail.clientDrawer.loading', { defaultValue: 'Loading…' })}</div>,
      undefined,
      undefined,
      '900px'
    );
    try {
      const clientData = await getClientByIdForBilling(clientId);
      if (isReturnedActionError(clientData)) {
        replaceDrawer(<div className="p-4 text-sm text-gray-600">{getErrorMessage(clientData)}</div>);
        return;
      }
      if (!clientData) {
        replaceDrawer(<div className="p-4 text-sm text-gray-600">{t('contractDetail.clientDrawer.notFound', { defaultValue: 'Client not found.' })}</div>);
        return;
      }
      replaceDrawer(
        renderClientDetails
          ? renderClientDetails({ id: 'contract-client-details', client: clientData })
          : (
              <div className="p-4 space-y-3">
                <div className="text-lg font-semibold">{clientData.client_name}</div>
                <Button
                  id="contract-open-client"
                  type="button"
                  variant="outline"
                  onClick={() => window.open(`/msp/clients/${clientData.client_id}`, '_blank', 'noopener,noreferrer')}
                >
                  {t('contractDetail.clientDrawer.openClient', { defaultValue: 'Open client' })}
                </Button>
              </div>
            ),
        undefined,
        '900px'
      );
    } catch (error) {
      console.error('Error fetching client details:', error);
      replaceDrawer(<div className="p-4 text-sm text-red-600">{t('contractDetail.clientDrawer.loadFailed', { defaultValue: 'Failed to load client details.' })}</div>);
    }
  };

  const handleCancelClick = () => {
    if (hasUnsavedChanges) {
      setShowCancelConfirm(true);
    } else {
      handleTabChange('edit');
    }
  };

  const handleCancelConfirm = () => {
    // Reset all changes
    if (contract) {
      setEditContractName(contract.contract_name);
      setEditDescription(contract.contract_description ?? '');
      setEditStatus(contract.status);
      setEditBillingFrequency(contract.billing_frequency);
      setFormBaseline({
        name: contract.contract_name,
        description: contract.contract_description ?? '',
        status: contract.status,
        billingFrequency: contract.billing_frequency,
      });
    }
    setAssignmentBaselineOverrides({});
    setEditAssignments({});
    setEditingAssignmentId(null);
    setPreEditSnapshot(null);
    setPoAmountInputs({});
    setValidationErrors([]);
    setHasAttemptedSubmit(false);
    setShowCancelConfirm(false);
    handleTabChange('edit');
  };

  const handleCancelDismiss = () => {
    setShowCancelConfirm(false);
  };

  const clearErrorIfSubmitted = () => {
    if (hasAttemptedSubmit) {
      setValidationErrors([]);
    }
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setHasAttemptedSubmit(true);

    const errors: string[] = [];
    if (!editContractName.trim()) {
      errors.push(
        t('contractDetail.validation.contractName', {
          defaultValue: 'Contract name',
        })
      );
    }
    // Required only while the select is offered: with the lines deciding the
    // frequency there is no field to fill, and a contract stored without one
    // must not be unsavable because of a value this card no longer edits.
    if (headerFrequencyEditable && !editBillingFrequency) {
      errors.push(
        t('contractDetail.validation.billingFrequency', {
          defaultValue: 'Billing frequency',
        })
      );
    }

    if (errors.length > 0) {
      setValidationErrors(errors);
      return;
    }

    setValidationErrors([]);
    setIsSaving(true);

    try {
      if (!contract || !contractId) {
        setIsSaving(false);
        return;
      }
      // Build contract update payload. The header frequency is sent only when
      // the user edited it: with the lines deciding what is billed — the
      // client's schedule, or each line's own frequency — the select is hidden
      // (the card above states what they bill instead), so saving a name or a
      // description must not quietly rewrite a stored frequency nobody touched.
      const contractUpdatePayload: any = {
        contract_name: editContractName,
        contract_description: editDescription || undefined,
        tenant
      };
      if (headerFrequencyEditable && editBillingFrequency !== formBaseline?.billingFrequency) {
        contractUpdatePayload.billing_frequency = editBillingFrequency;
      }

      // Only include status if the contract is not expired
      // Expired contracts cannot have their status changed manually
      if (!isLiveClientContract && contract.status !== 'expired') {
        contractUpdatePayload.status = editStatus;
      }

      // Update contract
      const contractUpdateResult = await updateContract(contractId, contractUpdatePayload);
      if (isReturnedActionError(contractUpdateResult)) {
        setError(getErrorMessage(contractUpdateResult));
        return;
      }

      // Update any edited assignments
      for (const [assignmentId, editedAssignment] of Object.entries(editAssignments)) {
        const rawOriginalAssignment = assignments.find(a => a.client_contract_id === assignmentId);
        if (!rawOriginalAssignment) continue;
        // Compare against the normalised original (same baseline as the dirty check)
        // so a no-op editor session sends nothing.
        const originalAssignment =
          assignmentBaselineOverrides[assignmentId] ?? normalizeAssignmentForEdit(rawOriginalAssignment);

        // Build update payload with only changed fields
        const updatePayload: any = {
          tenant
        };

        // Only include fields that have changed
        if (!datesAreEqual(editedAssignment.start_date, originalAssignment.start_date)) {
          updatePayload.start_date = editedAssignment.start_date
            ? toISODate(toPlainDate(editedAssignment.start_date))
            : undefined;
        }
        if (!datesAreEqual(editedAssignment.end_date, originalAssignment.end_date)) {
          updatePayload.end_date = editedAssignment.end_date
            ? toISODate(toPlainDate(editedAssignment.end_date))
            : null;
        }
        if (editedAssignment.po_required !== originalAssignment.po_required) {
          updatePayload.po_required = editedAssignment.po_required;
        }
        if (editedAssignment.po_number !== originalAssignment.po_number) {
          updatePayload.po_number = editedAssignment.po_number;
        }
        if (editedAssignment.po_amount !== originalAssignment.po_amount) {
          // po_amount is already in cents in the state
          updatePayload.po_amount = editedAssignment.po_amount;
        }
        if (
          editedAssignment.use_tenant_renewal_defaults !== originalAssignment.use_tenant_renewal_defaults
        ) {
          updatePayload.use_tenant_renewal_defaults = editedAssignment.use_tenant_renewal_defaults;
        }
        if (editedAssignment.renewal_mode !== originalAssignment.renewal_mode) {
          updatePayload.renewal_mode = editedAssignment.renewal_mode;
        }
        if (editedAssignment.notice_period_days !== originalAssignment.notice_period_days) {
          updatePayload.notice_period_days = editedAssignment.notice_period_days;
        }
        if (editedAssignment.renewal_term_months !== originalAssignment.renewal_term_months) {
          updatePayload.renewal_term_months = editedAssignment.renewal_term_months;
        }
        if (editedAssignment.renewal_ticket_board_id !== originalAssignment.renewal_ticket_board_id) {
          updatePayload.renewal_ticket_board_id = editedAssignment.renewal_ticket_board_id ?? null;
        }
        if (editedAssignment.renewal_ticket_status_id !== originalAssignment.renewal_ticket_status_id) {
          updatePayload.renewal_ticket_status_id = editedAssignment.renewal_ticket_status_id ?? null;
        }
        if (editedAssignment.credit_drawdown_opt_out !== originalAssignment.credit_drawdown_opt_out) {
          updatePayload.credit_drawdown_opt_out = editedAssignment.credit_drawdown_opt_out ?? false;
        }
        if ((editedAssignment.billing_profile_id ?? null) !== (originalAssignment.billing_profile_id ?? null)) {
          updatePayload.billing_profile_id = editedAssignment.billing_profile_id ?? null;
        }

        // Only update if there are changes
        if (Object.keys(updatePayload).length > 1) { // More than just tenant
          const updateResult = await updateClientContractForBilling(assignmentId, updatePayload);
          if (isReturnedActionError(updateResult)) {
            setError(getErrorMessage(updateResult));
            return;
          }
        }
      }

      await loadContractData();
      setEditingAssignmentId(null);
      setEditAssignments({});
      setIsFormInitialized(true);
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 3000);
    } catch (error) {
      console.error('Error updating contract:', error);
      const errorMessage = error instanceof Error
        ? error.message
        : t('contractDetail.validation.failedToUpdate', {
          defaultValue: 'Failed to update contract',
        });
      setValidationErrors([errorMessage]);
    } finally {
      setIsSaving(false);
    }
  };

  const handleStartEditAssignment = (assignment: IContractAssignmentSummary) => {
    setEditingAssignmentId(assignment.client_contract_id);

    // Use edited data if it exists, otherwise use original assignment data
    const dataToEdit = editAssignments[assignment.client_contract_id] || assignment;
    const normalizedData = normalizeAssignmentForEdit(dataToEdit);

    // Save a snapshot of the data at the start of this edit session
    setPreEditSnapshot({ ...normalizedData });

    setEditAssignments(prev => ({
      ...prev,
      [assignment.client_contract_id]: { ...normalizedData }
    }));

    // Initialize PO amount input with formatted value (convert from minor units to major units)
    if (normalizedData.po_amount != null) {
      setPoAmountInputs(prev => ({
        ...prev,
        [assignment.client_contract_id]: (Number(normalizedData.po_amount) / currencyMeta.minorUnitFactor).toFixed(
          currencyMeta.fractionDigits
        ),
      }));
    }
  };

  const handleConfirmEditAssignment = () => {
    // Just close the editor - changes are kept in editAssignments state
    setEditingAssignmentId(null);
    setPreEditSnapshot(null);
  };

  const handleCancelEditAssignment = (assignmentId: string) => {
    // Revert to the snapshot from when editing started
    if (preEditSnapshot) {
      setEditAssignments(prev => ({
        ...prev,
        [assignmentId]: { ...preEditSnapshot }
      }));

      // Update PO amount input to match the snapshot
      if (preEditSnapshot.po_amount != null) {
        setPoAmountInputs(prev => ({
          ...prev,
          [assignmentId]: (Number(preEditSnapshot.po_amount) / currencyMeta.minorUnitFactor).toFixed(
            currencyMeta.fractionDigits
          ),
        }));
      } else {
        setPoAmountInputs(prev => {
          const newState = { ...prev };
          delete newState[assignmentId];
          return newState;
        });
      }
    }

    setEditingAssignmentId(null);
    setPreEditSnapshot(null);
  };

  const handleAssignmentFieldChange = (
    assignmentId: string,
    field: keyof IContractAssignmentSummary,
    value: any
  ) => {
    setEditAssignments(prev => {
      const nextAssignment = {
        ...prev[assignmentId],
        [field]: value
      } as IContractAssignmentSummary;

      if (field === 'renewal_ticket_board_id') {
        nextAssignment.renewal_ticket_status_id = null;
      }

      return {
        ...prev,
        [assignmentId]: nextAssignment
      };
    });
  };

  const convertToDatePickerValue = (value: string | null | undefined): Date | undefined => {
    if (!value) {
      return undefined;
    }

    try {
      const plainDate = toPlainDate(value);
      return new Date(Date.UTC(plainDate.year, plainDate.month - 1, plainDate.day, 12));
    } catch (error) {
      console.error('Error converting stored date for picker:', error);
      return undefined;
    }
  };

  const handleAssignmentDateChange = (
    assignmentId: string,
    field: 'start_date' | 'end_date',
    date: Date | undefined
  ) => {
    if (!date) {
      if (field === 'end_date') {
        // Clearing the end date keeps the assignment open-ended
        handleAssignmentFieldChange(assignmentId, field, null);
      }
      return;
    }

    try {
      const isoDate = toISODate(toPlainDate(date));
      handleAssignmentFieldChange(assignmentId, field, isoDate);
    } catch (error) {
      console.error('Error handling assignment date change:', error);
    }
  };

  const datesAreEqual = (
    first: string | null | undefined,
    second: string | null | undefined
  ): boolean => {
    if (!first && !second) {
      return true;
    }
    if (!first || !second) {
      return false;
    }

    try {
      const firstPlain = toPlainDate(first);
      const secondPlain = toPlainDate(second);
      return Temporal.PlainDate.compare(firstPlain, secondPlain) === 0;
    } catch (error) {
      console.error('Error comparing dates:', error);
      return first === second;
    }
  };

  const formatInvoiceStatus = useCallback((status: BillingInvoiceViewModel['status']) => {
    return status.replace(/_/g, ' ').replace(/^./, (letter) => letter.toUpperCase());
  }, []);

  const renderInvoiceStatusBadge = useCallback((status: BillingInvoiceViewModel['status']) => {
    const variant =
      status === 'paid'
        ? 'success'
        : status === 'draft'
          ? 'warning'
          : status === 'overdue' || status === 'cancelled'
            ? 'error'
            : 'default-muted';

    return (
      <Badge variant={variant}>
        {formatInvoiceStatus(status)}
      </Badge>
    );
  }, [formatInvoiceStatus]);

  const handleOpenInvoicePreview = useCallback((invoice: BillingInvoiceViewModel) => {
    const defaultTemplateId =
      invoiceTemplates.find((template) => template.isStandard)?.template_id ??
      invoiceTemplates[0]?.template_id;

    if (!defaultTemplateId) {
      openDrawer(
        <div className="p-4 text-sm text-red-600">
          {t('contractDetail.invoices.noTemplatesAvailable', {
            defaultValue: 'No invoice templates are available for preview.',
          })}
        </div>,
        undefined,
        undefined,
        '1100px'
      );
      return;
    }

    openDrawer(
      <ContractInvoicePreviewDrawerContent
        invoiceId={invoice.invoice_id}
        templates={invoiceTemplates}
        initialTemplateId={defaultTemplateId}
        isFinalized={invoice.status !== 'draft'}
      />,
      undefined,
      undefined,
      '1100px'
    );
  }, [invoiceTemplates, openDrawer, t]);

  const invoiceColumns = useMemo<ColumnDefinition<BillingInvoiceViewModel>[]>(() => [
    {
      title: t('contractDetail.invoices.columns.invoiceNumber', { defaultValue: 'Invoice #' }),
      dataIndex: 'invoice_number',
      render: (value) => value || t('common.empty.notAvailable', { defaultValue: 'N/A' }),
    },
    {
      title: t('contractDetail.invoices.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'status',
      keep: 2,
      render: (value) => renderInvoiceStatusBadge(value),
    },
    {
      title: t('contractDetail.invoices.columns.invoiceDate', { defaultValue: 'Invoice date' }),
      dataIndex: 'invoice_date',
      keep: 4,
      render: (value) => formatDate(value),
    },
    {
      title: t('contractDetail.invoices.columns.dueDate', { defaultValue: 'Due date' }),
      dataIndex: 'due_date',
      keep: 3,
      render: (value) => formatDate(value),
    },
    {
      title: t('contractDetail.invoices.columns.amount', { defaultValue: 'Amount' }),
      dataIndex: 'total_amount',
      keep: 1,
      render: (value, record) => formatMinorCurrency(
        Number(value),
        record.currencyCode || 'USD'
      ),
    },
    {
      title: t('contractDetail.invoices.columns.preview', { defaultValue: 'Preview' }),
      dataIndex: 'invoice_id',
      keep: 'always',
      kind: 'actions',
      render: (_, record) => (
        <Button
          id={`contract-invoice-preview-${record.invoice_id}`}
          variant="outline"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            handleOpenInvoicePreview(record);
          }}
        >
          <Eye className="h-4 w-4 mr-1" />
          {t('contractDetail.invoices.preview', { defaultValue: 'Preview' })}
        </Button>
      ),
    },
  ], [formatMinorCurrency, handleOpenInvoicePreview, renderInvoiceStatusBadge, t]);

  if (isLoading) {
    return (
      <div className="space-y-6 p-4 animate-pulse">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <Skeleton className="h-9 w-36 md:w-32" />
          <div className="space-y-2 md:w-1/2 lg:w-1/3">
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-4 w-32" />
          </div>
        </div>

        <Card>
          <CardHeader>
            <Skeleton className="h-7 w-56" />
            <div className="grid gap-2 pt-4 sm:grid-cols-2 lg:grid-cols-4">
              {Array.from({ length: 4 }).map((_, index) => (
                <div key={`metric-${index}`} className="space-y-2">
                  <Skeleton className="h-4 w-20" />
                  <Skeleton className="h-6 w-28" />
                </div>
              ))}
            </div>
          </CardHeader>
          <CardContent>
            <div className="grid gap-4 md:grid-cols-2">
              {Array.from({ length: 4 }).map((_, index) => (
                <div key={`form-field-${index}`} className="space-y-2">
                  <Skeleton className="h-4 w-32" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          <Card>
            <CardHeader>
              <Skeleton className="h-6 w-40" />
            </CardHeader>
            <CardContent className="space-y-3">
              {Array.from({ length: 5 }).map((_, index) => (
                <div key={`client-row-${index}`} className="flex items-center justify-between">
                  <Skeleton className="h-4 w-28" />
                  <Skeleton className="h-4 w-24" />
                </div>
              ))}
            </CardContent>
          </Card>

          <Card className="xl:col-span-2">
            <CardHeader>
              <Skeleton className="h-6 w-48" />
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-6 gap-3">
                {Array.from({ length: 6 }).map((_, index) => (
                  <Skeleton key={`header-${index}`} className="h-4" />
                ))}
              </div>
              <div className="space-y-3">
                {Array.from({ length: 3 }).map((_, rowIndex) => (
                  <div key={`assignment-row-${rowIndex}`} className="grid grid-cols-6 gap-3">
                    {Array.from({ length: 6 }).map((_, cellIndex) => (
                      <Skeleton
                        key={`assignment-cell-${rowIndex}-${cellIndex}`}
                        className={cn(
                          'h-9',
                          cellIndex === 5 ? 'rounded-full w-10 justify-self-center' : 'w-full'
                        )}
                      />
                    ))}
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  if (error || !contract) {
    return (
      <div className="flex items-start gap-3 p-4">
        <BackNav id="back-to-contracts-error" href={contractsListUrl} backTo="contracts" />
        <Alert variant="destructive" className="min-w-0 flex-1">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>
            {error || t('contractDetail.notFound', { defaultValue: 'Contract not found' })}
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4">
        <ContractHeader
          back={
            <BackNav
              id="back-to-contracts"
              href={contractsListUrl}
              backTo={contract.is_template ? 'contractTemplates' : 'contracts'}
            />
          }
          contract={contract}
          summary={summary}
          liveStatus={primaryAssignmentStatus}
          billedClientBillingCycle={
            headerBilledCadence.status === 'single' && headerBilledCadence.fromClientCycle
              ? headerBilledCadence.cadence
              // No lines yet: whatever is added follows the client's schedule by
              // default, so the stat keeps naming that cycle.
              : headerBilledCadence.status === 'unknown' && headerFrequencyFollowsClient
                ? contractClientBillingCycle
                : null
          }
          billedLineFrequency={
            headerBilledCadence.status === 'single' && !headerBilledCadence.fromClientCycle
              ? headerBilledCadence.cadence
              : null
          }
          billedCadenceMixed={headerBilledCadence.status === 'mixed'}
        />
        {sourceQuote ? (
          <div>
            <Button
              id="contract-detail-open-source-quote"
              variant="outline"
              size="sm"
              onClick={() => router.push(`/msp/billing?tab=quotes&quoteId=${sourceQuote.quote_id}`)}
            >
              {t('contractDetail.viewSourceQuote', { defaultValue: 'View source quote' })} {sourceQuote.quote_number ? `(${sourceQuote.quote_number})` : ''}
            </Button>
          </div>
        ) : null}
      </div>

      <Tabs value={activeTab} onValueChange={handleTabChange} className="w-full">
        <TabsList className="mb-4 flex flex-wrap gap-2">
          <TabsTrigger value="edit">
            {t('contractDetail.tabs.overview', { defaultValue: 'Overview' })}
          </TabsTrigger>
          <TabsTrigger value="lines" disabled={isSystemManagedDefault}>
            {t('contractDetail.tabs.lines', { defaultValue: 'Contract lines' })}
          </TabsTrigger>
          <TabsTrigger value="pricing" disabled={isSystemManagedDefault}>
            {t('contractDetail.tabs.pricing', { defaultValue: 'Pricing schedules' })}
          </TabsTrigger>
          <TabsTrigger value="discounts" disabled={isSystemManagedDefault}>
            {t('contractDetail.tabs.discounts', { defaultValue: 'Discounts' })}
          </TabsTrigger>
          <TabsTrigger value="documents">
            {t('contractDetail.tabs.documents', { defaultValue: 'Documents' })}
          </TabsTrigger>
          <TabsTrigger value="invoices">
            {t('contractDetail.tabs.invoices', { defaultValue: 'Invoices' })}
          </TabsTrigger>
          {contractSimulatorEnabled && (
            <TabsTrigger value="simulator">
              {t('contractDetail.tabs.simulator', { defaultValue: 'Simulate' })}
            </TabsTrigger>
          )}
        </TabsList>

        <TabsContent value="edit">
          <div className="space-y-6">
            {hasUnsavedChanges && (
              <Alert variant="warning">
                <AlertDescription>
                  {t('contractDetail.alerts.unsavedChanges', {
                    defaultValue: 'You have unsaved changes. Click "Save changes" to apply them.',
                  })}
                </AlertDescription>
              </Alert>
            )}

            {saveSuccess && (
              <Alert variant="success">
                <AlertDescription>
                  {t('contractDetail.alerts.saveSuccess', {
                    defaultValue: 'Contract saved successfully!',
                  })}
                </AlertDescription>
              </Alert>
            )}

            {isSystemManagedDefault ? (
              <Alert variant="info" data-testid="system-managed-default-contract-alert">
                <AlertDescription>
                  <div className="space-y-1">
                    <div className="font-medium">
                      {t('contractDetail.systemManaged.title', {
                        defaultValue: 'System-managed default contract',
                      })}
                    </div>
                    <div>
                      {t('contractDetail.systemManaged.createdAutomatically', {
                        defaultValue: 'Created automatically for uncontracted work.',
                      })}
                    </div>
                    <div>
                      {t('contractDetail.systemManaged.attributionOnly', {
                        defaultValue: 'This contract is attribution-only and does not control recurring billing behavior.',
                      })}
                    </div>
                    <div>
                      {t('contractDetail.systemManaged.configureCustom', {
                        defaultValue: 'To configure custom billing behavior, create or edit a normal user-authored contract.',
                      })}
                    </div>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}

            <form onSubmit={handleEditSubmit} className="space-y-6" noValidate>
              {hasAttemptedSubmit && validationErrors.length > 0 && (
                <Alert variant="destructive">
                  <AlertCircle className="h-4 w-4" />
                  <AlertDescription>
                    {validationErrors.length === 1 && validationErrors[0].includes('Cannot set contract to draft') ? (
                      <p>{validationErrors[0]}</p>
                    ) : (
                      <>
                        <p className="font-medium mb-2">
                          {t('contractDetail.validation.fixErrors', {
                            defaultValue: 'Please fix the following errors:',
                          })}
                        </p>
                        <ul className="list-disc list-inside space-y-1">
                          {validationErrors.map((err, index) => (
                            <li key={index}>{err}</li>
                          ))}
                        </ul>
                      </>
                    )}
                  </AlertDescription>
                </Alert>
              )}

              {/* Contract identity - Details, Snapshot, Client */}
              <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-base font-semibold flex items-center gap-2">
                      <Pencil className="h-4 w-4 text-blue-600" />
                      {t('contractDetail.detailsCard.title', { defaultValue: 'Contract details' })}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <Label htmlFor="edit-contract-name">
                          {t('contractDetail.detailsCard.contractNameLabel', {
                            defaultValue: 'Contract name *',
                          })}
                        </Label>
                        {isSystemManagedDefault ? (
                          <Badge variant="info">
                            {t('contractDetail.labels.systemManagedDefault', {
                              defaultValue: 'System-managed default',
                            })}
                          </Badge>
                        ) : null}
                        {!isEditingName && (
                          <Button
                            id="edit-contract-name-btn"
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => setIsEditingName(true)}
                            className="h-5 w-5 p-0"
                            disabled={isSystemManagedDefault}
                            aria-label={t('contractDetail.detailsCard.actions.editName', {
                              defaultValue: 'Edit contract name',
                            })}
                            title={t('contractDetail.detailsCard.actions.editName', {
                              defaultValue: 'Edit contract name',
                            })}
                          >
                            <Pencil className="h-3 w-3" />
                          </Button>
                        )}
                      </div>
                      {isSystemManagedDefault ? (
                        <p className="text-xs text-muted-foreground">
                          {t('contractDetail.systemManaged.createdAutomatically', {
                            defaultValue: 'Created automatically for uncontracted work.',
                          })}
                        </p>
                      ) : null}
                      {isEditingName ? (
                        <div className="flex items-center gap-2">
                          <Input
                            id="edit-contract-name"
                            value={editContractName}
                            onChange={(e) => {
                              setEditContractName(e.target.value);
                              clearErrorIfSubmitted();
                            }}
                            placeholder={t('contractDetail.detailsCard.contractNamePlaceholder', {
                              defaultValue: 'Enter contract name',
                            })}
                            required
                            className={hasAttemptedSubmit && !editContractName.trim() ? 'border-red-500' : ''}
                          />
                          <Button
                            id="save-contract-name"
                            type="button"
                            size="sm"
                            onClick={() => setIsEditingName(false)}
                            aria-label={t('contractDetail.detailsCard.actions.saveName', {
                              defaultValue: 'Save contract name',
                            })}
                            title={t('contractDetail.detailsCard.actions.saveName', {
                              defaultValue: 'Save contract name',
                            })}
                          >
                            <Check className="h-4 w-4" />
                          </Button>
                          <Button
                            id="cancel-contract-name"
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setEditContractName(contract.contract_name);
                              setIsEditingName(false);
                            }}
                            aria-label={t('contractDetail.detailsCard.actions.cancelName', {
                              defaultValue: 'Cancel contract name',
                            })}
                            title={t('contractDetail.detailsCard.actions.cancelName', {
                              defaultValue: 'Cancel contract name',
                            })}
                          >
                            <X className="h-4 w-4" />
                          </Button>
                        </div>
                      ) : (
                        <span className="text-base font-medium text-foreground">{editContractName}</span>
                      )}
                    </div>
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <Label htmlFor="edit-description">
                          {t('contractDetail.detailsCard.descriptionLabel', {
                            defaultValue: 'Description',
                          })}
                        </Label>
                        {!isEditingDescription && (
                          <Button
                            id="edit-description-btn"
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => setIsEditingDescription(true)}
                            className="h-5 w-5 p-0"
                            disabled={isSystemManagedDefault}
                            aria-label={t('contractDetail.detailsCard.actions.editDescription', {
                              defaultValue: 'Edit contract description',
                            })}
                            title={t('contractDetail.detailsCard.actions.editDescription', {
                              defaultValue: 'Edit contract description',
                            })}
                          >
                            <Pencil className="h-3 w-3" />
                          </Button>
                        )}
                      </div>
                      {isEditingDescription ? (
                        <div className="space-y-2">
                          <TextArea
                            id="edit-description"
                            value={editDescription}
                            onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setEditDescription(e.target.value)}
                            placeholder={t('contractDetail.detailsCard.descriptionPlaceholder', {
                              defaultValue: 'Enter contract description',
                            })}
                            className="min-h-[100px]"
                          />
                          <div className="flex gap-2">
                            <Button
                              id="save-description"
                              type="button"
                              size="sm"
                              onClick={() => setIsEditingDescription(false)}
                              aria-label={t('contractDetail.detailsCard.actions.saveDescription', {
                                defaultValue: 'Save description',
                              })}
                              title={t('contractDetail.detailsCard.actions.saveDescription', {
                                defaultValue: 'Save description',
                              })}
                            >
                              <Check className="h-4 w-4" />
                            </Button>
                            <Button
                              id="cancel-description"
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                setEditDescription(contract.contract_description ?? '');
                                setIsEditingDescription(false);
                              }}
                              aria-label={t('contractDetail.detailsCard.actions.cancelDescription', {
                                defaultValue: 'Cancel description edits',
                              })}
                              title={t('contractDetail.detailsCard.actions.cancelDescription', {
                                defaultValue: 'Cancel description edits',
                              })}
                            >
                              <X className="h-4 w-4" />
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <p className="text-base text-[rgb(var(--color-text-700))]">
                          {editDescription || t('contractDetail.labels.noDescription', { defaultValue: 'No description' })}
                        </p>
                      )}
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-base font-semibold flex items-center gap-2">
                      <FileText className="h-4 w-4 text-purple-600" />
                      {t('contractDetail.headerCard.title', { defaultValue: 'Contract header' })}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm text-[rgb(var(--color-text-700))]">
                    <div className="space-y-2">
                      <div className="space-y-1">
                        <span className="text-xs text-muted-foreground">
                          {isLiveClientContract
                            ? t('contractDetail.headerCard.assignmentStatus', { defaultValue: 'Assignment status' })
                            : t('common.labels.status', { defaultValue: 'Status' })}
                        </span>
                        {isLiveClientContract ? (
                          <>
                            <Badge
                              variant={
                                primaryAssignmentStatus === 'active'
                                  ? 'success'
                                  : primaryAssignmentStatus === 'scheduled'
                                    ? 'info'
                                  : primaryAssignmentStatus === 'terminated'
                                    ? 'warning'
                                    : primaryAssignmentStatus === 'expired'
                                      ? 'error'
                                      : 'default-muted'
                              }
                            >
                              {formatStatusLabel(primaryAssignmentStatus)}
                            </Badge>
                            <p className="text-xs text-muted-foreground">
                              {t('contractDetail.headerCard.assignmentLifecycleHint', {
                                defaultValue: 'Live client status is controlled by the assignment lifecycle below.',
                              })}
                            </p>
                            {primaryAssignmentStatus === 'scheduled' && (
                              // Already active, so there is no "Set to Active" here; explain the start date.
                              <p id="contract-scheduled-start-note" className="text-xs text-muted-foreground">
                                {t('contractDetail.headerCard.scheduledExplanation', {
                                  defaultValue: 'This contract is active and begins billing on {{date}}.',
                                  date: formatDate(primaryAssignment?.start_date),
                                })}
                              </p>
                            )}
                          </>
                        ) : (
                          <>
                            <CustomSelect
                              id="edit-status"
                              value={editStatus}
                              onValueChange={(value) => setEditStatus(value)}
                              options={[
                                { value: 'active', label: t('status.active', { defaultValue: 'Active' }) },
                                { value: 'draft', label: t('status.draft', { defaultValue: 'Draft' }) },
                                { value: 'terminated', label: t('status.terminated', { defaultValue: 'Terminated' }) },
                                ...(contract.status === 'expired'
                                  ? [{ value: 'expired', label: t('status.expired', { defaultValue: 'Expired' }) }]
                                  : [])
                              ]}
                              disabled={contract.status === 'expired' || isSystemManagedDefault}
                            />
                            {contract.status === 'expired' && (
                              <p className="text-xs text-muted-foreground">
                                {t('contractDetail.headerCard.expiredStatusNote', {
                                  defaultValue: 'Expired contracts cannot be changed to another status',
                                })}
                              </p>
                            )}
                          </>
                        )}
                      </div>
                      <div className="space-y-1">
                        {headerFrequencyFollowsClient ? (
                          <>
                          {/* A contract with no client assigned has no schedule
                              to read, so the read-access sentence would name a
                              fix no administrator can perform. The notice below
                              still says what the lines follow and where their
                              frequency is set. */}
                          {contractClientId && !contractClientBillingCycle && <ClientCadenceCycleUnavailableNotice />}
                          <ClientCadenceFrequencyNotice
                            clientBillingCycle={profileCycleLineCount > 0
                              ? headerBilledCadence.status === 'single' ? headerBilledCadence.cadence : null
                              : contractClientBillingCycle}
                            fromBillingProfile={profileCycleLineCount > 0}
                            pointerTarget="contract-lines-tab"
                            automationId="contract-detail-client-cadence-frequency"
                          />
                          </>
                        ) : headerFrequencyFollowsLines ? (
                          <ContractCadenceFrequencyNotice
                            billedFrequency={
                              headerBilledCadence.status === 'single' ? headerBilledCadence.cadence : null
                            }
                            mixed={headerBilledCadence.status === 'mixed'}
                            automationId="contract-detail-contract-cadence-frequency"
                          />
                        ) : (
                          <>
                            <span className="text-xs text-muted-foreground">
                              {t('contractDetail.headerCard.billingFrequencyLabel', {
                                defaultValue: 'Billing frequency *',
                              })}
                            </span>
                            <CustomSelect
                              id="edit-billing-frequency"
                              value={editBillingFrequency}
                              onValueChange={(value) => {
                                setEditBillingFrequency(value);
                                clearErrorIfSubmitted();
                              }}
                              options={billingFrequencyOptions}
                              placeholder={t('contractDetail.headerCard.billingFrequencyPlaceholder', {
                                defaultValue: 'Select billing frequency',
                              })}
                              className={hasAttemptedSubmit && !editBillingFrequency ? 'ring-1 ring-red-500' : ''}
                              disabled={isSystemManagedDefault}
                            />
                          </>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>{t('common.labels.currency', { defaultValue: 'Currency' })}</span>
                      <span className="font-medium">{contract.currency_code || 'USD'}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>{t('common.labels.created', { defaultValue: 'Created' })}</span>
                      <span className="font-medium">{formatTimestamp(contract.created_at)}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>{t('common.labels.lastUpdated', { defaultValue: 'Last updated' })}</span>
                      <span className="font-medium">{formatTimestamp(contract.updated_at)}</span>
                    </div>
                    {primaryAssignment && (
                      <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-3 space-y-1.5">
                        <p className="text-xs uppercase tracking-wide text-muted-foreground">
                          {t('contractDetail.headerCard.renewalHeading', { defaultValue: 'Renewal' })}
                        </p>
                        <div className="flex items-center justify-between">
                          <span>{t('renewal.labels.mode', { defaultValue: 'Renewal mode' })}</span>
                          <span className="font-medium">
                            {primaryAssignment.end_date
                              ? formatRenewalModeLabelInHeader(primaryAssignmentRenewalMode)
                              : t('contractDetail.headerCard.ongoingNoEndDate', {
                                defaultValue: 'Ongoing (no end date)',
                              })}
                          </span>
                        </div>
                        {primaryAssignment.end_date && (
                          <div className="flex items-center justify-between">
                            <span>{t('renewal.labels.source', { defaultValue: 'Renewal source' })}</span>
                            <span className="font-medium">
                              {primaryAssignmentUsesTenantRenewalDefaults
                                ? t('contractDetail.headerCard.tenantDefaults', { defaultValue: 'Tenant defaults' })
                                : t('contractDetail.headerCard.customSettings', { defaultValue: 'Custom settings' })}
                            </span>
                          </div>
                        )}
                        {primaryAssignment.end_date &&
                          primaryAssignmentRenewalMode !== 'none' &&
                          primaryAssignmentNoticePeriod !== undefined && (
                            <div className="flex items-center justify-between">
                              <span>{t('contractDetail.headerCard.notice', { defaultValue: 'Notice' })}</span>
                              <span className="font-medium">
                                {primaryAssignmentNoticePeriod === 1
                                  ? t('contractDetail.headerCard.noticeDay', {
                                    count: primaryAssignmentNoticePeriod,
                                    defaultValue: '{{count}} day',
                                  })
                                  : t('contractDetail.headerCard.noticeDays', {
                                    count: primaryAssignmentNoticePeriod,
                                    defaultValue: '{{count}} days',
                                  })}
                              </span>
                            </div>
                          )}
                        {primaryAssignment.end_date && primaryAssignment.decision_due_date && (
                          <div className="flex items-center justify-between">
                            <span>{t('renewal.labels.decisionDue', { defaultValue: 'Decision due' })}</span>
                            <span className="font-medium">{formatDate(primaryAssignment.decision_due_date)}</span>
                          </div>
                        )}
                      </div>
                    )}
                    {editDescription && (
                      <div>
                        <p className="text-xs uppercase tracking-wide text-muted-foreground mb-1">
                          {t('common.labels.description', { defaultValue: 'Description' })}
                        </p>
                        <p className="text-sm text-[rgb(var(--color-text-800))]">{editDescription}</p>
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-base font-semibold flex items-center gap-2">
                      <Users className="h-4 w-4 text-emerald-600" />
                      {t('contractDetail.clientOwnership.title', {
                        defaultValue: 'Client ownership',
                      })}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm text-[rgb(var(--color-text-700))]">
                    {isSystemManagedDefault ? (
                      <p className="text-xs text-muted-foreground">
                        {t('contractDetail.clientOwnership.systemManaged', {
                          defaultValue: 'Ownership is system-managed for this default contract.',
                        })}
                      </p>
                    ) : null}
                    {assignments.length === 0 ? (
                      <p className="text-muted-foreground">
                        {t('contractDetail.labels.noClientAssigned', {
                          defaultValue: 'No client assigned',
                        })}
                      </p>
                    ) : (
                      <>
                        <div className="flex items-center justify-between">
                          <span>
                            {t('contractDetail.clientOwnership.ownerClient', {
                              defaultValue: 'Owner client',
                            })}
                          </span>
                          <span className="font-medium">
                            {primaryAssignment?.client_name || primaryAssignment?.client_id || contract.owner_client_id || '—'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span>
                            {t('contractDetail.clientOwnership.clientName', {
                              defaultValue: 'Client name',
                            })}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleOpenClientDrawer(assignments[0].client_id)}
                            className="font-semibold text-blue-600 hover:text-blue-800 hover:underline"
                          >
                            {assignments[0].client_name || assignments[0].client_id}
                          </button>
                        </div>
                        <div className="flex items-center justify-between">
                          <span>
                            {t('contractDetail.clientOwnership.assignmentStatus', {
                              defaultValue: 'Assignment status',
                            })}
                          </span>
                          <Badge variant={
                            primaryAssignmentStatus === 'active' ? 'success' :
                            primaryAssignmentStatus === 'scheduled' ? 'info' :
                            primaryAssignmentStatus === 'terminated' ? 'warning' :
                            primaryAssignmentStatus === 'expired' ? 'error' :
                            'default-muted'
                          }>
                            {formatStatusLabel(primaryAssignmentStatus)}
                          </Badge>
                        </div>
                        <div className="flex items-center justify-between">
                          <span>
                            {t('contractDetail.clientOwnership.startDate', {
                              defaultValue: 'Start date',
                            })}
                          </span>
                          <span className="font-medium">{formatDate(assignments[0].start_date)}</span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span>
                            {t('contractDetail.clientOwnership.endDate', {
                              defaultValue: 'End date',
                            })}
                          </span>
                          <span className="font-medium">
                            {assignments[0].end_date
                              ? formatDate(assignments[0].end_date)
                              : t('common.empty.ongoing', { defaultValue: 'Ongoing' })}
                          </span>
                        </div>
                    {assignments[0].po_required && (
                      <>
                            <div className="flex items-center justify-between">
                              <span>{t('po.labels.number', { defaultValue: 'PO number' })}</span>
                              <span className="font-medium">
                                {assignments[0].po_number || (
                                  <span className="text-orange-600">
                                    {t('contractDetail.clientOwnership.required', { defaultValue: 'Required' })}
                                  </span>
                                )}
                              </span>
                            </div>
                            {assignments[0].po_amount != null && (
                              <div className="flex items-center justify-between">
                                <span>{t('po.labels.amount', { defaultValue: 'PO amount' })}</span>
                                <span className="font-medium">
                                  {formatMinorCurrency(Number(assignments[0].po_amount), currencyMeta.currencyCode)}
                                </span>
                              </div>
                            )}
                          </>
                        )}
                      </>
                    )}
                  </CardContent>
                </Card>
              </div>

              {/* Contract Overview - What's included at a glance */}
              {contractId ? (
                <ContractOverview
                  contractId={contractId}
                  onNavigateToLines={() => handleTabChange('lines')}
                  onEditLine={(lineId) => {
                    setLineFocusRequest((prev) => ({ lineId, edit: !isSystemManagedDefault, seq: (prev?.seq ?? 0) + 1 }));
                    handleTabChange('lines');
                  }}
                  isReadOnly={isSystemManagedDefault}
                />
              ) : null}

              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base font-semibold flex items-center gap-2">
                    <Users className="h-4 w-4 text-sky-600" />
                    {t('contractDetail.clientAssignment.title', {
                      defaultValue: 'Client assignment',
                    })}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {assignments.length === 0 ? (
                    <div className="py-6 text-sm text-muted-foreground">
                      {t('contractDetail.clientAssignment.empty', {
                        defaultValue: 'This contract is not assigned to a client yet.',
                      })}
                    </div>
                  ) : (
                    assignments.map((assignment) => {
                      const isEditing = editingAssignmentId === assignment.client_contract_id;
                      const editData = editAssignments[assignment.client_contract_id] || assignment;
                      const supportsPo = typeof editData.po_required !== 'undefined';

                      return (
                        <div
                          key={assignment.client_contract_id}
                          className="rounded-lg border border-[rgb(var(--color-border-200))] bg-muted p-4 space-y-4"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div>
                              <p className="font-semibold text-[rgb(var(--color-text-900))]">
                                {assignment.client_name || assignment.client_id}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                {t('contractDetail.clientAssignment.clientContractId', {
                                  defaultValue: 'Client contract ID: {{id}}',
                                  id: assignment.client_contract_id,
                                })}
                              </p>
                            </div>
                            {isEditing ? (
                              <div className="flex gap-2">
                                <Button
                                  id={`cancel-assignment-${assignment.client_contract_id}`}
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleCancelEditAssignment(assignment.client_contract_id)}
                                  className="gap-2"
                                >
                                  <X className="h-4 w-4" />
                                  {t('common.actions.cancel', { defaultValue: 'Cancel' })}
                                </Button>
                                <Button
                                  id={`confirm-assignment-${assignment.client_contract_id}`}
                                  type="button"
                                  size="sm"
                                  onClick={handleConfirmEditAssignment}
                                  className="gap-2"
                                >
                                  <Check className="h-4 w-4" />
                                  {t('common:actions.save')}
                                </Button>
                              </div>
                            ) : (
                              <Button
                                id={`edit-assignment-${assignment.client_contract_id}`}
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => handleStartEditAssignment(assignment)}
                                className="gap-2"
                                disabled={isSystemManagedDefault}
                              >
                                <Pencil className="h-4 w-4" />
                                {t('common.actions.edit', { defaultValue: 'Edit' })}
                              </Button>
                            )}
                          </div>

                          <div className="grid gap-4 md:grid-cols-2">
                            <div>
                              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                                {t('contractDetail.clientAssignment.startDate', {
                                  defaultValue: 'Start date',
                                })}
                              </Label>
                              {isEditing ? (
                                <div
                                  className="mt-1 w-full md:w-56"
                                  title={
                                    contract.status === 'active'
                                      ? t('contractDetail.clientAssignment.startDateLocked', {
                                        defaultValue: 'Start date cannot be changed for active contracts',
                                      })
                                      : undefined
                                  }
                                >
                                  <DatePicker
                                    id={`assignment-start-date-${assignment.client_contract_id}`}
                                    value={convertToDatePickerValue(editData.start_date)}
                                    onChange={(date) =>
                                      handleAssignmentDateChange(
                                        assignment.client_contract_id,
                                        'start_date',
                                        date
                                      )
                                    }
                                    className="w-full"
                                    placeholder={t('contractDetail.clientAssignment.selectStartDate', {
                                      defaultValue: 'Select start date',
                                    })}
                                    label={t('contractDetail.clientAssignment.startDateLabel', {
                                      defaultValue: 'Assignment start date',
                                    })}
                                    disabled={contract.status === 'active'}
                                  />
                                </div>
                              ) : (
                                <p className="mt-1 text-sm text-[rgb(var(--color-text-800))]">
                                  {formatDate(editData.start_date)}
                                </p>
                              )}
                            </div>
                            <div>
                              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                                {t('contractDetail.clientAssignment.endDate', {
                                  defaultValue: 'End date',
                                })}
                              </Label>
                              {isEditing ? (
                                <div className="mt-1 w-full md:w-56">
                                  <DatePicker
                                    id={`assignment-end-date-${assignment.client_contract_id}`}
                                    value={convertToDatePickerValue(editData.end_date)}
                                    onChange={(date) =>
                                      handleAssignmentDateChange(
                                        assignment.client_contract_id,
                                        'end_date',
                                        date
                                      )
                                    }
                                    className="w-full"
                                    placeholder={t('common.empty.ongoing', {
                                      defaultValue: 'Ongoing',
                                    })}
                                    label={t('contractDetail.clientAssignment.endDateLabel', {
                                      defaultValue: 'Assignment end date',
                                    })}
                                    clearable
                                  />
                                </div>
                              ) : (
                                <p className="mt-1 text-sm text-[rgb(var(--color-text-800))]">
                                  {editData.end_date
                                    ? formatDate(editData.end_date)
                                    : t('common.empty.ongoing', { defaultValue: 'Ongoing' })}
                                </p>
                              )}
                            </div>
                            <AssignmentBillingProfileField
                              clientContractId={assignment.client_contract_id}
                              clientId={assignment.client_id}
                              billingProfileId={editData.billing_profile_id ?? null}
                              billingProfileName={assignment.billing_profile_name ?? null}
                              isEditing={isEditing}
                              onChange={(billingProfileId) =>
                                setEditAssignments((prev) => ({
                                  ...prev,
                                  [assignment.client_contract_id]: {
                                    ...(prev[assignment.client_contract_id] || assignment),
                                    billing_profile_id: billingProfileId,
                                  },
                                }))
                              }
                            />
                          </div>

                          <div className="grid gap-4 md:grid-cols-2">
                            <div className="space-y-2">
                              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                                {t('contractDetail.clientAssignment.renewalHandling', {
                                  defaultValue: 'Renewal handling',
                                })}
                              </Label>
                              {isEditing ? (
                                <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-3">
                                  <div className="flex items-center justify-between">
                                    <Label
                                      htmlFor={`assignment-use-tenant-renewal-defaults-${assignment.client_contract_id}`}
                                      className="text-sm"
                                    >
                                      {t('contractDetail.clientAssignment.useTenantRenewalDefaults', {
                                        defaultValue: 'Use tenant renewal defaults',
                                      })}
                                    </Label>
                                    <Switch
                                      id={`assignment-use-tenant-renewal-defaults-${assignment.client_contract_id}`}
                                      checked={editData.use_tenant_renewal_defaults !== false}
                                      onCheckedChange={(checked) =>
                                        handleAssignmentFieldChange(
                                          assignment.client_contract_id,
                                          'use_tenant_renewal_defaults',
                                          checked
                                        )
                                      }
                                    />
                                  </div>

                                  {editData.use_tenant_renewal_defaults === false && (
                                    <div className="space-y-2">
                                      <Label htmlFor={`assignment-renewal-mode-${assignment.client_contract_id}`} className="text-sm">
                                        {t('renewal.labels.mode', { defaultValue: 'Renewal mode' })}
                                      </Label>
                                      <CustomSelect
                                        id={`assignment-renewal-mode-${assignment.client_contract_id}`}
                                        options={renewalModeOptions}
                                        value={normalizeRenewalMode(editData.renewal_mode) ?? 'manual'}
                                        onValueChange={(value) =>
                                          handleAssignmentFieldChange(
                                            assignment.client_contract_id,
                                            'renewal_mode',
                                            value as 'none' | 'manual' | 'auto'
                                          )
                                        }
                                        className="w-full"
                                        placeholder={t('contractDetail.clientAssignment.selectRenewalMode', {
                                          defaultValue: 'Select renewal mode',
                                        })}
                                      />
                                    </div>
                                  )}

                                  {editData.use_tenant_renewal_defaults === false &&
                                    (normalizeRenewalMode(editData.renewal_mode) ?? 'manual') !== 'none' && (
                                      <div className="space-y-2">
                                        <Label htmlFor={`assignment-notice-period-${assignment.client_contract_id}`} className="text-sm">
                                          {t('contractDetail.clientAssignment.noticePeriodDays', {
                                            defaultValue: 'Notice period (days)',
                                          })}
                                        </Label>
                                        <Input
                                          id={`assignment-notice-period-${assignment.client_contract_id}`}
                                          type="number"
                                          min={0}
                                          step={1}
                                          value={editData.notice_period_days ?? ''}
                                          onChange={(event) => {
                                            const raw = event.target.value.trim();
                                            if (!raw) {
                                              handleAssignmentFieldChange(
                                                assignment.client_contract_id,
                                                'notice_period_days',
                                                undefined
                                              );
                                              return;
                                            }
                                            const parsed = Number.parseInt(raw, 10);
                                          handleAssignmentFieldChange(
                                              assignment.client_contract_id,
                                              'notice_period_days',
                                              Number.isFinite(parsed) ? Math.max(0, parsed) : undefined
                                            );
                                          }}
                                          placeholder={t('contractDetail.clientAssignment.noticePeriodPlaceholder', {
                                            defaultValue: 'e.g., 30',
                                          })}
                                        />
                                      </div>
                                    )}

                                  {editData.use_tenant_renewal_defaults === false &&
                                    (normalizeRenewalMode(editData.renewal_mode) ?? 'manual') === 'auto' && (
                                      <div className="space-y-2">
                                        <Label htmlFor={`assignment-renewal-term-${assignment.client_contract_id}`} className="text-sm">
                                          {t('contractDetail.clientAssignment.renewalTermMonths', {
                                            defaultValue: 'Renewal term (months)',
                                          })}
                                        </Label>
                                        <Input
                                          id={`assignment-renewal-term-${assignment.client_contract_id}`}
                                          type="number"
                                          min={1}
                                          step={1}
                                          value={editData.renewal_term_months ?? ''}
                                          onChange={(event) => {
                                            const raw = event.target.value.trim();
                                            if (!raw) {
                                              handleAssignmentFieldChange(
                                                assignment.client_contract_id,
                                                'renewal_term_months',
                                                undefined
                                              );
                                              return;
                                            }
                                            const parsed = Number.parseInt(raw, 10);
                                            handleAssignmentFieldChange(
                                              assignment.client_contract_id,
                                              'renewal_term_months',
                                              Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
                                            );
                                          }}
                                          placeholder={t('contractDetail.clientAssignment.renewalTermPlaceholder', {
                                            defaultValue: 'e.g., 12',
                                          })}
                                        />
                                      </div>
                                    )}

                                  {editData.use_tenant_renewal_defaults === false && (
                                    <div className="space-y-2">
                                      <Label htmlFor={`assignment-renewal-ticket-board-${assignment.client_contract_id}`} className="text-sm">
                                        {t('contractDetail.clientAssignment.renewalTicketBoard', {
                                          defaultValue: 'Renewal ticket board',
                                        })}
                                      </Label>
                                      <CustomSelect
                                        id={`assignment-renewal-ticket-board-${assignment.client_contract_id}`}
                                        options={renewalTicketBoards}
                                        value={editData.renewal_ticket_board_id ?? ''}
                                        onValueChange={(value) =>
                                          handleAssignmentFieldChange(
                                            assignment.client_contract_id,
                                            'renewal_ticket_board_id',
                                            value || null
                                          )
                                        }
                                        className="w-full"
                                        placeholder={t('contractDetail.clientAssignment.selectBoard', {
                                          defaultValue: 'Select board',
                                        })}
                                      />
                                    </div>
                                  )}

                                  {editData.use_tenant_renewal_defaults === false && (
                                    <div className="space-y-2">
                                      <Label htmlFor={`assignment-renewal-ticket-status-${assignment.client_contract_id}`} className="text-sm">
                                        {t('contractDetail.clientAssignment.renewalTicketStatus', {
                                          defaultValue: 'Renewal ticket status',
                                        })}
                                      </Label>
                                      <CustomSelect
                                        id={`assignment-renewal-ticket-status-${assignment.client_contract_id}`}
                                        options={renewalTicketStatuses}
                                        value={editData.renewal_ticket_status_id ?? ''}
                                        onValueChange={(value) =>
                                          handleAssignmentFieldChange(
                                            assignment.client_contract_id,
                                            'renewal_ticket_status_id',
                                            value || null
                                          )
                                        }
                                        className="w-full"
                                        placeholder={
                                          editData.renewal_ticket_board_id
                                            ? (loadingRenewalTicketStatuses
                                              ? t('contractDetail.clientAssignment.loadingStatuses', {
                                                defaultValue: 'Loading statuses...',
                                              })
                                              : t('contractDetail.clientAssignment.selectStatus', {
                                                defaultValue: 'Select status',
                                              }))
                                            : t('contractDetail.clientAssignment.selectBoardFirst', {
                                              defaultValue: 'Select a board first',
                                            })
                                        }
                                        disabled={!editData.renewal_ticket_board_id || loadingRenewalTicketStatuses}
                                      />
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <div className="space-y-1">
                                  <p className="text-sm text-[rgb(var(--color-text-800))]">
                                    {formatRenewalModeLabelInHeader(
                                      editData.effective_renewal_mode ?? editData.renewal_mode
                                    )}
                                  </p>
                                  <p className="text-xs text-muted-foreground">
                                    {editData.use_tenant_renewal_defaults !== false
                                      ? t('contractDetail.clientAssignment.usingTenantDefaults', {
                                        defaultValue: 'Using tenant defaults',
                                      })
                                      : t('contractDetail.clientAssignment.usingCustomSettings', {
                                        defaultValue: 'Using custom assignment settings',
                                      })}
                                  </p>
                                  {(editData.effective_notice_period_days ?? editData.notice_period_days) !== undefined && (
                                    <p className="text-xs text-muted-foreground">
                                      {t('contractDetail.clientAssignment.noticePrefix', {
                                        defaultValue: 'Notice:',
                                      })}{' '}
                                      {(editData.effective_notice_period_days ?? editData.notice_period_days) === 1
                                        ? t('contractDetail.headerCard.noticeDay', {
                                          count: editData.effective_notice_period_days ?? editData.notice_period_days,
                                          defaultValue: '{{count}} day',
                                        })
                                        : t('contractDetail.headerCard.noticeDays', {
                                          count: editData.effective_notice_period_days ?? editData.notice_period_days,
                                          defaultValue: '{{count}} days',
                                        })}
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                            <div className="space-y-2">
                              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                                {t('renewal.labels.decisionDue', { defaultValue: 'Decision due' })}
                              </Label>
                              <p className="text-sm text-[rgb(var(--color-text-800))]">
                                {editData.decision_due_date
                                  ? formatDate(editData.decision_due_date)
                                  : t('common.empty.notAvailable', { defaultValue: 'N/A' })}
                              </p>
                            </div>
                          </div>

                          {supportsPo && (
                            <div className="grid gap-4 md:grid-cols-2">
                              <div>
                                <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                                  {t('po.labels.required', { defaultValue: 'PO required' })}
                                </Label>
                                {isEditing ? (
                                  <div className="mt-2">
                                    <Switch
                                      id={`po-required-${assignment.client_contract_id}`}
                                      checked={Boolean(editData.po_required)}
                                      onCheckedChange={(checked) => {
                                        handleAssignmentFieldChange(
                                          assignment.client_contract_id,
                                          'po_required',
                                          checked
                                        );
                                      }}
                                    />
                                  </div>
                                ) : (
                                  <p className="mt-1 text-sm text-[rgb(var(--color-text-800))]">
                                    {editData.po_required
                                      ? t('common.labels.yes', { defaultValue: 'Yes' })
                                      : t('common.labels.no', { defaultValue: 'No' })}
                                  </p>
                                )}
                              </div>
                              <div>
                                <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                                  {t('po.labels.number', { defaultValue: 'PO number' })}
                                </Label>
                                {isEditing ? (
                                  <Input
                                    value={editData.po_number || ''}
                                    onChange={(e) =>
                                      handleAssignmentFieldChange(
                                        assignment.client_contract_id,
                                        'po_number',
                                        e.target.value || null
                                      )
                                    }
                                    placeholder={t('po.labels.number', { defaultValue: 'PO number' })}
                                    className="mt-1 w-full max-w-xs"
                                    disabled={!editData.po_required}
                                  />
                                ) : (
                                  <p className="mt-1 text-sm text-[rgb(var(--color-text-800))]">
                                    {editData.po_required
                                      ? editData.po_number || (
                                          <span className="text-orange-600">
                                            {t('contractDetail.clientAssignment.required', {
                                              defaultValue: 'Required',
                                            })}
                                          </span>
                                        )
                                      : t('contractDetail.clientAssignment.notRequired', {
                                        defaultValue: 'Not required',
                                      })}
                                  </p>
                                )}
                              </div>
                            </div>
                          )}

                          {supportsPo && (
                            <div className="grid gap-4 md:grid-cols-2">
                              <div>
                                <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                                  {t('po.labels.amount', { defaultValue: 'PO amount' })}
                                </Label>
                                {isEditing ? (
                                  <div className="relative mt-1 w-full max-w-xs">
                                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                                      {currencyMeta.symbol}
                                    </span>
                                    <Input
                                      type="text"
                                      inputMode="decimal"
                                      value={poAmountInputs[assignment.client_contract_id] || ''}
                                      onChange={(e) => {
                                        const value = e.target.value.replace(/[^0-9.]/g, '');
                                        const decimalCount = (value.match(/\./g) || []).length;
                                        if (decimalCount <= 1) {
                                          setPoAmountInputs((prev) => ({
                                            ...prev,
                                            [assignment.client_contract_id]: value,
                                          }));
                                        }
                                      }}
                                      onBlur={() => {
                                        const input =
                                          poAmountInputs[assignment.client_contract_id] || '';
                                        if (input.trim() === '' || input === '.') {
                                          setPoAmountInputs((prev) => ({
                                            ...prev,
                                            [assignment.client_contract_id]: '',
                                          }));
                                          handleAssignmentFieldChange(
                                            assignment.client_contract_id,
                                            'po_amount',
                                            null
                                          );
                                        } else {
                                          const majorUnits = parseFloat(input) || 0;
                                          const minorUnits = Math.round(majorUnits * currencyMeta.minorUnitFactor);
                                          handleAssignmentFieldChange(
                                            assignment.client_contract_id,
                                            'po_amount',
                                            minorUnits
                                          );
                                          setPoAmountInputs((prev) => ({
                                            ...prev,
                                            [assignment.client_contract_id]: majorUnits.toFixed(currencyMeta.fractionDigits),
                                          }));
                                        }
                                      }}
                                      placeholder={
                                        currencyMeta.fractionDigits === 0
                                          ? '0'
                                          : `0.${'0'.repeat(currencyMeta.fractionDigits)}`
                                      }
                                      className="pl-10"
                                      disabled={!editData.po_required}
                                    />
                                  </div>
                                ) : (
                                  <p className="mt-1 text-sm text-[rgb(var(--color-text-800))]">
                                    {editData.po_amount != null
                                      ? formatMinorCurrency(Number(editData.po_amount), currencyMeta.currencyCode)
                                      : t('common.empty.notAvailable', { defaultValue: 'N/A' })}
                                  </p>
                                )}
                              </div>
                            </div>
                          )}

                          <div className="grid gap-4 md:grid-cols-2">
                            <div>
                              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                                {t('contractDetail.clientAssignment.creditDrawdownOptOut', {
                                  defaultValue: 'Exclude from credit draw-down',
                                })}
                              </Label>
                              {isEditing ? (
                                <div className="mt-2">
                                  <Switch
                                    id={`credit-drawdown-opt-out-${assignment.client_contract_id}`}
                                    checked={Boolean(editData.credit_drawdown_opt_out)}
                                    onCheckedChange={(checked) => {
                                      handleAssignmentFieldChange(
                                        assignment.client_contract_id,
                                        'credit_drawdown_opt_out',
                                        checked
                                      );
                                    }}
                                  />
                                </div>
                              ) : (
                                <p className="mt-1 text-sm text-[rgb(var(--color-text-800))]">
                                  {editData.credit_drawdown_opt_out
                                    ? t('common.labels.yes', { defaultValue: 'Yes' })
                                    : t('common.labels.no', { defaultValue: 'No' })}
                                </p>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base font-semibold flex items-center gap-2">
                    <Package className="h-4 w-4 text-purple-600" />
                    {t('contractDetail.quickActions.title', { defaultValue: 'Quick actions' })}
                  </CardTitle>
                </CardHeader>
                <CardContent className="flex flex-wrap gap-3">
                  <Button
                    id="edit-manage-lines"
                    variant="outline"
                    onClick={() => handleTabChange('lines')}
                    disabled={isSystemManagedDefault}
                  >
                    <Layers3 className="mr-2 h-4 w-4" />
                    {t('contractDetail.quickActions.manageContractLines', {
                      defaultValue: 'Manage contract lines',
                    })}
                  </Button>
                  <Button
                    id="edit-manage-pricing"
                    variant="outline"
                    onClick={() => handleTabChange('pricing')}
                    disabled={isSystemManagedDefault}
                  >
                    <CalendarClock className="mr-2 h-4 w-4" />
                    {t('contractDetail.quickActions.managePricingSchedules', {
                      defaultValue: 'Manage pricing schedules',
                    })}
                  </Button>
                  <Button id="edit-view-documents" variant="outline" onClick={() => handleTabChange('documents')}>
                    <File className="mr-2 h-4 w-4" />
                    {t('contractDetail.quickActions.viewDocuments', { defaultValue: 'View documents' })}
                  </Button>
                  <Button id="edit-view-invoices" variant="outline" onClick={() => handleTabChange('invoices')}>
                    <FileText className="mr-2 h-4 w-4" />
                    {t('contractDetail.quickActions.viewInvoices', { defaultValue: 'View invoices' })}
                  </Button>
                  {!isSystemManagedDefault ? (
                    <Button
                      id="delete-contract-btn"
                      variant="destructive"
                      onClick={() => setShowDeleteConfirm(true)}
                    >
                      <Trash2 className="mr-2 h-4 w-4" />
                      {t('contractDetail.quickActions.deleteContract', {
                        defaultValue: 'Delete contract',
                      })}
                    </Button>
                  ) : null}
                </CardContent>
              </Card>

              <div className="flex justify-end gap-3">
                <Button
                  id="cancel-edit-contract-btn"
                  type="button"
                  variant="outline"
                  onClick={handleCancelClick}
                >
                  {t('common.actions.cancel', { defaultValue: 'Cancel' })}
                </Button>
                <Button
                  id="save-edit-contract-btn"
                  type="submit"
                  disabled={isSaving || isSystemManagedDefault}
                  className={
                    !editContractName.trim() || (headerFrequencyEditable && !editBillingFrequency)
                      ? 'opacity-50'
                      : ''
                  }
                >
                  <span className={hasUnsavedChanges ? 'font-bold' : ''}>
                    {isSaving
                      ? t('common:actions.saving')
                      : hasUnsavedChanges
                        ? `${t('common:actions.saveChanges')} *`
                        : t('common:actions.saveChanges')}
                  </span>
                  {!isSaving && <Save className="ml-2 h-4 w-4" />}
                </Button>
              </div>
            </form>
          </div>
        </TabsContent>

        <TabsContent value="lines">
          <ContractLines
            contract={contract}
            clientId={primaryAssignment?.client_id ?? contract.owner_client_id ?? null}
            clientContractId={
              clientContractId ??
              (assignments.length === 1 ? assignments[0].client_contract_id : null)
            }
            marketplaceSubscriptionsEnabled={marketplaceSubscriptionsEnabled}
            startDate={primaryAssignment?.start_date ? toISODate(toPlainDate(primaryAssignment.start_date)) : null}
            focusContractLineId={focusedContractLineId}
            editIntentLineId={lineFocusRequest?.edit ? lineFocusRequest.lineId : null}
            onEditIntentConsumed={() => setLineFocusRequest((current) => (current ? { ...current, edit: false } : current))}
            onContractLinesChanged={handleContractLinesChanged}
            isReadOnly={isSystemManagedDefault}
          />
        </TabsContent>

        <TabsContent value="pricing">
          <PricingSchedules
            contractId={contract.contract_id}
            currencyCode={currencyMeta.currencyCode}
            isReadOnly={isSystemManagedDefault}
          />
        </TabsContent>

        <TabsContent value="discounts">
          <ContractDiscounts
            contractId={contract.contract_id}
            clientContractId={clientContractId ?? assignments[0]?.client_contract_id ?? null}
            isReadOnly={isSystemManagedDefault}
          />
        </TabsContent>

        <TabsContent value="documents">
          {currentUserId ? renderDocuments({
              id: "contract-documents",
              documents,
              userId: currentUserId,
              entityId: contractId,
              entityType: "contract",
              onDocumentCreated: handleDocumentCreated,
          }) : (
            <Card>
              <CardContent className="py-6 text-center text-muted-foreground">
                {t('contractDetail.documents.loading', { defaultValue: 'Loading documents...' })}
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="invoices">
          <Card>
            <CardHeader>
              <CardTitle className="text-base font-semibold flex items-center gap-2">
                <FileText className="h-4 w-4 text-blue-600" />
                {t('contractDetail.invoices.title', { defaultValue: 'Contract invoices' })}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex items-center justify-between">
                <p className="text-sm text-muted-foreground">
                  {t('contractDetail.invoices.selectForPreview', {
                    defaultValue: 'Select an invoice to open a full preview in the drawer.',
                  })}
                </p>
                <Button
                  id="contract-invoices-refresh"
                  variant="outline"
                  size="sm"
                  onClick={() => void loadContractInvoices()}
                  disabled={isLoadingInvoices}
                >
                  {t('common.actions.refresh', { defaultValue: 'Refresh' })}
                </Button>
              </div>

              {invoiceError && (
                <Alert variant="destructive">
                  <AlertDescription>{invoiceError}</AlertDescription>
                </Alert>
              )}

              {isLoadingInvoices ? (
                <div className="py-10">
                  <LoadingIndicator
                    text={t('contractDetail.invoices.loading', { defaultValue: 'Loading invoices...' })}
                    spinnerProps={{ size: 'sm' }}
                  />
                </div>
              ) : contractInvoices.length === 0 ? (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  {t('contractDetail.invoices.empty', {
                    defaultValue: 'No invoices found for this contract.',
                  })}
                </div>
              ) : (
                <DataTable
                  id="contract-invoices-table"
                  data={contractInvoices}
                  columns={invoiceColumns}
                  pagination={false}
                  onRowClick={handleOpenInvoicePreview}
                />
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {contractSimulatorEnabled && (
          <TabsContent value="simulator">
            <ContractSimulator
              contractId={contract.contract_id}
              clientContractId={clientContractId}
              clientId={primaryAssignment?.client_id ?? contract.owner_client_id ?? null}
            />
          </TabsContent>
        )}
      </Tabs>

      <ConfirmationDialog
        isOpen={showCancelConfirm}
        onClose={handleCancelDismiss}
        onConfirm={handleCancelConfirm}
        title={t('contractDetail.dialogs.discard.title', { defaultValue: 'Discard changes' })}
        message={t('contractDetail.dialogs.discard.message', {
          defaultValue: 'Are you sure you want to discard all changes? Any unsaved changes will be lost.',
        })}
        confirmLabel={t('contractDetail.dialogs.discard.confirm', { defaultValue: 'Discard changes' })}
        cancelLabel={t('contractDetail.dialogs.discard.cancel', { defaultValue: 'Continue editing' })}
      />

      <ConfirmationDialog
        isOpen={showNavigateAwayConfirm}
        onClose={handleNavigateAwayDismiss}
        onConfirm={handleNavigateAwayConfirm}
        title={t('contractDetail.dialogs.unsaved.title', { defaultValue: 'Unsaved changes' })}
        message={t('contractDetail.dialogs.unsaved.message', {
          defaultValue: 'You have unsaved changes. Are you sure you want to leave this page? All changes will be lost.',
        })}
        confirmLabel={t('contractDetail.dialogs.unsaved.confirm', { defaultValue: 'Leave page' })}
        cancelLabel={t('contractDetail.dialogs.unsaved.cancel', { defaultValue: 'Stay on page' })}
      />

      <ConfirmationDialog
        isOpen={showDeleteConfirm}
        onClose={() => setShowDeleteConfirm(false)}
        onConfirm={handleDeleteContract}
        title={t('contractDetail.dialogs.delete.title', { defaultValue: 'Delete contract' })}
        message={t('contractDetail.dialogs.delete.message', {
          defaultValue: 'Are you sure you want to delete this contract? This action cannot be undone and will remove all associated data.',
        })}
        confirmLabel={isDeleting
          ? t('contractDetail.dialogs.delete.deleting', { defaultValue: 'Deleting…' })
          : t('contractDetail.dialogs.delete.confirm', { defaultValue: 'Delete contract' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        isConfirming={isDeleting}
      />
    </div>
  );
};

export default ContractDetail;
