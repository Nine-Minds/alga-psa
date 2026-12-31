'use client';


import React, { useState, useEffect, useMemo } from 'react';
import {
  WorkflowTaskActivity,
  ActivityPriority,
} from '@alga-psa/types';
import { fetchWorkflowTaskActivities } from '@alga-psa/user-activities/actions';
import { ActivitiesDataTable } from './ActivitiesDataTable';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { SortAsc, SortDesc } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface WorkflowTaskListDrawerProps {
  onSelectTask: (task: WorkflowTaskActivity) => void;
}

export function WorkflowTaskListDrawer({ onSelectTask }: WorkflowTaskListDrawerProps) {
  const { t } = useTranslation('msp/user-activities');
  const [tasks, setTasks] = useState<WorkflowTaskActivity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sortField, setSortField] = useState<'priority' | 'dueDate' | 'createdAt' | 'title'>('priority');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  // Load tasks when the component mounts
  useEffect(() => {
    loadTasks();
  }, []);

  // Load tasks from the server
  const loadTasks = async () => {
    try {
      setLoading(true);
      const result = await fetchWorkflowTaskActivities({ isClosed: false });
      setTasks(result);
      setError(null);
    } catch (err) {
      console.error('Error loading workflow tasks:', err);
      setError(t('sections.workflowTasks.listDrawer.errors.loadFailed', { defaultValue: 'Failed to load workflow tasks. Please try again later.' }));
    } finally {
      setLoading(false);
    }
  };

  const sortedTasks = useMemo(() => (
    [...tasks].sort((a, b) => {
      let comparison = 0;
      
      switch (sortField) {
        case 'priority':
          const priorityOrder = { 
            [ActivityPriority.HIGH]: 0, 
            [ActivityPriority.MEDIUM]: 1, 
            [ActivityPriority.LOW]: 2 
          };
          comparison = priorityOrder[a.priority] - priorityOrder[b.priority];
          break;
        
        case 'dueDate':
          if (a.dueDate && b.dueDate) {
            comparison = new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime();
          } else if (a.dueDate) {
            comparison = -1;
          } else if (b.dueDate) {
            comparison = 1;
          }
          break;
        
        case 'createdAt':
          comparison = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
          break;
        
        case 'title':
          comparison = a.title.localeCompare(b.title);
          break;
      }
      
      // Apply sort direction
      return sortDirection === 'asc' ? comparison : -comparison;
    })
  ), [tasks, sortField, sortDirection]);

  const list = useListController({
    id: 'workflow-tasks',
    search: { placeholder: t('sections.workflowTasks.listDrawer.searchPlaceholder', { defaultValue: 'Search tasks...' }) },
    filters: [],
    rows: sortedTasks,
    match: (task, { search }) => {
      const term = search.toLowerCase();
      return task.title.toLowerCase().includes(term) || Boolean(task.description?.toLowerCase().includes(term));
    },
  });

  // Toggle sort direction
  const handleToggleSortDirection = () => {
    setSortDirection(prev => prev === 'asc' ? 'desc' : 'asc');
  };

  // Handle refresh button click
  const handleRefresh = () => {
    loadTasks();
  };

  return (
    <div className="space-y-block">
      <ListFilterToolbar
        controller={list}
        end={(
          <div className="flex items-center gap-toolbar">
            <span className="whitespace-nowrap text-sm">{t('sections.workflowTasks.listDrawer.sortBy', { defaultValue: 'Sort by:' })}</span>
            <CustomSelect
              id="sort-field"
              placeholder={t('sections.workflowTasks.listDrawer.sortBy', { defaultValue: 'Sort by:' })}
              options={[
                { value: 'priority', label: t('sections.workflowTasks.listDrawer.sortOptions.priority', { defaultValue: 'Priority' }) },
                { value: 'dueDate', label: t('sections.workflowTasks.listDrawer.sortOptions.dueDate', { defaultValue: 'Due date' }) },
                { value: 'createdAt', label: t('sections.workflowTasks.listDrawer.sortOptions.createdAt', { defaultValue: 'Created date' }) },
                { value: 'title', label: t('sections.workflowTasks.listDrawer.sortOptions.title', { defaultValue: 'Title' }) },
              ]}
              value={sortField}
              onValueChange={(value) => setSortField(value as typeof sortField)}
            />
            <Button
              id="toggle-sort-direction-button"
              variant="outline"
              onClick={handleToggleSortDirection}
            >
              {sortDirection === 'asc' ? (
                <SortAsc className="h-4 w-4 mr-toolbar" />
              ) : (
                <SortDesc className="h-4 w-4 mr-toolbar" />
              )}
              {sortDirection === 'asc'
                ? t('sections.workflowTasks.listDrawer.ascending', { defaultValue: 'Ascending' })
                : t('sections.workflowTasks.listDrawer.descending', { defaultValue: 'Descending' })}
            </Button>
            <Button
              id="workflow-task-refresh-button"
              variant="outline"
              onClick={handleRefresh}
              disabled={loading}
            >
              {t('sections.workflowTasks.listDrawer.refresh', { defaultValue: 'Refresh' })}
            </Button>
          </div>
        )}
      />

      {/* Tasks table */}
      {loading ? (
        <div className="flex justify-center items-center h-40">
          <p className="text-gray-500">{t('sections.workflowTasks.listDrawer.states.loading', { defaultValue: 'Loading workflow tasks...' })}</p>
        </div>
      ) : error ? (
        <div className="flex justify-center items-center h-40">
          <p className="text-destructive">{error}</p>
        </div>
      ) : list.rows.length === 0 ? (
        <div className="flex justify-center items-center h-40">
          <p className="text-gray-500">{t('sections.workflowTasks.listDrawer.states.empty', { defaultValue: 'No workflow tasks found' })}</p>
        </div>
      ) : (
        <ActivitiesDataTable
          activities={list.rows}
          onViewDetails={(activity) => {
            // Type assertion since we know these are WorkflowTaskActivity objects
            onSelectTask(activity as WorkflowTaskActivity);
          }}
          onActionComplete={handleRefresh}
          isLoading={loading}
        />
      )}
    </div>
  );
}
