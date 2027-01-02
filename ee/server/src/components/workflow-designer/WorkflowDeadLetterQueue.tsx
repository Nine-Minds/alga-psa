'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { textFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { ListDetailLayout } from '@alga-psa/ui/components/ListDetailLayout';
import { Badge } from '@alga-psa/ui/components/Badge';
import { toast } from 'react-hot-toast';
import { mapWorkflowServerError } from './workflowServerErrors';
import { listWorkflowDeadLetterRunsAction } from '@alga-psa/workflows/actions';
import { useFormatWorkflowRunStatus } from '@alga-psa/workflows/hooks/useWorkflowEnumOptions';
import WorkflowRunDetailsPanel from '../workflow-run-studio/WorkflowRunDetailsPanel';

type DeadLetterRun = {
  run_id: string;
  workflow_id: string;
  workflow_name?: string | null;
  workflow_version: number;
  tenant_id?: string | null;
  status: string;
  started_at: string;
  updated_at: string;
  completed_at?: string | null;
  max_attempt?: number | null;
  failed_steps?: number | null;
};

type DeadLetterResponse = {
  runs: DeadLetterRun[];
  nextCursor: number | null;
};

const STATUS_STYLES: Record<string, string> = {
  RUNNING: 'bg-info/15 text-info-foreground',
  WAITING: 'bg-warning/15 text-warning-foreground',
  SUCCEEDED: 'bg-success/15 text-success',
  FAILED: 'bg-destructive/15 text-destructive',
  CANCELED: 'bg-muted text-muted-foreground'
};

const useFormatDateTime = () => {
  const { formatDate } = useFormatters();
  return useCallback(
    (value?: string | null) => {
      if (!value) return '—';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return value;
      return formatDate(date, { dateStyle: 'medium', timeStyle: 'short' });
    },
    [formatDate]
  );
};

interface WorkflowDeadLetterQueueProps {
  isActive: boolean;
  canAdmin?: boolean;
}

const WorkflowDeadLetterQueue: React.FC<WorkflowDeadLetterQueueProps> = ({ isActive, canAdmin = false }) => {
  const { t } = useTranslation('msp/workflows');
  const formatDateTime = useFormatDateTime();
  const formatWorkflowRunStatus = useFormatWorkflowRunStatus();
  const [runs, setRuns] = useState<DeadLetterRun[]>([]);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const limit = 25;
  const minimumRetries = t('deadLetter.filters.minimumRetriesLabel', { defaultValue: 'Minimum retries' });
  const list = useListController({
    id: 'workflow-dead-letter',
    filters: [
      textFilter({
        key: 'minRetries',
        name: minimumRetries,
        number: true,
        min: 0,
        // An empty field means the usual number.
        placeholder: `${minimumRetries}: ${t('deadLetter.filters.minimumRetriesPlaceholder', { defaultValue: '3' })}`,
      }),
    ],
    address: { prefix: 'deadLetter.' },
  });
  const { minRetries } = list.query.values;
  const latestRequest = useRef(0);
  const handleRunDetailsClose = useCallback(() => setSelectedRunId(null), []);

  const fetchDeadLetter = useCallback(
    async (cursor = 0, append = false) => {
      // The filter stays usable while runs load, so an older answer must not replace a newer one.
      const request = ++latestRequest.current;
      setIsLoading(true);
      try {
        const data = (await listWorkflowDeadLetterRunsAction({
          limit,
          cursor,
          minRetries: minRetries || undefined
        })) as DeadLetterResponse;
        if (request !== latestRequest.current) return;
        setRuns((prev) => (append ? [...prev, ...data.runs] : data.runs));
        setNextCursor(data.nextCursor ?? null);
      } catch (error) {
        toast.error(mapWorkflowServerError(t, error, t('deadLetter.toasts.loadFailed', {
          defaultValue: 'Failed to load dead-letter runs',
        })));
      } finally {
        if (request === latestRequest.current) setIsLoading(false);
      }
    },
    [minRetries, t]
  );

  useEffect(() => {
    if (!isActive) return;
    fetchDeadLetter(0, false);
  }, [fetchDeadLetter, isActive]);

  const selectedRun = runs.find((run) => run.run_id === selectedRunId) ?? null;

  return (
    <ListDetailLayout
      id="workflow-dead-letter-layout"
      onBack={handleRunDetailsClose}
      backTo="deadLetter"
      list={
      <div className="flex-1 min-w-0 space-y-block overflow-hidden">
        <Card className="p-card">
          <ListFilterToolbar
            controller={list}
            end={
              <Button id="workflow-dead-letter-refresh" variant="outline" onClick={() => fetchDeadLetter(0, false)}>
                {t('deadLetter.actions.refresh', { defaultValue: 'Refresh' })}
              </Button>
            }
          />
        </Card>

        <Card className="p-card overflow-hidden">
          <div className="overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('deadLetter.table.columns.runId', { defaultValue: 'Run ID' })}</TableHead>
                  <TableHead>{t('deadLetter.table.columns.workflow', { defaultValue: 'Workflow' })}</TableHead>
                  <TableHead>{t('deadLetter.table.columns.version', { defaultValue: 'Version' })}</TableHead>
                  <TableHead>{t('deadLetter.table.columns.status', { defaultValue: 'Status' })}</TableHead>
                  <TableHead>{t('deadLetter.table.columns.retries', { defaultValue: 'Retries' })}</TableHead>
                  <TableHead>{t('deadLetter.table.columns.failedSteps', { defaultValue: 'Failed steps' })}</TableHead>
                  <TableHead>{t('deadLetter.table.columns.updated', { defaultValue: 'Updated' })}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.map((run) => (
                  <TableRow
                    key={run.run_id}
                    className={selectedRunId === run.run_id ? 'bg-table-selected' : 'cursor-pointer'}
                    onClick={() => setSelectedRunId(run.run_id)}
                  >
                    <TableCell className="font-identifier text-xs">{run.run_id}</TableCell>
                    <TableCell>{run.workflow_name ?? run.workflow_id}</TableCell>
                    <TableCell>v{run.workflow_version}</TableCell>
                    <TableCell>
                      <Badge className={STATUS_STYLES[run.status] ?? 'bg-gray-100 text-gray-600'}>
                        {formatWorkflowRunStatus(run.status)}
                      </Badge>
                    </TableCell>
                    <TableCell>{run.max_attempt ?? t('deadLetter.common.emptyValue', { defaultValue: '—' })}</TableCell>
                    <TableCell>{run.failed_steps ?? t('deadLetter.common.emptyValue', { defaultValue: '—' })}</TableCell>
                    <TableCell>{formatDateTime(run.updated_at)}</TableCell>
                  </TableRow>
                ))}
                {runs.length === 0 && !isLoading && (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center text-sm text-gray-500 py-list-row">
                      {t('deadLetter.states.empty', { defaultValue: 'No dead-letter runs found.' })}
                    </TableCell>
                  </TableRow>
                )}
                {isLoading && (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center text-sm text-gray-500 py-list-row">
                      {t('deadLetter.states.loading', { defaultValue: 'Loading dead-letter runs...' })}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          {nextCursor !== null && (
            <div className="flex justify-center mt-block">
              <Button
                id="workflow-dead-letter-load-more"
                variant="outline"
                onClick={() => fetchDeadLetter(nextCursor, true)}
              >
                {t('deadLetter.actions.loadMore', { defaultValue: 'Load more' })}
              </Button>
            </div>
          )}
        </Card>
      </div>
      }
      detail={selectedRun ? (
        <WorkflowRunDetailsPanel
          runId={selectedRun.run_id}
          workflowName={selectedRun.workflow_name ?? undefined}
          canAdmin={canAdmin}
          onClose={handleRunDetailsClose}
        />
      ) : null}
    />
  );
};

export default WorkflowDeadLetterQueue;
