'use client';

import React from 'react';
import { Eye, Loader2, Plus, Trash2, X } from 'lucide-react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { ClientPicker, type PickerClientOption } from '@alga-psa/ui/components/ClientPicker';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { useClientNames } from '@alga-psa/ui/hooks/useClientNames';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  confirmEntraMappings,
  listEntraClientPortalRoles,
  listEntraMappingGroups,
  runEntraPreflight,
  type EntraClientPortalRoleOption,
  type EntraConfirmMappingInput,
  type EntraMappingGroupOption,
  type EntraMappingPartitionCriteria,
  type EntraPreflightResponse,
  type EntraProposedPreflightMappingInput,
} from '@alga-psa/integrations/actions';
import { ContactPreflightReport } from './ContactPreflightReport';
import {
  EntraMappingUnmapDialog,
  type EntraMappingLifecycleTarget,
} from './EntraMappingUnmapDialog';

export interface SharedDirectoryDraftRow {
  rowKey: string;
  mappingId: string | null;
  revision: number | null;
  clientId: string | null;
  clientName: string | null;
  groupIds: string[];
  emailDomains: string[];
  upnSuffixes: string[];
  companyNames: string[];
  departments: string[];
  deactivateExcludedContacts: boolean | null;
  clientPortalEntraProvisioningMode: 'inherit' | 'disabled' | 'built_in' | 'workflow_managed';
  clientPortalEntitlementGroupId: string | null;
  clientPortalEntitlementMembershipMode: 'direct' | 'transitive';
  clientPortalDefaultRoleName: string | null;
  clientPortalWorkflowTarget: string | null;
  clientPortalWorkflowConfig: Record<string, unknown> | null;
}

export interface SharedDirectoryTarget {
  managedTenantId: string;
  displayName: string | null;
  primaryDomain: string | null;
  initialRows: SharedDirectoryDraftRow[];
}

interface EntraSharedDirectoryEditorDialogProps {
  isOpen: boolean;
  onClose: () => void;
  directory: SharedDirectoryTarget | null;
  knownClients: readonly PickerClientOption[];
  onSaved: () => void | Promise<void>;
  onReload: () => void | Promise<void>;
  onUnmapped?: () => void | Promise<void>;
}

const INHERIT_ROLE_VALUE = '__INHERIT_WORKSPACE_ROLE__';
const NO_GROUP_VALUE = '__NO_ENTITLEMENT_GROUP__';

function normalizeDomainToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/^@+/, '');
}

function normalizeTextToken(raw: string): string {
  return raw.trim();
}

function isBroadEntitlementGroup(label: string | null | undefined): boolean {
  const normalized = String(label || '').trim().toLowerCase();
  return normalized === 'all users' || normalized.includes('all users');
}

function hasPositiveSelector(row: SharedDirectoryDraftRow): boolean {
  return row.groupIds.length > 0 || row.emailDomains.length > 0 || row.upnSuffixes.length > 0;
}

function hasAnyPartitionSelector(row: SharedDirectoryDraftRow): boolean {
  return (
    hasPositiveSelector(row) || row.companyNames.length > 0 || row.departments.length > 0
  );
}

function buildPartitionCriteria(row: SharedDirectoryDraftRow): EntraMappingPartitionCriteria | null {
  if (!hasAnyPartitionSelector(row)) {
    return null;
  }
  return {
    version: 1,
    groupIds: [...row.groupIds],
    emailDomains: [...row.emailDomains],
    upnSuffixes: [...row.upnSuffixes],
    departments: [...row.departments],
    companyNames: [...row.companyNames],
  };
}

function createEmptyDraftRow(index: number): SharedDirectoryDraftRow {
  return {
    rowKey: `draft-${index}-${Date.now()}`,
    mappingId: null,
    revision: null,
    clientId: null,
    clientName: null,
    groupIds: [],
    emailDomains: [],
    upnSuffixes: [],
    companyNames: [],
    departments: [],
    deactivateExcludedContacts: null,
    clientPortalEntraProvisioningMode: 'inherit',
    clientPortalEntitlementGroupId: null,
    clientPortalEntitlementMembershipMode: 'transitive',
    clientPortalDefaultRoleName: null,
    clientPortalWorkflowTarget: null,
    clientPortalWorkflowConfig: null,
  };
}

interface ChipListInputProps {
  idPrefix: string;
  label: string;
  hint?: string;
  placeholder: string;
  values: string[];
  normalize: (value: string) => string;
  onAdd: (value: string) => void;
  onRemove: (value: string) => void;
  addLabel: string;
  removeLabel: (value: string) => string;
}

function ChipListInput({
  idPrefix,
  label,
  hint,
  placeholder,
  values,
  normalize,
  onAdd,
  onRemove,
  addLabel,
  removeLabel,
}: ChipListInputProps): React.JSX.Element {
  const [draft, setDraft] = React.useState('');

  const commit = React.useCallback(() => {
    const normalized = normalize(draft);
    if (!normalized) return;
    onAdd(normalized);
    setDraft('');
  }, [draft, normalize, onAdd]);

  return (
    <div className="space-y-1.5">
      <Label htmlFor={`${idPrefix}-input`}>{label}</Label>
      <div className="flex items-center gap-2">
        <Input
          id={`${idPrefix}-input`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commit();
            }
          }}
          placeholder={placeholder}
          size="sm"
          containerClassName="flex-1"
        />
        <Button
          id={`${idPrefix}-add`}
          type="button"
          size="sm"
          variant="outline"
          onClick={commit}
          disabled={!normalize(draft)}
        >
          {addLabel}
        </Button>
      </div>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      {values.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {values.map((value, idx) => (
            <Badge key={`${value}-${idx}`} variant="secondary" size="sm" className="gap-1">
              <span>{value}</span>
              <Button
                id={`${idPrefix}-remove-${idx}`}
                type="button"
                variant="ghost"
                size="icon"
                aria-label={removeLabel(value)}
                onClick={() => onRemove(value)}
                className="ml-0.5 h-4 w-4 p-0 opacity-75 hover:opacity-100"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </Button>
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function EntraSharedDirectoryEditorDialog({
  isOpen,
  onClose,
  directory,
  knownClients,
  onSaved,
  onReload,
  onUnmapped,
}: EntraSharedDirectoryEditorDialogProps): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [rows, setRows] = React.useState<SharedDirectoryDraftRow[]>([]);
  const [partitionGroups, setPartitionGroups] = React.useState<EntraMappingGroupOption[]>([]);
  const [entitlementGroups, setEntitlementGroups] = React.useState<EntraMappingGroupOption[]>([]);
  const [portalRoles, setPortalRoles] = React.useState<EntraClientPortalRoleOption[]>([]);
  const [loadingMetadata, setLoadingMetadata] = React.useState(false);
  const [previewing, setPreviewing] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [reloading, setReloading] = React.useState(false);
  const [pendingUnmapTarget, setPendingUnmapTarget] =
    React.useState<EntraMappingLifecycleTarget | null>(null);
  const [previewReport, setPreviewReport] = React.useState<EntraPreflightResponse | null>(null);
  const [previewStale, setPreviewStale] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [errorCode, setErrorCode] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!isOpen) {
      setPendingUnmapTarget(null);
      return;
    }
    if (!directory) {
      return;
    }
    setRows(
      directory.initialRows.length > 0
        ? directory.initialRows.map((row) => ({
            ...row,
            groupIds: [...row.groupIds],
            emailDomains: [...row.emailDomains],
            upnSuffixes: [...row.upnSuffixes],
            companyNames: [...row.companyNames],
            departments: [...row.departments],
          }))
        : [createEmptyDraftRow(0)]
    );
    setPreviewReport(null);
    setPreviewStale(false);
    setError(null);
    setErrorCode(null);

    let cancelled = false;
    setLoadingMetadata(true);
    void Promise.all([
      listEntraMappingGroups({
        managedTenantId: directory.managedTenantId,
        scope: 'partition',
      }),
      listEntraMappingGroups({
        managedTenantId: directory.managedTenantId,
        scope: 'entitlement',
      }),
      listEntraClientPortalRoles(),
    ])
      .then(([partitionRes, entitlementRes, rolesRes]) => {
        if (cancelled) return;
        setPartitionGroups(
          !('error' in partitionRes) && Array.isArray(partitionRes.data?.groups)
            ? partitionRes.data.groups
            : []
        );
        setEntitlementGroups(
          !('error' in entitlementRes) && Array.isArray(entitlementRes.data?.groups)
            ? entitlementRes.data.groups
            : []
        );
        setPortalRoles(
          !('error' in rolesRes) && Array.isArray(rolesRes.data?.roles)
            ? rolesRes.data.roles
            : []
        );
      })
      .finally(() => {
        if (!cancelled) setLoadingMetadata(false);
      });

    return () => {
      cancelled = true;
    };
  }, [directory, isOpen]);

  const partitionGroupById = React.useMemo(() => {
    const map = new Map<string, EntraMappingGroupOption>();
    for (const group of partitionGroups) {
      map.set(group.id, group);
      map.set(group.id.toLowerCase(), group);
    }
    return map;
  }, [partitionGroups]);

  const entitlementGroupById = React.useMemo(() => {
    const map = new Map<string, EntraMappingGroupOption>();
    for (const group of entitlementGroups) {
      map.set(group.id, group);
      map.set(group.id.toLowerCase(), group);
    }
    return map;
  }, [entitlementGroups]);

  const selectedRowClientIds = React.useMemo(
    () =>
      isOpen
        ? rows
            .map((row) => row.clientId)
            .filter((clientId): clientId is string => Boolean(clientId))
        : [],
    [isOpen, rows]
  );

  const { clients: resolvedClients } = useClientNames(
    selectedRowClientIds,
    searchClientsForPicker,
    knownClients
  );

  const clientNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const client of knownClients) {
      if (client.client_id && client.client_name) {
        map.set(client.client_id, client.client_name);
      }
    }
    for (const client of Object.values(resolvedClients)) {
      if (client.client_id && client.client_name) {
        map.set(client.client_id, client.client_name);
      }
    }
    for (const row of rows) {
      if (row.clientId && row.clientName && !map.has(row.clientId)) {
        map.set(row.clientId, row.clientName);
      }
    }
    return map;
  }, [knownClients, resolvedClients, rows]);

  const groupKindLabel = React.useCallback(
    (kind?: EntraMappingGroupOption['kind']): string => {
      if (kind === 'microsoft365') {
        return t('integrations.entra.sharedDirectory.groupKinds.microsoft365');
      }
      if (kind === 'security_microsoft365') {
        return t('integrations.entra.sharedDirectory.groupKinds.securityMicrosoft365');
      }
      return t('integrations.entra.sharedDirectory.groupKinds.security');
    },
    [t]
  );

  const updateRow = React.useCallback(
    (rowKey: string, updater: (row: SharedDirectoryDraftRow) => SharedDirectoryDraftRow) => {
      setRows((current) => current.map((row) => (row.rowKey === rowKey ? updater(row) : row)));
      setPreviewStale(true);
      setError(null);
      setErrorCode(null);
    },
    []
  );

  const handleAddClientRow = React.useCallback(() => {
    setRows((current) => [...current, createEmptyDraftRow(current.length)]);
    setPreviewStale(true);
    setError(null);
  }, []);

  const handleReloadLatest = React.useCallback(async () => {
    setReloading(true);
    try {
      await onReload();
      setPreviewReport(null);
      setPreviewStale(false);
      setError(null);
      setErrorCode(null);
    } finally {
      setReloading(false);
    }
  }, [onReload]);

  const handleRemoveRow = React.useCallback(
    (row: SharedDirectoryDraftRow) => {
      if (!row.mappingId) {
        setRows((current) => current.filter((item) => item.rowKey !== row.rowKey));
        setPreviewStale(true);
        setError(null);
        return;
      }
      if (!directory || !row.clientId) return;
      setPendingUnmapTarget({
        mappingId: row.mappingId,
        managedTenantId: directory.managedTenantId,
        clientId: row.clientId,
        clientName: clientNameById.get(row.clientId) || row.clientName || null,
        displayName: directory.displayName,
        primaryDomain: directory.primaryDomain,
        revision: row.revision ?? undefined,
      });
    },
    [clientNameById, directory]
  );

  const validateRows = React.useCallback((): string | null => {
    if (rows.length === 0) {
      return t('integrations.entra.sharedDirectory.errors.atLeastOneClient');
    }
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row.clientId) {
        return t('integrations.entra.sharedDirectory.errors.missingClient');
      }
      if (seen.has(row.clientId)) {
        const dupName =
          clientNameById.get(row.clientId) ||
          row.clientName ||
          t('integrations.entra.tenantMapping.picker.unknownClient');
        return t('integrations.entra.sharedDirectory.errors.duplicateClient', {
          client: dupName,
        });
      }
      seen.add(row.clientId);
      if (rows.length >= 2 && !hasPositiveSelector(row)) {
        const label =
          clientNameById.get(row.clientId) ||
          row.clientName ||
          t('integrations.entra.tenantMapping.picker.unknownClient');
        return t('integrations.entra.sharedDirectory.errors.missingPositiveSelector', {
          client: label,
        });
      }
    }
    return null;
  }, [clientNameById, rows, t]);

  const handlePreview = React.useCallback(async () => {
    if (!directory) return;
    const validationError = validateRows();
    if (validationError) {
      setError(validationError);
      return;
    }

    setPreviewing(true);
    setError(null);
    setErrorCode(null);
    try {
      const proposedMappings: EntraProposedPreflightMappingInput[] = rows.map((row) => ({
        mappingId: row.mappingId,
        clientId: row.clientId!,
        partitionCriteria: buildPartitionCriteria(row),
        deactivateExcludedContacts: row.deactivateExcludedContacts,
        clientPortalEntraProvisioningMode: row.clientPortalEntraProvisioningMode,
        clientPortalEntitlementGroupId: row.clientPortalEntitlementGroupId,
        clientPortalEntitlementMembershipMode: row.clientPortalEntitlementMembershipMode,
        clientPortalDefaultRoleName: row.clientPortalDefaultRoleName?.trim() || null,
        clientPortalWorkflowTarget: row.clientPortalWorkflowTarget?.trim() || null,
        clientPortalWorkflowConfig: row.clientPortalWorkflowConfig,
      }));

      const result = await runEntraPreflight({
        managedTenantId: directory.managedTenantId,
        proposedMappings,
      });

      if ('error' in result) {
        setError(result.error || t('integrations.entra.pilot.errors.preflightFailed'));
        setErrorCode('code' in result ? (result.code ?? null) : null);
        return;
      }

      setPreviewReport(result.data ?? null);
      setPreviewStale(false);
    } finally {
      setPreviewing(false);
    }
  }, [directory, rows, t, validateRows]);

  const handleSave = React.useCallback(async () => {
    if (!directory) return;
    const validationError = validateRows();
    if (validationError) {
      setError(validationError);
      return;
    }

    setSaving(true);
    setError(null);
    setErrorCode(null);
    try {
      const payload: EntraConfirmMappingInput[] = rows.map((row) => ({
        ...(row.mappingId ? { mappingId: row.mappingId } : {}),
        ...(row.revision !== null ? { expectedRevision: row.revision } : {}),
        managedTenantId: directory.managedTenantId,
        clientId: row.clientId!,
        mappingState: 'mapped',
        partitionCriteria: buildPartitionCriteria(row),
        deactivateExcludedContacts: row.deactivateExcludedContacts,
        clientPortalEntraProvisioningMode: row.clientPortalEntraProvisioningMode,
        clientPortalEntitlementGroupId: row.clientPortalEntitlementGroupId,
        clientPortalEntitlementMembershipMode: row.clientPortalEntitlementMembershipMode,
        clientPortalDefaultRoleName: row.clientPortalDefaultRoleName?.trim() || null,
        clientPortalWorkflowTarget:
          row.clientPortalEntraProvisioningMode === 'workflow_managed'
            ? row.clientPortalWorkflowTarget?.trim() || null
            : row.clientPortalWorkflowTarget,
        clientPortalWorkflowConfig: row.clientPortalWorkflowConfig,
      }));

      const result = await confirmEntraMappings({ mappings: payload });
      if ('error' in result) {
        setError(result.error || t('integrations.entra.tenantMapping.errors.confirmFailed'));
        setErrorCode('code' in result ? (result.code ?? null) : null);
        return;
      }

      await onSaved();
      onClose();
    } finally {
      setSaving(false);
    }
  }, [directory, onClose, onSaved, rows, t, validateRows]);

  const directoryDisplay =
    directory?.displayName?.trim() ||
    directory?.primaryDomain?.trim() ||
    t('integrations.entra.sharedDirectory.unnamedDirectory');

  const isMultiClient = rows.length >= 2;

  const deactivateOptions: SelectOption[] = React.useMemo(
    () => [
      {
        value: 'inherit',
        label: t('integrations.entra.sharedDirectory.exclusionPolicy.inherit'),
      },
      {
        value: 'deactivate',
        label: t('integrations.entra.sharedDirectory.exclusionPolicy.deactivate'),
      },
      {
        value: 'keep_active',
        label: t('integrations.entra.sharedDirectory.exclusionPolicy.keepActive'),
      },
    ],
    [t]
  );

  const provisioningModeOptions: SelectOption[] = React.useMemo(
    () => [
      { value: 'inherit', label: t('integrations.entra.tenantMapping.portal.modeInherit') },
      { value: 'disabled', label: t('integrations.entra.tenantMapping.portal.modeDisabled') },
      { value: 'built_in', label: t('integrations.entra.tenantMapping.portal.modeBuiltIn') },
      {
        value: 'workflow_managed',
        label: t('integrations.entra.tenantMapping.portal.modeWorkflowManaged'),
      },
    ],
    [t]
  );

  const membershipModeOptions: SelectOption[] = React.useMemo(
    () => [
      {
        value: 'transitive',
        label: t('integrations.entra.sharedDirectory.portal.membershipTransitive'),
      },
      {
        value: 'direct',
        label: t('integrations.entra.sharedDirectory.portal.membershipDirect'),
      },
    ],
    [t]
  );

  const footer = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button
        id="entra-shared-editor-add-client"
        type="button"
        variant="outline"
        size="sm"
        onClick={handleAddClientRow}
        disabled={saving || previewing || reloading}
        className="gap-1.5"
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        {t('integrations.entra.sharedDirectory.actions.addClient')}
      </Button>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          id="entra-shared-editor-cancel"
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClose}
          disabled={saving || reloading}
        >
          {t('integrations.entra.settings.actions.cancel')}
        </Button>
        {errorCode === 'STALE_REVISION' || errorCode === 'REVISION_CONFLICT' ? (
          <Button
            id="entra-shared-editor-reload"
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleReloadLatest()}
            disabled={saving || previewing || reloading}
          >
            {t('integrations.entra.sharedDirectory.actions.reloadLatest')}
          </Button>
        ) : null}
        <Button
          id="entra-shared-editor-preview"
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void handlePreview()}
          disabled={saving || previewing || reloading || rows.length === 0}
          className="gap-1.5"
        >
          {previewing ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Eye className="h-4 w-4" aria-hidden="true" />
          )}
          {previewing
            ? t('integrations.entra.sharedDirectory.actions.previewing')
            : t('integrations.entra.sharedDirectory.actions.previewChanges')}
        </Button>
        <Button
          id="entra-shared-editor-save"
          type="button"
          size="sm"
          onClick={() => void handleSave()}
          disabled={saving || previewing || reloading || rows.length === 0}
        >
          {saving
            ? t('common:actions.saving')
            : t('integrations.entra.sharedDirectory.actions.saveDirectoryMappings')}
        </Button>
      </div>
    </div>
  );

  return (
    <Dialog
      id="entra-shared-directory-editor-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('integrations.entra.sharedDirectory.editorTitle', {
        directory: directoryDisplay,
      })}
      className="max-w-4xl"
      footer={footer}
    >
      <DialogContent>
        <div className="mt-2 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3 text-sm">
            <div className="min-w-0">
              <p className="font-semibold text-[rgb(var(--color-text-700))]">{directoryDisplay}</p>
              {directory?.displayName && directory?.primaryDomain ? (
                <p className="text-xs text-muted-foreground">{directory.primaryDomain}</p>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {loadingMetadata ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  {t('integrations.entra.tenantMapping.portal.groupLoading')}
                </span>
              ) : null}
              <Badge variant="secondary" size="sm">
                {t('integrations.entra.sharedDirectory.clientCountBadge', { count: rows.length })}
              </Badge>
            </div>
          </div>

          {isMultiClient ? (
            <div
              id="entra-shared-editor-multi-rule-hint"
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3 text-xs text-muted-foreground"
            >
              {t('integrations.entra.sharedDirectory.multiClientRuleHint')}
            </div>
          ) : null}

          {error ? (
            <p className="text-sm text-destructive" id="entra-shared-editor-error">
              {error}
            </p>
          ) : null}

          <div className="space-y-4" id="entra-shared-editor-rows">
            {rows.map((row, index) => {
              const otherSelectedClientIds = new Set(
                rows
                  .filter((other) => other.rowKey !== row.rowKey && Boolean(other.clientId))
                  .map((other) => other.clientId!)
              );

              const availablePartitionGroupOptions: SelectOption[] = partitionGroups
                .filter(
                  (group) =>
                    !row.groupIds.some(
                      (selected) => selected.toLowerCase() === group.id.toLowerCase()
                    )
                )
                .map((group) => ({
                  value: group.id,
                  label: `${group.displayName || t('integrations.entra.sharedDirectory.unnamedGroup')} (${groupKindLabel(group.kind)})`,
                }));

              const entitlementGroupOptions: SelectOption[] = [
                {
                  value: NO_GROUP_VALUE,
                  label: t('integrations.entra.tenantMapping.portal.noGroupSelected'),
                },
                ...entitlementGroups.map((group) => ({
                  value: group.id,
                  label:
                    group.displayName || t('integrations.entra.sharedDirectory.unnamedGroup'),
                })),
              ];
              if (
                row.clientPortalEntitlementGroupId &&
                !entitlementGroups.some(
                  (g) => g.id.toLowerCase() === row.clientPortalEntitlementGroupId!.toLowerCase()
                )
              ) {
                entitlementGroupOptions.push({
                  value: row.clientPortalEntitlementGroupId,
                  label: loadingMetadata
                    ? t('integrations.entra.tenantMapping.portal.groupLoading')
                    : t('integrations.entra.tenantMapping.portal.selectedGroupUnresolved'),
                });
              }

              const selectedEntitlementGroupLabel = row.clientPortalEntitlementGroupId
                ? entitlementGroupById.get(row.clientPortalEntitlementGroupId.toLowerCase())
                    ?.displayName ?? null
                : null;

              const roleOptions: SelectOption[] = [
                {
                  value: INHERIT_ROLE_VALUE,
                  label: t('integrations.entra.tenantMapping.portal.defaultRolePlaceholder'),
                },
                ...portalRoles.map((role) => ({
                  value: role.roleName,
                  label: role.roleName,
                })),
              ];
              if (
                row.clientPortalDefaultRoleName &&
                !portalRoles.some(
                  (r) =>
                    r.roleName.toLowerCase() === row.clientPortalDefaultRoleName!.toLowerCase()
                )
              ) {
                roleOptions.push({
                  value: row.clientPortalDefaultRoleName,
                  label: row.clientPortalDefaultRoleName,
                });
              }

              const deactivateValue =
                row.deactivateExcludedContacts === true
                  ? 'deactivate'
                  : row.deactivateExcludedContacts === false
                    ? 'keep_active'
                    : 'inherit';

              const rowHeading =
                (row.clientId ? clientNameById.get(row.clientId) : null) ||
                row.clientName ||
                t('integrations.entra.sharedDirectory.clientRowHeading', {
                  number: index + 1,
                });

              const missingPositive = isMultiClient && !hasPositiveSelector(row);

              return (
                <Card
                  key={row.rowKey}
                  id={`entra-shared-row-card-${row.rowKey}`}
                  className="border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]"
                >
                  <CardHeader className="pb-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <CardTitle className="text-base">{rowHeading}</CardTitle>
                        <Badge variant={row.mappingId ? 'secondary' : 'outline'} size="sm">
                          {row.mappingId
                            ? t('integrations.entra.sharedDirectory.badges.saved')
                            : t('integrations.entra.sharedDirectory.badges.draft')}
                        </Badge>
                        {missingPositive ? (
                          <Badge variant="warning" size="sm">
                            {t('integrations.entra.sharedDirectory.badges.selectorRequired')}
                          </Badge>
                        ) : null}
                      </div>
                      <Button
                        id={`entra-shared-row-remove-${row.rowKey}`}
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => handleRemoveRow(row)}
                        disabled={
                          saving || previewing || reloading || (rows.length === 1 && !row.mappingId)
                        }
                        className="gap-1 text-destructive"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        {row.mappingId
                          ? t('integrations.entra.sharedDirectory.actions.unmapClient')
                          : t('integrations.entra.sharedDirectory.actions.removeDraft')}
                      </Button>
                    </div>
                  </CardHeader>

                  <CardContent className="space-y-4">
                    <div className="grid gap-4 md:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor={`entra-shared-row-client-${row.rowKey}`}>
                          {t('integrations.entra.tenantMapping.columns.selectClient')}
                        </Label>
                        <ClientPicker
                          id={`entra-shared-row-client-${row.rowKey}`}
                          searchClients={searchClientsForPicker}
                          knownClients={knownClients}
                          selectedClientId={row.clientId}
                          disabled={Boolean(row.mappingId)}
                          disabledClientIds={otherSelectedClientIds}
                          disabledTooltip={t(
                            'integrations.entra.sharedDirectory.remap.errors.alreadyMappedSibling'
                          )}
                          onSelect={(val) =>
                            updateRow(row.rowKey, (current) => ({
                              ...current,
                              clientId: val || null,
                              clientName: val
                                ? clientNameById.get(val) ??
                                  (val === current.clientId ? current.clientName : null)
                                : null,
                            }))
                          }
                          filterState="active"
                          onFilterStateChange={() => {}}
                          clientTypeFilter="all"
                          onClientTypeFilterChange={() => {}}
                          triggerButtonClassName="h-9 w-full bg-[rgb(var(--color-background))] font-normal"
                          placeholder={t('integrations.entra.tenantMapping.picker.placeholder')}
                          modal={true}
                          fitContent={false}
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor={`entra-shared-row-deactivate-excluded-${row.rowKey}`}>
                          {t('integrations.entra.sharedDirectory.exclusionPolicy.label')}
                        </Label>
                        <CustomSelect
                          id={`entra-shared-row-deactivate-excluded-${row.rowKey}`}
                          options={deactivateOptions}
                          value={deactivateValue}
                          onValueChange={(next) =>
                            updateRow(row.rowKey, (current) => ({
                              ...current,
                              deactivateExcludedContacts:
                                next === 'deactivate'
                                  ? true
                                  : next === 'keep_active'
                                    ? false
                                    : null,
                            }))
                          }
                          showPlaceholderInDropdown={false}
                        />
                      </div>
                    </div>

                    {/* Positive selectors */}
                    <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-3">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {t('integrations.entra.sharedDirectory.sections.positiveSelectors')}
                      </p>

                      <div className="space-y-1.5">
                        <Label htmlFor={`entra-shared-row-add-group-${row.rowKey}`}>
                          {t('integrations.entra.sharedDirectory.fields.groupsLabel')}
                        </Label>
                        <CustomSelect
                          id={`entra-shared-row-add-group-${row.rowKey}`}
                          options={availablePartitionGroupOptions}
                          value=""
                          onValueChange={(groupId) => {
                            if (!groupId) return;
                            updateRow(row.rowKey, (current) =>
                              current.groupIds.some(
                                (id) => id.toLowerCase() === groupId.toLowerCase()
                              )
                                ? current
                                : { ...current, groupIds: [...current.groupIds, groupId] }
                            );
                          }}
                          placeholder={
                            loadingMetadata
                              ? t('integrations.entra.tenantMapping.portal.groupLoading')
                              : t('integrations.entra.sharedDirectory.fields.groupsPlaceholder')
                          }
                          disabled={loadingMetadata || availablePartitionGroupOptions.length === 0}
                        />
                        {row.groupIds.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {row.groupIds.map((groupId, groupIdx) => {
                              const resolved = partitionGroupById.get(groupId.toLowerCase());
                              const label =
                                resolved?.displayName ||
                                (loadingMetadata
                                  ? t('integrations.entra.tenantMapping.portal.groupLoading')
                                  : t(
                                      'integrations.entra.tenantMapping.portal.selectedGroupUnresolved'
                                    ));
                              return (
                                <Badge
                                  key={`${groupId}-${groupIdx}`}
                                  variant="secondary"
                                  size="sm"
                                  className="gap-1"
                                >
                                  <span>{label}</span>
                                  {resolved?.kind ? (
                                    <span className="text-[10px] opacity-75">
                                      · {groupKindLabel(resolved.kind)}
                                    </span>
                                  ) : null}
                                  <Button
                                    id={`entra-shared-row-group-remove-${row.rowKey}-${groupIdx}`}
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    aria-label={t(
                                      'integrations.entra.sharedDirectory.actions.removeValue',
                                      { value: label }
                                    )}
                                    onClick={() =>
                                      updateRow(row.rowKey, (current) => ({
                                        ...current,
                                        groupIds: current.groupIds.filter((id) => id !== groupId),
                                      }))
                                    }
                                    className="ml-0.5 h-4 w-4 p-0 opacity-75 hover:opacity-100"
                                  >
                                    <X className="h-3 w-3" aria-hidden="true" />
                                  </Button>
                                </Badge>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>

                      <div className="grid gap-3 md:grid-cols-2">
                        <ChipListInput
                          idPrefix={`entra-shared-row-email-domain-${row.rowKey}`}
                          label={t('integrations.entra.sharedDirectory.fields.emailDomainsLabel')}
                          hint={t('integrations.entra.sharedDirectory.fields.emailDomainsHint')}
                          placeholder="acme.com"
                          values={row.emailDomains}
                          normalize={normalizeDomainToken}
                          onAdd={(domain) =>
                            updateRow(row.rowKey, (current) =>
                              current.emailDomains.includes(domain)
                                ? current
                                : { ...current, emailDomains: [...current.emailDomains, domain] }
                            )
                          }
                          onRemove={(domain) =>
                            updateRow(row.rowKey, (current) => ({
                              ...current,
                              emailDomains: current.emailDomains.filter((item) => item !== domain),
                            }))
                          }
                          addLabel={t('integrations.entra.sharedDirectory.actions.add')}
                          removeLabel={(val) =>
                            t('integrations.entra.sharedDirectory.actions.removeValue', {
                              value: val,
                            })
                          }
                        />

                        <ChipListInput
                          idPrefix={`entra-shared-row-upn-suffix-${row.rowKey}`}
                          label={t('integrations.entra.sharedDirectory.fields.upnSuffixesLabel')}
                          hint={t('integrations.entra.sharedDirectory.fields.upnSuffixesHint')}
                          placeholder="corp.acme.com"
                          values={row.upnSuffixes}
                          normalize={normalizeDomainToken}
                          onAdd={(suffix) =>
                            updateRow(row.rowKey, (current) =>
                              current.upnSuffixes.includes(suffix)
                                ? current
                                : { ...current, upnSuffixes: [...current.upnSuffixes, suffix] }
                            )
                          }
                          onRemove={(suffix) =>
                            updateRow(row.rowKey, (current) => ({
                              ...current,
                              upnSuffixes: current.upnSuffixes.filter((item) => item !== suffix),
                            }))
                          }
                          addLabel={t('integrations.entra.sharedDirectory.actions.add')}
                          removeLabel={(val) =>
                            t('integrations.entra.sharedDirectory.actions.removeValue', {
                              value: val,
                            })
                          }
                        />
                      </div>
                    </div>

                    {/* Optional narrowing selectors */}
                    <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-3">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {t('integrations.entra.sharedDirectory.sections.narrowingSelectors')}
                      </p>
                      <div className="grid gap-3 md:grid-cols-2">
                        <ChipListInput
                          idPrefix={`entra-shared-row-company-${row.rowKey}`}
                          label={t('integrations.entra.sharedDirectory.fields.companyNamesLabel')}
                          placeholder={t(
                            'integrations.entra.sharedDirectory.fields.companyNamesPlaceholder'
                          )}
                          values={row.companyNames}
                          normalize={normalizeTextToken}
                          onAdd={(company) =>
                            updateRow(row.rowKey, (current) =>
                              current.companyNames.some(
                                (item) => item.toLowerCase() === company.toLowerCase()
                              )
                                ? current
                                : { ...current, companyNames: [...current.companyNames, company] }
                            )
                          }
                          onRemove={(company) =>
                            updateRow(row.rowKey, (current) => ({
                              ...current,
                              companyNames: current.companyNames.filter((item) => item !== company),
                            }))
                          }
                          addLabel={t('integrations.entra.sharedDirectory.actions.add')}
                          removeLabel={(val) =>
                            t('integrations.entra.sharedDirectory.actions.removeValue', {
                              value: val,
                            })
                          }
                        />

                        <ChipListInput
                          idPrefix={`entra-shared-row-department-${row.rowKey}`}
                          label={t('integrations.entra.sharedDirectory.fields.departmentsLabel')}
                          placeholder={t(
                            'integrations.entra.sharedDirectory.fields.departmentsPlaceholder'
                          )}
                          values={row.departments}
                          normalize={normalizeTextToken}
                          onAdd={(dept) =>
                            updateRow(row.rowKey, (current) =>
                              current.departments.some(
                                (item) => item.toLowerCase() === dept.toLowerCase()
                              )
                                ? current
                                : { ...current, departments: [...current.departments, dept] }
                            )
                          }
                          onRemove={(dept) =>
                            updateRow(row.rowKey, (current) => ({
                              ...current,
                              departments: current.departments.filter((item) => item !== dept),
                            }))
                          }
                          addLabel={t('integrations.entra.sharedDirectory.actions.add')}
                          removeLabel={(val) =>
                            t('integrations.entra.sharedDirectory.actions.removeValue', {
                              value: val,
                            })
                          }
                        />
                      </div>
                    </div>

                    {/* Client portal policy */}
                    <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-3">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {t('integrations.entra.sharedDirectory.sections.portalPolicy')}
                      </p>

                      <div className="grid gap-3 md:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor={`entra-shared-row-portal-mode-${row.rowKey}`}>
                            {t(
                              'integrations.entra.tenantMapping.columns.provisioningModeOverride'
                            )}
                          </Label>
                          <CustomSelect
                            id={`entra-shared-row-portal-mode-${row.rowKey}`}
                            options={provisioningModeOptions}
                            value={row.clientPortalEntraProvisioningMode}
                            onValueChange={(next) =>
                              updateRow(row.rowKey, (current) => ({
                                ...current,
                                clientPortalEntraProvisioningMode:
                                  next as SharedDirectoryDraftRow['clientPortalEntraProvisioningMode'],
                              }))
                            }
                            showPlaceholderInDropdown={false}
                          />
                        </div>

                        <div className="space-y-1.5">
                          <Label htmlFor={`entra-shared-row-portal-group-${row.rowKey}`}>
                            {t('integrations.entra.tenantMapping.columns.portalAccessGroup')}
                          </Label>
                          <CustomSelect
                            id={`entra-shared-row-portal-group-${row.rowKey}`}
                            options={entitlementGroupOptions}
                            value={row.clientPortalEntitlementGroupId || NO_GROUP_VALUE}
                            onValueChange={(next) =>
                              updateRow(row.rowKey, (current) => ({
                                ...current,
                                clientPortalEntitlementGroupId:
                                  next === NO_GROUP_VALUE ? null : next,
                              }))
                            }
                            showPlaceholderInDropdown={false}
                            disabled={loadingMetadata}
                          />
                          {isBroadEntitlementGroup(selectedEntitlementGroupLabel) ? (
                            <p className="text-xs text-[rgb(var(--badge-warning-text))]">
                              {t('integrations.entra.tenantMapping.portal.broadGroupWarning')}
                            </p>
                          ) : null}
                        </div>

                        <div className="space-y-1.5">
                          <Label htmlFor={`entra-shared-row-portal-membership-${row.rowKey}`}>
                            {t('integrations.entra.sharedDirectory.portal.membershipModeLabel')}
                          </Label>
                          <CustomSelect
                            id={`entra-shared-row-portal-membership-${row.rowKey}`}
                            options={membershipModeOptions}
                            value={row.clientPortalEntitlementMembershipMode}
                            onValueChange={(next) =>
                              updateRow(row.rowKey, (current) => ({
                                ...current,
                                clientPortalEntitlementMembershipMode:
                                  next === 'direct' ? 'direct' : 'transitive',
                              }))
                            }
                            showPlaceholderInDropdown={false}
                          />
                        </div>

                        <div className="space-y-1.5">
                          <Label htmlFor={`entra-shared-row-portal-role-${row.rowKey}`}>
                            {t('integrations.entra.tenantMapping.columns.defaultRole')}
                          </Label>
                          {portalRoles.length > 0 ? (
                            <CustomSelect
                              id={`entra-shared-row-portal-role-${row.rowKey}`}
                              options={roleOptions}
                              value={row.clientPortalDefaultRoleName || INHERIT_ROLE_VALUE}
                              onValueChange={(next) =>
                                updateRow(row.rowKey, (current) => ({
                                  ...current,
                                  clientPortalDefaultRoleName:
                                    next === INHERIT_ROLE_VALUE ? null : next,
                                }))
                              }
                              showPlaceholderInDropdown={false}
                            />
                          ) : (
                            <Input
                              id={`entra-shared-row-portal-role-${row.rowKey}`}
                              value={row.clientPortalDefaultRoleName || ''}
                              onChange={(event) =>
                                updateRow(row.rowKey, (current) => ({
                                  ...current,
                                  clientPortalDefaultRoleName: event.target.value || null,
                                }))
                              }
                              placeholder={t(
                                'integrations.entra.tenantMapping.portal.defaultRolePlaceholder'
                              )}
                              size="sm"
                            />
                          )}
                        </div>
                      </div>

                      {row.clientPortalEntraProvisioningMode === 'workflow_managed' ? (
                        <div className="space-y-1.5">
                          <Label htmlFor={`entra-shared-row-portal-workflow-${row.rowKey}`}>
                            {t('integrations.entra.sharedDirectory.portal.workflowTargetLabel')}
                          </Label>
                          <Input
                            id={`entra-shared-row-portal-workflow-${row.rowKey}`}
                            value={row.clientPortalWorkflowTarget || ''}
                            onChange={(event) =>
                              updateRow(row.rowKey, (current) => ({
                                ...current,
                                clientPortalWorkflowTarget: event.target.value || null,
                              }))
                            }
                            placeholder={t(
                              'integrations.entra.sharedDirectory.portal.workflowTargetPlaceholder'
                            )}
                            size="sm"
                          />
                        </div>
                      ) : null}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>

          {previewReport ? (
            <div className="space-y-2 pt-2" id="entra-shared-editor-preview-report">
              {previewStale ? (
                <p
                  id="entra-shared-editor-preview-stale"
                  className="text-xs text-[rgb(var(--badge-warning-text))]"
                >
                  {t('integrations.entra.sharedDirectory.previewStaleNotice')}
                </p>
              ) : null}
              <ContactPreflightReport
                report={previewReport}
                onRecheck={() => void handlePreview()}
                rechecking={previewing}
              />
            </div>
          ) : null}
        </div>
      </DialogContent>

      <EntraMappingUnmapDialog
        isOpen={pendingUnmapTarget !== null}
        onClose={() => setPendingUnmapTarget(null)}
        mapping={pendingUnmapTarget}
        onCompleted={async () => {
          setPendingUnmapTarget(null);
          setPreviewReport(null);
          setPreviewStale(false);
          setError(null);
          setErrorCode(null);
          if (onUnmapped) {
            await onUnmapped();
          } else {
            await onReload();
          }
        }}
      />
    </Dialog>
  );
}
