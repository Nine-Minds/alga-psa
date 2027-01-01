import { useState } from 'react';
import { TaskList } from './TaskList';
import { TaskDetailsComponent } from './TaskDetails';
import { Card } from '@alga-psa/ui/components/Card';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { WorkflowTaskStatus } from '@alga-psa/shared/workflow/persistence/workflowTaskStatus';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface EmbeddedTaskInboxProps {
  maxItems?: number;
  className?: string;
  showAllTasksLink?: boolean;
}

/**
 * Embedded Task Inbox component for user activities screen
 * 
 * This component provides a compact view of the task inbox
 * that can be embedded in the user activities screen.
 */
export function EmbeddedTaskInbox({
  maxItems = 5,
  className = '',
  showAllTasksLink = true
}: EmbeddedTaskInboxProps) {
  const { t } = useTranslation('msp/workflows');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  
  // Handle task selection
  const handleTaskSelect = (taskId: string) => {
    setSelectedTaskId(taskId);
  };
  
  // Handle task completion
  const handleTaskComplete = () => {
    setSelectedTaskId(null);
  };
  
  // Handle view all tasks
  const handleViewAllTasks = () => {
    // Navigate to the full task inbox page
    window.location.href = '/tasks';
  };
  
  return (
    <Card className={`p-card ${className}`}>
      <div className="flex justify-between items-center mb-head">
        <div className="flex items-center gap-block">
          {selectedTaskId && (
            <BackNav id="back-to-task-list" onBack={() => setSelectedTaskId(null)} backTo="tasks" />
          )}
          <h2 className="text-lg font-semibold">{t('embeddedTaskInbox.title', { defaultValue: 'My tasks' })}</h2>
        </div>
        {showAllTasksLink && (
          <Button
            id="view-all-tasks"
            variant="link"
            onClick={handleViewAllTasks}
          >
            {t('embeddedTaskInbox.viewAll', { defaultValue: 'View all' })}
          </Button>
        )}
      </div>
      
      {selectedTaskId ? (
        <div>
          <TaskDetailsComponent
            taskId={selectedTaskId}
            onComplete={handleTaskComplete}
            embedded={true}
          />
        </div>
      ) : (
        <TaskList
          embedded={true}
          maxItems={maxItems}
          showPagination={false}
          onTaskSelect={handleTaskSelect}
          initialFilters={{
            status: [WorkflowTaskStatus.PENDING, WorkflowTaskStatus.CLAIMED],
            pageSize: maxItems
          }}
        />
      )}
    </Card>
  );
}
