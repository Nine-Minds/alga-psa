import { useState, useEffect } from 'react';
import { Card } from '@alga-psa/ui/components/Card';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { WorkflowTaskStatus } from '@alga-psa/shared/workflow/persistence/workflowTaskStatus';
import type { TaskHistoryEntry } from '@alga-psa/workflows/persistence';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { CodeBlock } from '@alga-psa/ui/components/Code';

// Simple Spinner component
function Spinner({ size = "md" }: { size?: "sm" | "md" | "lg" }) {
  const sizeClass = size === "sm" ? "h-4 w-4" : size === "lg" ? "h-8 w-8" : "h-6 w-6";
  return (
    <div className={`animate-spin rounded-full border-2 border-gray-300 border-t-primary-500 ${sizeClass}`}></div>
  );
}

interface TaskHistoryProps {
  taskId: string;
  className?: string;
}

/**
 * Task History component for displaying workflow task history
 * 
 * This component displays the history of a task, including status changes,
 * assignments, and other actions.
 */
export function TaskHistory({
  taskId,
  className = ''
}: TaskHistoryProps) {
  const { t } = useTranslation('msp/workflows');
  const { formatDate: formatLocaleDate } = useFormatters();
  const [history, setHistory] = useState<TaskHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Fetch task history when taskId changes
  useEffect(() => {
    fetchTaskHistory();
  }, [taskId]);

  // Fetch task history from the server
  const fetchTaskHistory = async () => {
    setLoading(true);
    setError(null);
    
    try {
      // This would be a real API call in a production app
      // For now, we'll simulate it with a timeout and mock data
      await new Promise(resolve => setTimeout(resolve, 500));
      
      // Mock history data
      const mockHistory: TaskHistoryEntry[] = [
        {
          historyId: 'hist-1',
          taskId,
          action: 'create',
          toStatus: WorkflowTaskStatus.PENDING,
          userId: 'system',
          timestamp: new Date(Date.now() - 3600000).toISOString(),
          details: { source: 'workflow-engine' }
        },
        {
          historyId: 'hist-2',
          taskId,
          action: 'claim',
          fromStatus: WorkflowTaskStatus.PENDING,
          toStatus: WorkflowTaskStatus.CLAIMED,
          userId: 'user-123',
          timestamp: new Date(Date.now() - 1800000).toISOString()
        },
        {
          historyId: 'hist-3',
          taskId,
          action: 'unclaim',
          fromStatus: WorkflowTaskStatus.CLAIMED,
          toStatus: WorkflowTaskStatus.PENDING,
          userId: 'user-123',
          timestamp: new Date(Date.now() - 900000).toISOString()
        },
        {
          historyId: 'hist-4',
          taskId,
          action: 'claim',
          fromStatus: WorkflowTaskStatus.PENDING,
          toStatus: WorkflowTaskStatus.CLAIMED,
          userId: 'user-456',
          timestamp: new Date(Date.now() - 600000).toISOString()
        }
      ];
      
      setHistory(mockHistory);
    } catch (err) {
      setError(t('taskHistory.errors.loadFailed', { defaultValue: 'Failed to load task history. Please try again.' }));
      console.error('Error fetching task history:', err);
    } finally {
      setLoading(false);
    }
  };

  // Format date
  const formatDate = (dateString: string) => {
    return formatLocaleDate(new Date(dateString), {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric'
    });
  };

  // Get action label
  const getActionLabel = (action: string) => {
    switch (action) {
      case 'create':
        return t('taskHistory.actions.created', { defaultValue: 'Created' });
      case 'claim':
        return t('taskHistory.actions.claimed', { defaultValue: 'Claimed' });
      case 'unclaim':
        return t('taskHistory.actions.unclaimed', { defaultValue: 'Unclaimed' });
      case 'complete':
        return t('taskHistory.actions.completed', { defaultValue: 'Completed' });
      case 'cancel':
        return t('taskHistory.actions.canceled', { defaultValue: 'Canceled' });
      case 'expire':
        return t('taskHistory.actions.expired', { defaultValue: 'Expired' });
      default:
        return action.charAt(0).toUpperCase() + action.slice(1);
    }
  };

  // Get status badge
  const getStatusBadge = (status?: string) => {
    if (!status) return null;
    
    let variant: 'default' | 'primary' | 'success' | 'warning' | 'error' = 'default';
    
    switch (status) {
      case WorkflowTaskStatus.PENDING:
        variant = 'primary';
        break;
      case WorkflowTaskStatus.CLAIMED:
        variant = 'default';
        break;
      case WorkflowTaskStatus.COMPLETED:
        variant = 'success';
        break;
      case WorkflowTaskStatus.CANCELED:
        variant = 'error';
        break;
      case WorkflowTaskStatus.EXPIRED:
        variant = 'warning';
        break;
    }
    
    return (
      <Badge variant={variant} className="ml-toolbar">
        {status}
      </Badge>
    );
  };

  // Render loading state
  if (loading) {
    return (
      <div className={`flex justify-center items-center p-empty ${className}`}>
        <Spinner size="md" />
      </div>
    );
  }

  // Render error state
  if (error) {
    return (
      <Alert variant="destructive" className={className}>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  }

  // Render empty state
  if (history.length === 0) {
    return (
      <div className={`p-empty text-center ${className}`}>
        <p className="text-gray-500">{t('taskHistory.empty', { defaultValue: 'No history available for this task.' })}</p>
      </div>
    );
  }

  return (
    <div className={className}>
      <div className="space-y-block">
        {history.map((entry) => (
          <Card key={entry.historyId} className="p-card">
            <div className="flex justify-between items-start">
              <div>
                <div className="flex items-center">
                  <span className="font-medium">{getActionLabel(entry.action)}</span>
                  {entry.toStatus && getStatusBadge(entry.toStatus)}
                </div>
                <p className="text-sm text-gray-500 mt-fact">
                  {t('taskHistory.byPrefix', { defaultValue: 'By:' })}{' '}
                  {entry.userId === 'system' ? t('taskHistory.system', { defaultValue: 'System' }) : entry.userId}
                </p>
                {entry.details && Object.keys(entry.details).length > 0 && (
                  <div className="mt-head text-sm">
                    <details>
                      <summary className="cursor-pointer text-blue-600">{t('taskHistory.detailsLabel', { defaultValue: 'Details' })}</summary>
                      <CodeBlock className="mt-head">
                        {JSON.stringify(entry.details, null, 2)}
                      </CodeBlock>
                    </details>
                  </div>
                )}
              </div>
              <div className="text-sm text-gray-500">
                {formatDate(entry.timestamp)}
              </div>
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
