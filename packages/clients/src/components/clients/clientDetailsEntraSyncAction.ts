import type { TFunction } from 'i18next';

/**
 * Whether to render the per-client "Sync Entra Now" action.
 *
 * `canManage` is the permission the server actually enforces
 * (system_settings:update). Without it the button rendered for every user who
 * could open the client and answered with a Forbidden toast — a control that
 * exists only to refuse is worse than no control.
 */
export const shouldShowEntraSyncAction = (
  edition: string | undefined,
  isClientSyncFlagEnabled: boolean,
  client?: { entra_tenant_id?: string | null } | null,
  canManage: boolean = true
): boolean => {
  const mappedTenantId = String(client?.entra_tenant_id || '').trim();
  return (
    edition === 'enterprise'
    && isClientSyncFlagEnabled
    && canManage
    && mappedTenantId.length > 0
  );
};

const terminalEntraSyncStatuses = new Set(['completed', 'failed', 'partial']);

export const isTerminalEntraRunStatus = (status: string | null | undefined): boolean => {
  if (!status) {
    return false;
  }

  return terminalEntraSyncStatuses.has(status.trim().toLowerCase());
};

export const formatEntraRunStatusLabel = (status: string | null | undefined, t: TFunction): string => {
  const normalized = String(status || '').trim().toLowerCase();
  switch (normalized) {
    case '':
      return t('clientDetails.entraSyncStatusUnknown', { defaultValue: 'Sync status unavailable' });
    case 'queued':
      return t('clientDetails.entraSyncStatus.queued', { defaultValue: 'Entra sync queued' });
    case 'running':
      return t('clientDetails.entraSyncStatus.running', { defaultValue: 'Entra sync running' });
    case 'completed':
      return t('clientDetails.entraSyncStatus.completed', { defaultValue: 'Entra sync completed' });
    case 'failed':
      return t('clientDetails.entraSyncStatus.failed', { defaultValue: 'Entra sync failed' });
    case 'partial':
      return t('clientDetails.entraSyncStatus.partial', { defaultValue: 'Entra sync completed with issues' });
    default:
      return t('clientDetails.entraSyncStatus.other', { defaultValue: 'Entra sync: {{status}}', status: normalized });
  }
};

export const resolveEntraClientSyncStartState = (runId: string | null | undefined, t: TFunction): {
  runId: string | null;
  statusMessage: string;
  shouldPoll: boolean;
} => {
  const normalizedRunId = String(runId || '').trim();
  if (!normalizedRunId) {
    return {
      runId: null,
      statusMessage: t('clientDetails.entraSyncStatus.started', { defaultValue: 'Entra sync started for this client.' }),
      shouldPoll: false,
    };
  }

  return {
    runId: normalizedRunId,
    statusMessage: formatEntraRunStatusLabel('queued', t),
    shouldPoll: true,
  };
};
