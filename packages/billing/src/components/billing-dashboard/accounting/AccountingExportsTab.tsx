'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Card, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { useSearchParams } from 'next/navigation';
import toast from 'react-hot-toast';
import { getErrorMessage, handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListCard, ListCardBody, ListPage, ListPageActions } from '@alga-psa/ui/components/ListToolbar';
import { PageHeaderActions } from '@alga-psa/ui/components/PageHeaderActions';
import { cancelAccountingExportBatch, createAccountingExportBatch, downloadAccountingExportArtifact, executeAccountingExportBatch, getAccountingExportBatch, getAccountingExportConnections, listAccountingExportBatches } from '@alga-psa/billing/actions/accountingExportActions';
import type { AccountingExportActionError } from '@alga-psa/billing/actions/accountingExportActions';
import { getUnmappedQuickBooksEntities, saveQuickBooksExportMappings } from '../../../actions/quickBooksExportMappingActions';
import {
  QUICKBOOKS_FILE_ADAPTERS,
  type QuickBooksMappingDecision,
  type UnmappedQuickBooksEntity
} from '../../../actions/quickBooksExportMappingRules';
import { QuickBooksUnmappedItemsDialog } from './QuickBooksUnmappedItemsDialog';
import { useAccountingCapabilities } from '@alga-psa/auth/hooks/useAccountingCapabilities';

const UNMAPPED_ERROR_CODES = new Set(['missing_client_mapping', 'missing_service_mapping', 'missing_discount_mapping']);

type AccountingExportStatus =
  | 'pending'
  | 'validating'
  | 'ready'
  | 'delivered'
  | 'posted'
  | 'failed'
  | 'cancelled'
  | 'needs_attention';

type AccountingExportBatch = {
  batch_id: string;
  adapter_type: string;
  status: AccountingExportStatus;
  export_type: string;
  target_realm: string | null;
  queued_at: string;
  validated_at: string | null;
  delivered_at: string | null;
  posted_at: string | null;
  created_by: string | null;
  last_updated_by: string | null;
  created_at: string;
  updated_at: string;
  notes: string | null;
};

type AccountingExportLine = {
  line_id: string;
  batch_id: string;
  document_id: string;
  amount_cents: number;
  currency_code: string;
  status: 'pending' | 'ready' | 'delivered' | 'posted' | 'failed';
  created_at: string;
  updated_at: string;
};

type AccountingExportError = {
  error_id: string;
  batch_id: string;
  line_id: string | null;
  code: string;
  message: string;
  resolution_state: 'open' | 'pending_review' | 'resolved' | 'dismissed';
  created_at: string;
  resolved_at: string | null;
};

type BatchDetail = {
  batch: AccountingExportBatch | null;
  lines: AccountingExportLine[];
  errors: AccountingExportError[];
  artifacts?: Array<{ artifact_id: string; filename: string; content_type: string; storage_fallback: boolean }>;
};

/** Invoice copy recipients the QuickBooks Online adapter could not fit, once each. */
function omittedCopyEmails(metadata: Record<string, unknown> | undefined): string[] {
  const omissions = (metadata?.billEmailCcOmitted ?? []) as Array<{ emails: string[] }>;
  return [...new Set(omissions.flatMap((omission) => omission.emails))];
}

function isAccountingExportActionError(value: unknown): value is AccountingExportActionError {
  const candidate = value as Partial<AccountingExportActionError> | null;
  return Boolean(
    candidate &&
    candidate.success === false &&
    typeof candidate.code === 'string' &&
    typeof candidate.message === 'string'
  );
}

function formatIso(iso: string | null | undefined): string {
  if (!iso) return '-';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  return dt.toLocaleString();
}

const DEFAULT_ADAPTERS = [
  { id: 'quickbooks_csv', label: 'QuickBooks CSV' },
  { id: 'xero_csv', label: 'Xero CSV' },
  { id: 'xero', label: 'Xero' },
  { id: 'quickbooks_online', label: 'QuickBooks Online' },
  { id: 'quickbooks_desktop', label: 'QuickBooks Desktop' }
] as const;

const adapterLabel = (adapterType: string): string =>
  DEFAULT_ADAPTERS.find((adapter) => adapter.id === adapterType)?.label ?? adapterType;

type LiveAccountingProvider = 'quickbooks_online' | 'xero';

/**
 * Live adapters route through a connected accounting organisation and need a
 * provider-scoped realm/connection; file adapters (CSV/desktop) do not.
 */
function getLiveProviderForAdapter(adapterId: string): LiveAccountingProvider | null {
  return adapterId === 'quickbooks_online' || adapterId === 'xero' ? adapterId : null;
}

function getAccountingExportStatusKey(status: AccountingExportStatus): string {
  switch (status) {
    case 'pending':
      return 'pending';
    case 'validating':
      return 'validating';
    case 'ready':
      return 'ready';
    case 'delivered':
      return 'delivered';
    case 'posted':
      return 'posted';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    case 'needs_attention':
      return 'needsAttention';
    default:
      return 'pending';
  }
}

export function AccountingExportsAccessDenied(): React.JSX.Element {
  const { t } = useTranslation('msp/billing');

  return (
    <Card id="accounting-exports-access-denied" role="alert">
      <CardHeader>
        <CardTitle>
          {t('accountingExports.states.accessDeniedTitle', { defaultValue: 'Access denied' })}
        </CardTitle>
        <CardDescription>
          {t('accountingExports.states.accessDeniedDescription', {
            defaultValue: 'You do not have permission to access accounting exports.',
          })}
        </CardDescription>
      </CardHeader>
    </Card>
  );
}

export default function AccountingExportsTab(): React.JSX.Element {
  const { t } = useTranslation('msp/billing');
  const accountingCapabilities = useAccountingCapabilities();
  const [accessDenied, setAccessDenied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [batches, setBatches] = useState<AccountingExportBatch[]>([]);
  // Deep link from the errored-ops list: /msp/billing?tab=accounting-exports&batchId=<id> opens that batch.
  const searchParams = useSearchParams();
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(() => searchParams?.get('batchId') ?? null);
  const [selectedDetail, setSelectedDetail] = useState<BatchDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [adapterType, setAdapterType] = useState<(typeof DEFAULT_ADAPTERS)[number]['id']>('quickbooks_csv');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [clientSearch, setClientSearch] = useState<string>('');
  const [invoiceStatuses, setInvoiceStatuses] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [targetRealm, setTargetRealm] = useState<string>('');
  const [availableRealms, setAvailableRealms] = useState<Array<{ realmId: string; isDefault: boolean }>>([]);
  const [realmLoading, setRealmLoading] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [connectionIssue, setConnectionIssue] = useState<'ambiguous' | 'none_connected' | null>(null);
  const [realmReloadNonce, setRealmReloadNonce] = useState(0);
  const [unmappedPrompt, setUnmappedPrompt] = useState<{
    batchId: string;
    adapterType: string;
    entities: UnmappedQuickBooksEntity[];
  } | null>(null);
  const [unmappedSaving, setUnmappedSaving] = useState(false);
  const [unmappedError, setUnmappedError] = useState<string | null>(null);
  const realmRequestRef = useRef(0);
  // Keep `t` out of the connection-loading effect deps: some i18n setups return
  // a fresh bound function each render, which would re-trigger the effect
  // forever. The ref keeps the latest translator available without looping.
  const tRef = useRef(t);
  tRef.current = t;

  const denyAccess = useCallback(() => {
    setAccessDenied(true);
    setBatches([]);
    setSelectedBatchId(null);
    setSelectedDetail(null);
    setCreateOpen(false);
    setAvailableRealms([]);
    setTargetRealm('');
    setConnectionError(null);
    setConnectionIssue(null);
  }, []);

  const loadBatches = useCallback(async () => {
    if (!accountingCapabilities.exportsExecute || accessDenied) return;
    setLoading(true);
    try {
      const data = await listAccountingExportBatches();
      if (isActionPermissionError(data)) {
        denyAccess();
        return;
      }
      const typedData = data as unknown as AccountingExportBatch[];
      setBatches(Array.isArray(typedData) ? typedData : []);
    } catch (e) {
      setBatches([]);
      handleError(e, t('accountingExports.toast.loadBatchesError', {
        defaultValue: 'Failed to load accounting export batches',
      }));
    } finally {
      setLoading(false);
    }
  }, [accessDenied, accountingCapabilities.exportsExecute, denyAccess, t]);

  const loadBatchDetail = useCallback(async (batchId: string) => {
    setDetailLoading(true);
    try {
      const detail = await getAccountingExportBatch(batchId);
      if (isActionPermissionError(detail)) {
        denyAccess();
        return;
      }
      setSelectedDetail(detail as unknown as BatchDetail);
    } catch (e) {
      setSelectedDetail(null);
      handleError(e, t('accountingExports.toast.loadDetailError', {
        defaultValue: 'Failed to load batch details',
      }));
    } finally {
      setDetailLoading(false);
    }
  }, [denyAccess, t]);

  // Load the connected organisations for the currently selected live adapter.
  // This uses the export-scoped connection action (authorized by
  // `exports_execute`, not `catalog_read`) and returns only connection choices,
  // never the broader health payload. Switching adapters resets the previous
  // provider's options and target immediately; a request token drops any
  // in-flight response so an earlier provider can never repopulate the picker
  // or reselect a stale target. A target is auto-selected only when the shared
  // resolver produced a default — an ambiguous saved organisation leaves it
  // unset so the operator must choose deliberately. File adapters have no
  // accounting realm, so their selection is cleared.
  useEffect(() => {
    const requestId = ++realmRequestRef.current;
    setAvailableRealms([]);
    setTargetRealm('');
    setConnectionIssue(null);
    setConnectionError(null);

    if (
      !createOpen ||
      !accountingCapabilities.loaded ||
      !accountingCapabilities.exportsExecute ||
      accessDenied
    ) {
      setRealmLoading(false);
      return;
    }

    const provider = getLiveProviderForAdapter(adapterType);
    if (!provider) {
      setRealmLoading(false);
      return;
    }

    setRealmLoading(true);
    getAccountingExportConnections(provider)
      .then((view) => {
        if (requestId !== realmRequestRef.current) return;
        if (isActionPermissionError(view)) {
          setRealmLoading(false);
          denyAccess();
          return;
        }
        const realms = Array.isArray(view.realms) ? view.realms : [];
        setAvailableRealms(realms);
        setConnectionIssue(view.issue ?? null);
        // Only auto-select when the shared resolver returned a usable default.
        // An unresolved (ambiguous) selection deliberately stays unset.
        const defaultRealm = view.connected
          ? realms.find((realm) => realm.isDefault)
          : undefined;
        setTargetRealm(defaultRealm ? defaultRealm.realmId : '');
      })
      .catch(() => {
        if (requestId !== realmRequestRef.current) return;
        setAvailableRealms([]);
        setTargetRealm('');
        setConnectionIssue(null);
        setConnectionError(tRef.current('accountingExports.createDialog.connectionLoadError', {
          defaultValue: 'Could not load accounting connections. Check your connection settings and try again.',
        }));
      })
      .finally(() => {
        if (requestId !== realmRequestRef.current) return;
        setRealmLoading(false);
      });
  }, [
    accessDenied,
    accountingCapabilities.exportsExecute,
    accountingCapabilities.loaded,
    adapterType,
    createOpen,
    denyAccess,
    realmReloadNonce,
  ]);

  useEffect(() => {
    if (!accountingCapabilities.loaded || !accountingCapabilities.exportsExecute || accessDenied) {
      if (accountingCapabilities.loaded) setLoading(false);
      return;
    }
    void loadBatches();
  }, [accessDenied, accountingCapabilities.exportsExecute, accountingCapabilities.loaded, loadBatches]);

  useEffect(() => {
    if (!selectedBatchId || accessDenied || !accountingCapabilities.exportsExecute) return;
    void loadBatchDetail(selectedBatchId);
  }, [accessDenied, accountingCapabilities.exportsExecute, selectedBatchId, loadBatchDetail]);

  const selectedBatch = useMemo(
    () => (selectedDetail?.batch?.batch_id ? selectedDetail.batch : batches.find((b) => b.batch_id === selectedBatchId) ?? null),
    [selectedBatchId, selectedDetail, batches]
  );
  const getStatusLabel = (status: AccountingExportStatus) =>
    t(`accountingExports.status.${getAccountingExportStatusKey(status)}`, { defaultValue: status });

  const liveProvider = getLiveProviderForAdapter(adapterType);
  const realmSelectionRequired = liveProvider !== null;
  // A live export cannot be submitted until its provider's connections have
  // loaded and a target is selected for that provider.
  const realmSelectionReady = !realmSelectionRequired || Boolean(targetRealm);
  const canSubmit = !creating && !realmLoading && !connectionError && realmSelectionReady;
  const showRealmPicker =
    realmSelectionRequired && (availableRealms.length > 1 || (availableRealms.length > 0 && !targetRealm));
  const retryConnectionLoad = useCallback(() => {
    setRealmReloadNonce((nonce) => nonce + 1);
  }, []);

  const onCreate = async () => {
    if (realmSelectionRequired && (realmLoading || !targetRealm)) {
      handleError(t('accountingExports.toast.realmRequired', {
        defaultValue: 'Choose a connected accounting company before creating the export.',
      }));
      return;
    }
    setCreating(true);
    try {
      const filters: Record<string, unknown> = {
        excludeSyncedInvoices: true
      };
      if (startDate.trim()) filters.startDate = startDate.trim();
      if (endDate.trim()) filters.endDate = endDate.trim();
      if (clientSearch.trim()) filters.clientSearch = clientSearch.trim();
      if (invoiceStatuses.trim()) {
        filters.invoiceStatuses = invoiceStatuses
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }

      const submittedTargetRealm = realmSelectionRequired ? targetRealm : '';
      const batchResult = await createAccountingExportBatch({
        adapter_type: adapterType,
        export_type: 'invoice',
        filters,
        notes: notes.trim() || null,
        ...(submittedTargetRealm ? { target_realm: submittedTargetRealm } : {})
      });
      if (isActionPermissionError(batchResult)) {
        denyAccess();
        return;
      }
      if (isAccountingExportActionError(batchResult)) {
        handleError(batchResult.message);
        return;
      }
      const batch = batchResult as unknown as AccountingExportBatch;
      toast.success(t('accountingExports.toast.created', {
        defaultValue: 'Accounting export batch created',
      }));
      setCreateOpen(false);
      setSelectedBatchId(batch.batch_id);
      await loadBatches();
    } catch (e) {
      handleError(e, t('accountingExports.toast.createError', {
        defaultValue: 'Failed to create export batch',
      }));
    } finally {
      setCreating(false);
    }
  };

  /** Opens the create/link prompt when a QuickBooks file batch is blocked on unmapped entities. */
  const openUnmappedPrompt = async (batchId: string, adapterType: string | undefined): Promise<boolean> => {
    if (!adapterType || !QUICKBOOKS_FILE_ADAPTERS.includes(adapterType)) return false;
    try {
      const entities = await getUnmappedQuickBooksEntities(batchId);
      if (!Array.isArray(entities) || entities.length === 0) return false;
      setUnmappedError(null);
      setUnmappedPrompt({ batchId, adapterType, entities });
      return true;
    } catch {
      return false;
    }
  };

  const onExecute = async (batchId: string, adapterTypeHint?: string) => {
    try {
      const result = await executeAccountingExportBatch(batchId);
      if (isActionPermissionError(result)) {
        denyAccess();
        return;
      }
      if (isAccountingExportActionError(result)) {
        await loadBatches();
        await loadBatchDetail(batchId);
        const adapterType = adapterTypeHint ?? batches.find((batch) => batch.batch_id === batchId)?.adapter_type;
        if (await openUnmappedPrompt(batchId, adapterType)) {
          return;
        }
        handleError(result.message);
        return;
      }
      toast.success(t('accountingExports.toast.executing', {
        defaultValue: 'Batch execution started',
      }));
      const omitted = omittedCopyEmails(result.metadata);
      if (omitted.length > 0) {
        toast(t('accountingExports.toast.copiesOmitted', {
          emails: omitted.join(', '),
          defaultValue: 'The copy field on QuickBooks invoices is full. Not added: {{emails}}',
        }), { icon: '⚠️', duration: 10000 });
      }
      await loadBatches();
      await loadBatchDetail(batchId);
    } catch (e) {
      handleError(e, t('accountingExports.toast.executeError', {
        defaultValue: 'Failed to execute batch',
      }));
    }
  };

  const onSubmitUnmapped = async (decisions: QuickBooksMappingDecision[]) => {
    if (!unmappedPrompt) return;
    const { batchId, adapterType } = unmappedPrompt;
    setUnmappedSaving(true);
    setUnmappedError(null);
    try {
      const result = await saveQuickBooksExportMappings(batchId, decisions);
      if (isActionPermissionError(result)) {
        setUnmappedError(result.permissionError);
        return;
      }
      if (isActionMessageError(result)) {
        setUnmappedError(getErrorMessage(result));
        return;
      }
      setUnmappedPrompt(null);
      toast.success(t('accountingExports.unmapped.toast.saved', {
        defaultValue: 'QuickBooks mappings saved',
      }));
      await onExecute(batchId, adapterType);
    } catch (e) {
      setUnmappedError(t('accountingExports.unmapped.toast.saveError', {
        defaultValue: 'Failed to save QuickBooks mappings',
      }));
      handleError(e);
    } finally {
      setUnmappedSaving(false);
    }
  };

  const onCancel = async (batchId: string) => {
    try {
      const result = await cancelAccountingExportBatch(batchId);
      if (isActionPermissionError(result)) {
        denyAccess();
        return;
      }
      if (isAccountingExportActionError(result)) {
        handleError(result.message);
        return;
      }
      toast.success(t('accountingExports.toast.cancelled', {
        defaultValue: 'Batch cancelled',
      }));
      await loadBatches();
      await loadBatchDetail(batchId);
    } catch (e) {
      handleError(e, t('accountingExports.toast.cancelError', {
        defaultValue: 'Failed to cancel batch',
      }));
    }
  };

  const onDownloadArtifact = async (batchId: string, artifactId: string) => {
    try {
      const result = await downloadAccountingExportArtifact(batchId, artifactId);
      if (isActionPermissionError(result)) { denyAccess(); return; }
      if (!('contentBase64' in result)) { handleError(result.message); return; }
      const bytes = Uint8Array.from(atob(result.contentBase64), (char) => char.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: result.contentType }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = result.filename;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      handleError(error, t('accountingExports.toast.artifactDownloadError', { defaultValue: 'Unable to download this export file.' }));
    }
  };

  const isCancellable = (status: AccountingExportStatus): boolean =>
    status === 'pending' || status === 'validating' || status === 'ready' ||
    status === 'needs_attention' || status === 'failed';

  if (!accountingCapabilities.loaded) {
    return (
      <div className="text-sm text-muted-foreground" role="status">
        {t('accountingExports.states.checkingAccess', { defaultValue: 'Checking access...' })}
      </div>
    );
  }

  if (!accountingCapabilities.exportsExecute || accessDenied) {
    return <AccountingExportsAccessDenied />;
  }

  return (
    <ListPage edge="shell" id="billing-accounting-exports">
      <PageHeaderActions>
        <ListPageActions
          id="accounting-exports"
          secondary={[{
            id: 'accounting-exports-refresh',
            label: t('accountingExports.actions.refresh', { defaultValue: 'Refresh' }),
            onSelect: () => void loadBatches(),
            disabled: loading,
          }]}
          primary={
            <CreateButton
              onClick={() => setCreateOpen(true)}
              id="accounting-exports-new-batch"
              label={t('accountingExports.actions.newExport', { defaultValue: 'New export' })}
            />
          }
        />
      </PageHeaderActions>
      <p className="mb-head text-sm text-muted-foreground">
        {t('accountingExports.description', {
          defaultValue: 'Create export batches, validate mappings, and deliver files for manual import into your accounting system.',
        })}
      </p>
      <ListCard>
        <ListCardBody className="pt-list-y">
          {loading ? (
            <div className="text-sm text-muted-foreground">
              {t('accountingExports.states.loadingBatches', { defaultValue: 'Loading batches...' })}
            </div>
          ) : batches.length === 0 ? (
            <div className="text-sm text-muted-foreground">
              {t('accountingExports.states.empty', { defaultValue: 'No export batches yet.' })}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('accountingExports.table.batch', { defaultValue: 'Batch' })}</TableHead>
                  <TableHead>{t('accountingExports.table.adapter', { defaultValue: 'Adapter' })}</TableHead>
                  <TableHead>{t('accountingExports.table.status', { defaultValue: 'Status' })}</TableHead>
                  <TableHead>{t('accountingExports.table.created', { defaultValue: 'Created' })}</TableHead>
                  <TableHead>{t('accountingExports.table.updated', { defaultValue: 'Updated' })}</TableHead>
                  <TableHead className="text-right">
                    {t('accountingExports.table.actions', { defaultValue: 'Actions' })}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {batches.map((batch) => (
                  <TableRow key={batch.batch_id}>
                    <TableCell className="font-identifier text-xs">{batch.batch_id}</TableCell>
                    <TableCell>{adapterLabel(batch.adapter_type)}</TableCell>
                    <TableCell>{getStatusLabel(batch.status)}</TableCell>
                    <TableCell>{formatIso(batch.created_at)}</TableCell>
                    <TableCell>{formatIso(batch.updated_at)}</TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-toolbar">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setSelectedBatchId(batch.batch_id)}
                          id={`accounting-exports-open-${batch.batch_id}`}
                        >
                          {t('accountingExports.actions.open', { defaultValue: 'Open' })}
                        </Button>
                        <Button
                          variant="default"
                          size="sm"
                          onClick={() => void onExecute(batch.batch_id, batch.adapter_type)}
                          id={`accounting-exports-execute-${batch.batch_id}`}
                        >
                          {t('accountingExports.actions.execute', { defaultValue: 'Execute' })}
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </ListCardBody>
      </ListCard>

      <Dialog
        isOpen={createOpen}
        onClose={() => {
          if (creating) return;
          setCreateOpen(false);
        }}
        title={t('accountingExports.createDialog.title', { defaultValue: 'New accounting export' })}
        id="accounting-exports-create"
        footer={(
          <div className="flex justify-end space-x-toolbar">
            <Button
              id="accounting-export-create-cancel"
              variant="outline"
              onClick={() => setCreateOpen(false)}
              disabled={creating}
            >
              {t('common.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button onClick={() => void onCreate()} disabled={!canSubmit} id="accounting-export-create-submit">
              {creating
                ? t('accountingExports.actions.creating', { defaultValue: 'Creating...' })
                : t('accountingExports.actions.createBatch', { defaultValue: 'Create batch' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <div className="space-y-field">
            <div className="space-y-label">
              <Label htmlFor="accounting-export-adapter">
                {t('accountingExports.createDialog.fields.adapter', { defaultValue: 'Adapter' })}
              </Label>
              <CustomSelect
                id="accounting-export-adapter"
                value={adapterType}
                onValueChange={(value) => setAdapterType(value as (typeof DEFAULT_ADAPTERS)[number]['id'])}
                options={DEFAULT_ADAPTERS.map((opt) => ({
                  value: opt.id,
                  label: opt.label,
                }))}
              />
            </div>

            {realmSelectionRequired && realmLoading && (
              <div className="text-sm text-muted-foreground" role="status" id="accounting-export-connections-loading">
                {t('accountingExports.createDialog.loadingConnections', {
                  defaultValue: 'Loading accounting connections...',
                })}
              </div>
            )}

            {connectionError && (
              <div
                id="accounting-export-connections-error"
                role="alert"
                className="flex items-start justify-between gap-toolbar rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] p-tile text-sm text-[rgb(var(--badge-error-text))]"
              >
                <span>{connectionError}</span>
                <Button
                  id="accounting-export-connections-retry"
                  variant="outline"
                  size="sm"
                  onClick={retryConnectionLoad}
                >
                  {t('accountingExports.actions.retry', { defaultValue: 'Retry' })}
                </Button>
              </div>
            )}

            {!connectionError && connectionIssue === 'ambiguous' && !targetRealm && (
              <div
                id="accounting-export-realm-guidance"
                role="status"
                className="rounded-md border border-[rgb(var(--color-border-200))] p-tile text-sm text-[rgb(var(--color-text-700))]"
              >
                {t('accountingExports.createDialog.ambiguousRealm', {
                  defaultValue:
                    'Your saved default accounting organisation is shared by more than one connection. Choose a connection to continue.',
                })}
              </div>
            )}

            {!connectionError && connectionIssue === 'none_connected' && (
              <div
                id="accounting-export-realm-guidance"
                role="status"
                className="rounded-md border border-[rgb(var(--color-border-200))] p-tile text-sm text-[rgb(var(--color-text-700))]"
              >
                {liveProvider === 'xero'
                  ? t('accountingExports.createDialog.noXeroConnection', {
                      defaultValue:
                        'No Xero connection is available. Connect Xero in accounting settings to export.',
                    })
                  : t('accountingExports.createDialog.noQboConnection', {
                      defaultValue:
                        'No QuickBooks Online connection is available. Connect it in accounting settings to export.',
                    })}
              </div>
            )}

            {showRealmPicker && !connectionError && (
              <div className="space-y-label" id="accounting-export-realm-picker">
                <Label htmlFor="accounting-export-realm">
                  {t('accountingExports.createDialog.fields.realm', { defaultValue: 'Target company (realm)' })}
                </Label>
                <CustomSelect
                  id="accounting-export-realm"
                  value={targetRealm}
                  onValueChange={(value) => setTargetRealm(value)}
                  options={availableRealms.map((r) => ({
                    value: r.realmId,
                    label: r.isDefault
                      ? t('accountingExports.createDialog.defaultRealmLabel', {
                          realmId: r.realmId,
                          defaultValue: `${r.realmId} (default)`,
                        })
                      : r.realmId,
                  }))}
                />
              </div>
            )}

            <div className="grid gap-field md:grid-cols-2">
              <div className="space-y-label">
                <Label htmlFor="accounting-export-start-date">
                  {t('accountingExports.createDialog.fields.startDate', { defaultValue: 'Start date' })}
                </Label>
                <DatePicker
                  id="accounting-export-start-date"
                  label={t('accountingExports.createDialog.fields.startDate', { defaultValue: 'Start date' })}
                  clearable
                  className="w-full"
                  value={dateFromString(startDate)}
                  onChange={(date) => setStartDate(dateToString(date))}
                />
              </div>
              <div className="space-y-label">
                <Label htmlFor="accounting-export-end-date">
                  {t('accountingExports.createDialog.fields.endDate', { defaultValue: 'End date' })}
                </Label>
                <DatePicker
                  id="accounting-export-end-date"
                  label={t('accountingExports.createDialog.fields.endDate', { defaultValue: 'End date' })}
                  clearable
                  className="w-full"
                  value={dateFromString(endDate)}
                  onChange={(date) => setEndDate(dateToString(date))}
                />
              </div>
            </div>

            <div className="space-y-label">
              <Label htmlFor="accounting-export-client-search">
                {t('accountingExports.createDialog.fields.clientSearch', { defaultValue: 'Client search' })}
              </Label>
              <SearchInput
                id="accounting-export-client-search"
                placeholder={t('accountingExports.createDialog.placeholders.clientSearch', {
                  defaultValue: 'Optional client name filter',
                })}
                value={clientSearch}
                onChange={(e) => setClientSearch(e.target.value)}
                onClear={() => setClientSearch('')}
                className="w-full text-sm"
              />
            </div>

            <div className="space-y-label">
              <Label htmlFor="accounting-export-statuses">
                {t('accountingExports.createDialog.fields.invoiceStatuses', { defaultValue: 'Invoice statuses' })}
              </Label>
              <Input
                id="accounting-export-statuses"
                placeholder={t('accountingExports.createDialog.placeholders.invoiceStatuses', {
                  defaultValue: 'Comma-separated (optional), e.g. finalized,posted',
                })}
                value={invoiceStatuses}
                onChange={(e) => setInvoiceStatuses(e.target.value)}
              />
            </div>

            <div className="space-y-label">
              <Label htmlFor="accounting-export-notes">
                {t('accountingExports.createDialog.fields.notes', { defaultValue: 'Notes' })}
              </Label>
              <Input
                id="accounting-export-notes"
                placeholder={t('accountingExports.createDialog.placeholders.notes', {
                  defaultValue: 'Optional notes',
                })}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>
          </div>

        </DialogContent>
      </Dialog>

      <Dialog
        isOpen={Boolean(selectedBatchId)}
        onClose={() => {
          setSelectedBatchId(null);
          setSelectedDetail(null);
        }}
        title={t('accountingExports.detailDialog.title', { defaultValue: 'Accounting export batch' })}
        id="accounting-exports-detail"
      >
        <DialogContent>
          {detailLoading ? (
            <div className="text-sm text-muted-foreground">
              {t('accountingExports.states.loadingDetails', { defaultValue: 'Loading batch details...' })}
            </div>
          ) : !selectedBatch ? (
            <div className="text-sm text-muted-foreground">
              {t('accountingExports.states.batchNotFound', { defaultValue: 'Batch not found.' })}
            </div>
          ) : (
            <div className="space-y-block">
              <div className="grid gap-block md:grid-cols-2">
                <div>
                  <div className="text-xs text-muted-foreground">
                    {t('accountingExports.detailDialog.fields.batchId', { defaultValue: 'Batch ID' })}
                  </div>
                  <div className="font-identifier text-xs">{selectedBatch.batch_id}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">
                    {t('accountingExports.detailDialog.fields.adapter', { defaultValue: 'Adapter' })}
                  </div>
                  <div className="text-sm">{adapterLabel(selectedBatch.adapter_type)}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">
                    {t('accountingExports.detailDialog.fields.status', { defaultValue: 'Status' })}
                  </div>
                  <div className="text-sm">{getStatusLabel(selectedBatch.status)}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">
                    {t('accountingExports.detailDialog.fields.created', { defaultValue: 'Created' })}
                  </div>
                  <div className="text-sm">{formatIso(selectedBatch.created_at)}</div>
                </div>
              </div>

              <div className="grid gap-block md:grid-cols-3">
                <div>
                  <div className="text-xs text-muted-foreground">
                    {t('accountingExports.detailDialog.fields.lines', { defaultValue: 'Lines' })}
                  </div>
                  <div className="text-sm">{selectedDetail?.lines?.length ?? 0}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">
                    {t('accountingExports.detailDialog.fields.errors', { defaultValue: 'Errors' })}
                  </div>
                  <div className="text-sm">{selectedDetail?.errors?.length ?? 0}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">
                    {t('accountingExports.detailDialog.fields.delivered', { defaultValue: 'Delivered' })}
                  </div>
                  <div className="text-sm">{formatIso(selectedBatch.delivered_at)}</div>
                </div>
              </div>

              {selectedBatch.notes ? (
                <div>
                  <div className="text-xs text-muted-foreground">
                    {t('accountingExports.detailDialog.fields.notes', { defaultValue: 'Notes' })}
                  </div>
                  <div className="text-sm whitespace-pre-wrap">{selectedBatch.notes}</div>
                </div>
              ) : null}

              {(selectedDetail?.artifacts?.length ?? 0) > 0 ? (
                <section aria-label={t('accountingExports.artifacts.title', { defaultValue: 'Delivered files' })}>
                  <div className="mb-head text-xs text-muted-foreground">{t('accountingExports.artifacts.title', { defaultValue: 'Delivered files' })}</div>
                  <ul className="space-y-toolbar">
                    {selectedDetail!.artifacts!.map((artifact, index) => (
                      <li key={artifact.artifact_id} className="flex items-center justify-between gap-toolbar text-sm">
                        <span className="truncate">
                          {artifact.filename}
                          {artifact.storage_fallback ? <span className="ml-toolbar text-amber-700 dark:text-amber-300">{t('accountingExports.artifacts.storageFallback', { defaultValue: 'Stored in database backup' })}</span> : null}
                        </span>
                        <Button id={`download-export-artifact-${index + 1}`} variant="outline" onClick={() => void onDownloadArtifact(selectedBatch.batch_id, artifact.artifact_id)}>
                          {t('accountingExports.artifacts.download', { defaultValue: 'Download' })}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : selectedBatch.status === 'delivered' && ['quickbooks_csv', 'quickbooks_desktop', 'xero_csv'].includes(selectedBatch.adapter_type) ? (
                <p className="text-sm text-muted-foreground">{t('accountingExports.artifacts.unavailable', { defaultValue: 'This historical batch has no saved file artifact. It cannot be recovered without running a new export.' })}</p>
              ) : null}

              {(selectedDetail?.errors?.length ?? 0) > 0 ? (
                <div>
                  <div className="text-xs text-muted-foreground">
                    {t('accountingExports.detailDialog.errorDetails', { defaultValue: 'Error details' })}
                  </div>
                  <div className="mt-fact max-h-48 space-y-fact overflow-y-auto rounded-md border p-inset">
                    {(selectedDetail?.errors ?? []).map((error) => (
                      <div key={error.error_id} className="text-sm">
                        <div className="flex items-center gap-toolbar">
                          <span className="font-identifier text-xs text-muted-foreground">{error.code}</span>
                          <span className="text-xs text-muted-foreground">{formatIso(error.created_at)}</span>
                        </div>
                        <div className="whitespace-pre-wrap">{error.message}</div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              <DialogFooter>
                <Button
                  id="accounting-exports-detail-refresh"
                  variant="outline"
                  onClick={() => void loadBatchDetail(selectedBatch.batch_id)}
                  disabled={detailLoading}
                >
                  {t('accountingExports.actions.refresh', { defaultValue: 'Refresh' })}
                </Button>
                {isCancellable(selectedBatch.status) && (
                  <Button
                    id="accounting-exports-detail-cancel"
                    variant="destructive"
                    onClick={() => void onCancel(selectedBatch.batch_id)}
                  >
                    {t('accountingExports.actions.cancelBatch', { defaultValue: 'Cancel batch' })}
                  </Button>
                )}
                {selectedBatch.adapter_type === 'xero' &&
                  (selectedDetail?.errors ?? []).some(
                    (error) => error.resolution_state === 'open' && error.code === 'missing_tax_mapping'
                  ) && (
                  <Button id="accounting-exports-open-xero-tax-mappings" variant="outline" asChild>
                    <Link
                      href="/msp/settings/integrations?category=accounting&accounting_integration=xero&xeroMappingTab=xero-live-tax-code-mappings"
                    >
                      {t('accountingExports.actions.openXeroTaxMappings', {
                        defaultValue: 'Configure Xero tax-code mappings',
                      })}
                    </Link>
                  </Button>
                )}
                {QUICKBOOKS_FILE_ADAPTERS.includes(selectedBatch.adapter_type) &&
                  (selectedDetail?.errors ?? []).some(
                    (error) => error.resolution_state === 'open' && UNMAPPED_ERROR_CODES.has(error.code)
                  ) && (
                  <Button
                    id="accounting-exports-detail-resolve-unmapped"
                    variant="outline"
                    onClick={() => void openUnmappedPrompt(selectedBatch.batch_id, selectedBatch.adapter_type)}
                  >
                    {t('accountingExports.actions.resolveUnmapped', { defaultValue: 'Resolve unmapped items' })}
                  </Button>
                )}
                <Button
                  id="accounting-exports-detail-execute"
                  onClick={() => void onExecute(selectedBatch.batch_id, selectedBatch.adapter_type)}
                >
                  {t('accountingExports.actions.execute', { defaultValue: 'Execute' })}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <QuickBooksUnmappedItemsDialog
        isOpen={Boolean(unmappedPrompt)}
        adapterType={unmappedPrompt?.adapterType ?? ''}
        entities={unmappedPrompt?.entities ?? []}
        canManageMappings={accountingCapabilities.mappingsManage}
        saving={unmappedSaving}
        error={unmappedError}
        onCancel={() => {
          setUnmappedPrompt(null);
          setUnmappedError(null);
        }}
        onSubmit={(decisions) => void onSubmitUnmapped(decisions)}
      />
    </ListPage>
  );
}
