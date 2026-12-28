'use client';

import React from 'react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getEntraConfirmedMappings,
  runEntraPreflight,
  startEntraSync,
  type EntraConfirmedMapping,
  type EntraFieldSyncConfig,
  type EntraPreflightResponse,
} from '@alga-psa/integrations/actions';
import { ContactPreflightReport } from './ContactPreflightReport';
import { FieldSyncRules } from './FieldSyncRules';
import { wasEntraSyncAccepted } from './syncStart';

interface PilotSyncControlProps {
  onRunDiagnostics?: () => void;
  /** Called after a pilot sync starts, so the surrounding surface can refresh. */
  onPilotStarted?: () => void | Promise<void>;
  /** Includes resolved mappings and approved create-new decisions. */
  approvedMappingCount?: number;
  /**
   * When supplied, the overwrite rules are settable here and the preview runs
   * with them as edited — "turn one on and see what changes" is the question
   * this step exists to answer.
   */
  fieldSyncConfig?: EntraFieldSyncConfig;
  onFieldSyncConfigChange?: (config: EntraFieldSyncConfig) => void;
  onFieldSyncSaved?: () => void | Promise<void>;
}

function mappingSelectionKey(mapping: EntraConfirmedMapping): string {
  return mapping.mappingId || `${mapping.managedTenantId}::${mapping.clientId}`;
}

function mappingLabel(mapping: EntraConfirmedMapping, unnamedFallback: string): string {
  return mapping.clientName || mapping.displayName || mapping.primaryDomain || unnamedFallback;
}

/**
 * Preview one client (or shared directory grouped by client), sync that one
 * client, and only then offer the rest.
 *
 * Supports multiple sibling client mappings sharing a single managed directory
 * without select-value collisions while keeping single-client behavior intact.
 */
export function PilotSyncControl({
  onRunDiagnostics,
  onPilotStarted,
  approvedMappingCount = 0,
  fieldSyncConfig,
  onFieldSyncConfigChange,
  onFieldSyncSaved,
}: PilotSyncControlProps): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const { t: tAdmin } = useTranslation('msp/admin');
  const [mappings, setMappings] = React.useState<EntraConfirmedMapping[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [selectedMappingKey, setSelectedMappingKey] = React.useState<string>('');
  const [preflight, setPreflight] = React.useState<EntraPreflightResponse | null>(null);
  const [preflightBusy, setPreflightBusy] = React.useState(false);
  const [pilotBusy, setPilotBusy] = React.useState(false);
  const [remainingBusy, setRemainingBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [preflightError, setPreflightError] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const unnamedClientFallback = t('integrations.entra.pilot.unnamedClient');

  const loadMappings = React.useCallback(async () => {
    setLoading(true);
    try {
      const result = await getEntraConfirmedMappings();
      if ('error' in result) {
        setError(result.error || t('integrations.entra.pilot.errors.loadMappings'));
        return;
      }
      const rows = result.data?.mappings || [];
      setMappings(rows);
      setSelectedMappingKey((current) => {
        if (current && rows.some((row) => mappingSelectionKey(row) === current)) {
          return current;
        }
        return rows[0] ? mappingSelectionKey(rows[0]) : '';
      });
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => {
    void loadMappings();
  }, [loadMappings]);

  const siblingCountByManagedTenant = React.useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of mappings) {
      counts.set(row.managedTenantId, (counts.get(row.managedTenantId) ?? 0) + 1);
    }
    return counts;
  }, [mappings]);

  const selected =
    mappings.find((row) => mappingSelectionKey(row) === selectedMappingKey) || null;
  const selectedIsSharedDirectory = Boolean(
    selected && (siblingCountByManagedTenant.get(selected.managedTenantId) ?? 0) > 1
  );

  // "Completed" means a real run finished for that client — a started run is a
  // promise, not evidence.
  const pilotCompleted = mappings.some((row) => row.lastRunStatus === 'completed');
  const remainingCount = mappings.filter((row) => row.lastRunStatus !== 'completed').length;

  const handlePreflight = React.useCallback(async () => {
    if (!selected) return;
    setPreflightBusy(true);
    setPreflightError(null);
    setError(null);
    setMessage(null);
    try {
      const isShared = (siblingCountByManagedTenant.get(selected.managedTenantId) ?? 0) > 1;
      const result = await runEntraPreflight({
        managedTenantId: selected.managedTenantId,
        ...(isShared && selected.clientId ? { clientId: selected.clientId } : {}),
        ...(fieldSyncConfig ? { fieldSyncConfig } : {}),
      });
      if ('error' in result) {
        setPreflight(null);
        // The route sends a nonempty generic fallback. Localize it here and
        // keep the specific operator guidance returned for known failures.
        setPreflightError(
          result.error && result.error !== 'Entra preflight failed.'
            ? result.error
            : t('integrations.entra.pilot.errors.preflightFailed')
        );
        return;
      }
      setPreflight(result.data || null);
    } catch {
      setPreflight(null);
      setPreflightError(t('integrations.entra.pilot.errors.preflightFailed'));
    } finally {
      setPreflightBusy(false);
    }
  }, [fieldSyncConfig, selected, siblingCountByManagedTenant, t]);

  const handlePilotSync = React.useCallback(async () => {
    if (!selected) return;
    setPilotBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await startEntraSync({
        scope: 'single-client',
        clientId: selected.clientId,
        managedTenantId: selected.managedTenantId,
        ...(selected.mappingId ? { mappingId: selected.mappingId } : {}),
      });
      if ('error' in result) {
        setError(result.error || t('integrations.entra.pilot.errors.syncFailed'));
        return;
      }
      if (!wasEntraSyncAccepted(result)) {
        setError(t('integrations.entra.console.errors.syncNotStarted'));
        return;
      }
      setMessage(
        t('integrations.entra.pilot.started', {
          client: mappingLabel(selected, unnamedClientFallback),
        })
      );
      await onPilotStarted?.();
      await loadMappings();
    } finally {
      setPilotBusy(false);
    }
  }, [loadMappings, onPilotStarted, selected, t, unnamedClientFallback]);

  const handleSyncRemaining = React.useCallback(async () => {
    setRemainingBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await startEntraSync({ scope: 'all-tenants' });
      if ('error' in result) {
        setError(result.error || t('integrations.entra.pilot.errors.syncFailed'));
        return;
      }
      if (!wasEntraSyncAccepted(result)) {
        setError(t('integrations.entra.console.errors.syncNotStarted'));
        return;
      }
      setMessage(
        t('integrations.entra.pilot.remainingStarted', {
          count: remainingCount || approvedMappingCount,
        })
      );
      await onPilotStarted?.();
      await loadMappings();
    } finally {
      setRemainingBusy(false);
    }
  }, [approvedMappingCount, loadMappings, onPilotStarted, remainingCount, t]);

  if (loading) {
    return <div className="h-16 animate-pulse rounded-md bg-muted" id="entra-pilot-loading" />;
  }

  if (mappings.length === 0) {
    if (approvedMappingCount > 0) {
      return (
        <div className="space-y-3" id="entra-pilot-pending-create">
          <p className="text-sm text-muted-foreground">
            {t('integrations.entra.pilot.pendingCreate', { count: approvedMappingCount })}
          </p>
          <Button
            id="entra-pilot-create-and-sync"
            type="button"
            onClick={() => void handleSyncRemaining()}
            disabled={remainingBusy}
          >
            {remainingBusy
              ? t('integrations.entra.pilot.actions.syncingRemaining')
              : t('integrations.entra.pilot.actions.createAndSync')}
          </Button>
          {message ? (
            <p className="text-sm text-muted-foreground" id="entra-pilot-message">
              {message}
            </p>
          ) : null}
          {error ? (
            <p className="text-sm text-destructive" id="entra-pilot-error">
              {error}
            </p>
          ) : null}
        </div>
      );
    }
    return (
      <p className="text-sm text-muted-foreground" id="entra-pilot-empty">
        {t('integrations.entra.pilot.empty')}
      </p>
    );
  }

  const busy = preflightBusy || pilotBusy || remainingBusy;
  const selectedLabel = selected ? mappingLabel(selected, unnamedClientFallback) : '';

  return (
    <div className="space-y-4" id="entra-pilot-control">
      <div className="space-y-2">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[16rem] flex-1">
            <CustomSelect
              id="entra-pilot-client"
              label={t('integrations.entra.pilot.clientLabel')}
              value={selectedMappingKey}
              onValueChange={(value) => {
                setSelectedMappingKey(value);
                setPreflight(null);
                setPreflightError(null);
              }}
              options={mappings.map((mapping) => ({
                value: mappingSelectionKey(mapping),
                label: mappingLabel(mapping, unnamedClientFallback),
              }))}
              disabled={busy}
            />
          </div>
          <Button
            id="entra-pilot-preflight"
            type="button"
            variant="outline"
            onClick={() => void handlePreflight()}
            disabled={busy || !selected}
          >
            {preflightBusy
              ? t('integrations.entra.pilot.actions.previewing')
              : t('integrations.entra.pilot.actions.preview')}
          </Button>
        </div>

        {selected && (selected.primaryDomain || selected.displayName || selectedIsSharedDirectory) ? (
          <div
            className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
            id="entra-pilot-selected-context"
          >
            {selected.primaryDomain || selected.displayName ? (
              <span>
                {[selected.displayName, selected.primaryDomain].filter(Boolean).join(' · ')}
              </span>
            ) : null}
            {selectedIsSharedDirectory ? (
              <Badge variant="default-muted" size="sm">
                {t('integrations.entra.pilot.sharedDirectoryContext', {
                  count: siblingCountByManagedTenant.get(selected.managedTenantId) ?? 0,
                })}
              </Badge>
            ) : null}
          </div>
        ) : null}
      </div>

      {preflightError && (
        <div className="flex flex-wrap items-center gap-2" role="alert" id="entra-pilot-preflight-error">
          <p className="text-sm text-destructive">{preflightError}</p>
          {onRunDiagnostics && (
            <Button
              id="entra-pilot-preflight-run-diagnostics"
              type="button"
              size="sm"
              variant="outline"
              onClick={onRunDiagnostics}
            >
              {tAdmin('integrations.entra.diagnostics.run')}
            </Button>
          )}
        </div>
      )}

      {preflight ? (
        <ContactPreflightReport
          report={preflight}
          onRecheck={() => void handlePreflight()}
          rechecking={preflightBusy}
        />
      ) : (
        <p className="text-sm text-muted-foreground" id="entra-pilot-preview-prompt">
          {t('integrations.entra.pilot.previewPrompt')}
        </p>
      )}

      {fieldSyncConfig && onFieldSyncConfigChange ? (
        <FieldSyncRules
          config={fieldSyncConfig}
          onConfigChange={onFieldSyncConfigChange}
          onSaved={onFieldSyncSaved}
          showPreview={false}
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
        <Button
          id="entra-pilot-sync"
          type="button"
          onClick={() => void handlePilotSync()}
          disabled={busy || !selected}
        >
          {pilotBusy
            ? t('integrations.entra.pilot.actions.syncingOne')
            : t('integrations.entra.pilot.actions.syncOneNamed', { client: selectedLabel })}
        </Button>
        <Button
          id="entra-pilot-sync-remaining"
          type="button"
          variant="outline"
          onClick={() => void handleSyncRemaining()}
          disabled={busy || !pilotCompleted || remainingCount === 0}
        >
          {remainingBusy
            ? t('integrations.entra.pilot.actions.syncingRemaining')
            : t('integrations.entra.pilot.actions.syncRemaining', { count: remainingCount })}
        </Button>
        {!pilotCompleted ? (
          <span className="text-sm text-muted-foreground" id="entra-pilot-gate-note">
            {t('integrations.entra.pilot.gateNote')}
          </span>
        ) : null}
      </div>

      {message ? (
        <p className="text-sm text-muted-foreground" id="entra-pilot-message">
          {message}
        </p>
      ) : null}
      {error ? (
        <p className="text-sm text-destructive" id="entra-pilot-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export default PilotSyncControl;
