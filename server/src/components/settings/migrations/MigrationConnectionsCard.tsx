'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { getMigrationPullCapabilities, listMigrationSourceConnections } from '@/lib/migrations/migrationActions';
import type { MigrationPullSourceDescriptor, MigrationSourceConnectionSummary } from '@/lib/migrations/types';
import {
  formatMigrationTimestamp,
  migrationConnectionSummary,
  migrationDisplayErrorMessage,
  migrationSourceTypeLabel,
  migrationUploadErrorCopy,
  type MigrationDisplayError,
} from './migrationUi';

/**
 * The operator's saved connections: what is stored, when it was last used, and
 * the two things they can do with one.
 *
 * **Pull again** creates a new job from the same connection and the same source
 * account key, with `since` defaulted to the start of the previous pull (FR30);
 * the review step then shows what that selects before anything is copied.
 * **Remove** deletes the connection and its credentials, and is refused while
 * an import is still using it (FR16).
 */

interface MigrationConnectionsCardProps {
  onJobCreated: (migrationJobId: string) => void;
  /** Bumped by the parent when a job is created, so the list reloads. */
  reloadToken?: number;
}

const MigrationConnectionsCard = ({ onJobCreated, reloadToken }: MigrationConnectionsCardProps): React.JSX.Element | null => {
  const { t, i18n } = useTranslation('msp/settings');
  const [connections, setConnections] = useState<MigrationSourceConnectionSummary[] | null>(null);
  // The field descriptors, so the stored summary reads in words rather than in
  // the puller's field names. Absent (a failed read) only costs the labels.
  const [sources, setSources] = useState<MigrationPullSourceDescriptor[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<MigrationDisplayError | null>(null);

  // Both reads need `import_export:manage`, and this page is not gated on it:
  // a role with `import_export:read` only (Dispatcher) legitimately opens
  // Imports & exports and is refused both. That refusal means "no saved
  // connections for you to see", not a failure worth a destructive alert on
  // every load — and it cannot be told apart from any other failed read here,
  // because a production build replaces the thrown message with a digest. So a
  // listing we could not get is simply nothing to show: the card renders
  // nothing, exactly as it does for an administrator with none saved. A read
  // that failed for any other reason is already reported by the jobs list
  // above, which reads the same tenant database; the two actions the operator
  // starts here still report their own failures.
  const load = useCallback(async () => {
    const [saved, capabilities] = await Promise.all([
      listMigrationSourceConnections().catch(() => null),
      getMigrationPullCapabilities().catch(() => null),
    ]);
    setSources(capabilities?.sources ?? []);
    setConnections(saved ?? []);
  }, []);

  useEffect(() => {
    void load();
  }, [load, reloadToken]);

  const pullAgain = useCallback(async (connection: MigrationSourceConnectionSummary) => {
    setBusy(connection.connectionId);
    setError(null);
    try {
      const response = await fetch('/api/migrations/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sourceType: connection.sourceType,
          connectionId: connection.connectionId,
          // The same source account key, so the import ledger recognises what
          // it already brought across and skips it rather than duplicating it.
          sourceAccountKey: connection.sourceAccountKey ?? 'default',
          pullOptions: connection.lastPullStartedAt
            ? { since: connection.lastPullStartedAt.slice(0, 10) }
            : {},
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(migrationUploadErrorCopy(typeof result.error === 'string' ? result.error : ''));
        return;
      }
      onJobCreated(result.migrationJobId);
    } catch {
      setError(migrationUploadErrorCopy('AMP_UPLOAD_FAILED'));
    } finally {
      setBusy(null);
    }
  }, [onJobCreated]);

  const remove = useCallback(async (connection: MigrationSourceConnectionSummary) => {
    setBusy(connection.connectionId);
    setError(null);
    try {
      const response = await fetch(`/api/migrations/connections/${connection.connectionId}`, { method: 'DELETE' });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        setError(migrationUploadErrorCopy(typeof result.error === 'string' ? result.error : ''));
        return;
      }
      await load();
    } catch {
      setError(migrationUploadErrorCopy('AMP_UPLOAD_FAILED'));
    } finally {
      setBusy(null);
    }
  }, [load]);

  if (connections === null) {
    return (
      <Card>
        <CardContent className="flex h-24 items-center justify-center">
          <Spinner size="sm" />
        </CardContent>
      </Card>
    );
  }
  // Nothing saved yet and nothing to say: the Connect tab is where one is made.
  if (connections.length === 0 && !error) return null;

  return (
    // Above the table: at the right, the six columns do not fit in every language.
    <SettingsSection
      wide
      title={t('importExport.migration.pull.connections.title', { defaultValue: 'Saved connections' })}
      description={t('importExport.migration.pull.connections.description', {
        defaultValue: 'Connections to source systems you can import from again. Their credentials are kept in this account\'s secret store, encrypted, until you remove the connection here.',
      })}
    >
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{migrationDisplayErrorMessage(error, t)}</AlertDescription>
        </Alert>
      )}
      <div className="overflow-x-auto">
        <Table data-testid="amp-pull-connections">
          <TableHeader>
            <TableRow>
              <TableHead>{t('importExport.migration.pull.connections.columns.name', { defaultValue: 'Name' })}</TableHead>
              <TableHead>{t('importExport.migration.pull.connections.columns.source', { defaultValue: 'Source' })}</TableHead>
              <TableHead>{t('importExport.migration.pull.connections.columns.details', { defaultValue: 'Connection' })}</TableHead>
              <TableHead>{t('importExport.migration.pull.connections.columns.createdBy', { defaultValue: 'Added by' })}</TableHead>
              <TableHead>{t('importExport.migration.pull.connections.columns.lastUsed', { defaultValue: 'Last used' })}</TableHead>
              <TableHead className="text-right">{t('importExport.migration.pull.connections.columns.actions', { defaultValue: 'Actions' })}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {connections.map((connection) => (
              <TableRow key={connection.connectionId}>
                <TableCell className="font-medium text-foreground">{connection.name}</TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {migrationSourceTypeLabel(connection.sourceType, t)}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {/* The non-secret summary only: host, port, database, base URL. */}
                  {migrationConnectionSummary(connection, sources, t) || '—'}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {/* Whose credential this is. A deleted user leaves no name. */}
                  {connection.createdByName || t('importExport.migration.pull.connections.creatorUnknown', { defaultValue: 'No longer a user' })}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {connection.lastUsedAt
                    ? formatMigrationTimestamp(connection.lastUsedAt, i18n.language)
                    : t('importExport.migration.pull.connections.never', { defaultValue: 'Never' })}
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex justify-end gap-toolbar">
                    <Button
                      id={`amp-pull-again-${connection.connectionId}`}
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => void pullAgain(connection)}
                    >
                      {t('importExport.migration.pull.actions.pullAgain', { defaultValue: 'Pull again' })}
                    </Button>
                    <Button
                      id={`amp-pull-remove-${connection.connectionId}`}
                      size="sm"
                      variant="outline"
                      disabled={busy !== null || connection.inUse}
                      onClick={() => void remove(connection)}
                    >
                      {t('importExport.migration.pull.actions.remove', { defaultValue: 'Remove' })}
                    </Button>
                  </div>
                  {connection.inUse && (
                    <p className="mt-help text-xs text-muted-foreground">
                      {t('importExport.migration.pull.connections.inUse', {
                        defaultValue: 'An import is using this connection.',
                      })}
                    </p>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </SettingsSection>
  );
};

export default MigrationConnectionsCard;
