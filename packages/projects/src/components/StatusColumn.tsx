'use client';

import { IProjectTask, ProjectStatus, IProjectTicketLinkWithDetails, ITaskType, IProjectTaskDependency } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import { IPriority, IStandardPriority } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Circle, Eye, EyeOff } from 'lucide-react';
import TaskCard from './TaskCard';
import styles from './ProjectDetail.module.css';
import { IUserWithRoles } from '@alga-psa/types';
import { useState, useRef } from 'react';
import { useProjectDataSource } from '../context/ProjectDataSourceContext';
import type { TaskLinkChip } from '../lib/taskLinkChips';
import { useTheme } from 'next-themes';
import { useTranslation } from 'react-i18next';
import { darkenColor } from '@alga-psa/ui/lib/colorUtils';
import { useTaskSelection } from './TaskSelectionContext';

interface StatusColumnProps {
  status: ProjectStatus;
  tasks: IProjectTask[];
  displayTasks: IProjectTask[];
  users: IUserWithRoles[];
  taskTypes: ITaskType[];
  ticketLinks: { [taskId: string]: IProjectTicketLinkWithDetails[] };
  taskResources: { [taskId: string]: any[] };
  taskDependencies?: { [taskId: string]: { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] } };
  taskTags?: Record<string, ITag[]>;
  taskDocumentCounts?: Record<string, number>;
  taskCommentCounts?: Record<string, number>;
  taskLinkChips?: Record<string, TaskLinkChip[]>;
  priorities?: (IPriority | IStandardPriority)[];
  allTaskTagTexts?: string[];
  statusIcon: React.ReactNode;
  backgroundColor: string;
  darkBackgroundColor: string;
  borderColor: string;
  configuredColor?: string | null;
  isAddingTask: boolean;
  selectedPhase: boolean;
  projectTreeData?: any[];
  animatingTasks: Set<string>;
  avatarUrls?: Record<string, string | null>;
  teamNames?: Record<string, string>;
  teamAvatarUrls?: Record<string, string | null>;
  searchQuery?: string;
  searchCaseSensitive?: boolean;
  searchWholeWord?: boolean;
  columnWidth?: number;
  cardGap?: number;
  zoomLevel?: number;
  hideHeader?: boolean;
  isRevealedHidden?: boolean;
  onDrop: (e: React.DragEvent, statusId: string, draggedTaskId: string, beforeTaskId: string | null, afterTaskId: string | null) => void;
  onDragOver: (e: React.DragEvent) => void;
  onAddCard: (status: ProjectStatus) => void;
  onTaskSelected: (task: IProjectTask) => void;
  onAssigneeChange: (taskId: string, newAssigneeId: string, newTaskName?: string) => void;
  onTeamAssign?: (taskId: string, teamId: string) => void | Promise<void>;
  teams?: import('@alga-psa/types').ITeam[];
  onDragStart: (e: React.DragEvent, taskId: string) => void;
  onDragEnd: (e: React.DragEvent) => void;
  onReorderTasks: (updates: { taskId: string, newWbsCode: string }[]) => void;
  onMoveTaskClick: (task: IProjectTask) => void;
  onDuplicateTaskClick: (task: IProjectTask) => void;
  onEditTaskClick: (task: IProjectTask) => void;
  onDeleteTaskClick: (task: IProjectTask) => void;
  onTaskTagsChange?: (taskId: string, tags: ITag[]) => void;
  onHideColumn?: (status: ProjectStatus) => void;
}

export const StatusColumn: React.FC<StatusColumnProps> = ({
  status,
  tasks,
  displayTasks,
  users,
  ticketLinks,
  taskResources,
  taskDependencies = {},
  taskTags = {},
  taskDocumentCounts = {},
  taskCommentCounts = {},
  taskLinkChips,
  priorities = [],
  allTaskTagTexts = [],
  statusIcon,
  backgroundColor,
  darkBackgroundColor,
  borderColor,
  configuredColor,
  isAddingTask,
  selectedPhase,
  projectTreeData,
  animatingTasks,
  avatarUrls = {},
  teamNames = {},
  teamAvatarUrls = {},
  searchQuery = '',
  searchCaseSensitive = false,
  searchWholeWord = false,
  columnWidth = 350,
  cardGap = 8,
  zoomLevel = 50,
  hideHeader = false,
  isRevealedHidden = false,
  onDrop,
  onDragOver,
  onAddCard,
  onTaskSelected,
  onAssigneeChange,
  onTeamAssign,
  teams = [],
  onDragStart,
  onDragEnd,
  onReorderTasks,
  onMoveTaskClick,
  onDuplicateTaskClick,
  onEditTaskClick,
  onDeleteTaskClick,
  onTaskTagsChange,
  onHideColumn,
  taskTypes,
}) => {
  const { t } = useTranslation(['features/projects', 'common']);
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const { isSelected, setTasksSelected } = useTaskSelection();
  const projectSource = useProjectDataSource();
  const addCardHidden = projectSource.kind !== 'native' || projectSource.screen.hideCreate || projectSource.screen.readOnly;
  const dropHidden = projectSource.screen.hideKanbanDrag || projectSource.screen.readOnly;
  const [isDraggedOver, setIsDraggedOver] = useState(false);
  const [dragOverTaskId, setDragOverTaskId] = useState<string | null>(null);
  const [dropPosition, setDropPosition] = useState<'before' | 'after' | null>(null);
  const tasksRef = useRef<HTMLDivElement>(null);

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isDraggedOver) {
      setIsDraggedOver(true);
    }

    // Find the task being dragged over
    const taskElement = findClosestTask(e);
    if (taskElement) {
      const taskId = taskElement.getAttribute('data-task-id');
      const rect = taskElement.getBoundingClientRect();
      const position = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
      
      setDragOverTaskId(taskId);
      setDropPosition(position);
    } else {
      setDragOverTaskId(null);
      setDropPosition(null);
    }

    onDragOver(e);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    const column = e.currentTarget;
    const { clientX, clientY } = e;

    requestAnimationFrame(() => {
      const elementAtPointer = document.elementFromPoint(clientX, clientY);
      if (elementAtPointer && column.contains(elementAtPointer)) {
        return;
      }

      setIsDraggedOver(false);
      setDragOverTaskId(null);
      setDropPosition(null);
    });
  };

  const findClosestTask = (e: React.DragEvent): HTMLElement | null => {
    if (!tasksRef.current) return null;

    const taskElements = Array.from(tasksRef.current.children) as HTMLElement[];
    let closestTask: HTMLElement | null = null;
    let closestDistance = Infinity;

    taskElements.forEach(taskElement => {
      const rect = taskElement.getBoundingClientRect();
      const taskMiddle = rect.top + rect.height / 2;
      const distance = Math.abs(e.clientY - taskMiddle);

      if (distance < closestDistance) {
        closestDistance = distance;
        closestTask = taskElement;
      }
    });

    return closestTask;
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggedOver(false);
    setDragOverTaskId(null);
    setDropPosition(null);

    const draggedTaskId = e.dataTransfer.getData('text/plain');
    const draggedTask = tasks.find(t => t.task_id === draggedTaskId);
    
    if (!draggedTask || dropHidden) {
      return;
    }

    // Use sortedTasks directly without filtering - we need the actual positions
    // The task being dragged is still in its original position in sortedTasks
    
    // Determine before/after task IDs based on drop position
    let beforeTaskId: string | null = null;
    let afterTaskId: string | null = null;
    
    const taskElement = findClosestTask(e);
    if (taskElement) {
      const targetTaskId = taskElement.getAttribute('data-task-id');
      
      if (targetTaskId && targetTaskId !== draggedTaskId) {
        // Find the target task in the sorted list (includes all tasks)
        const targetIndex = sortedTasks.findIndex(t => t.task_id === targetTaskId);
        
        if (targetIndex !== -1) {
          const rect = taskElement.getBoundingClientRect();
          const isDropBefore = e.clientY < rect.top + rect.height / 2;
          
          if (isDropBefore) {
            // Dropping before the target task
            // Find the task that will be before our dropped task
            let searchIndex = targetIndex - 1;
            while (searchIndex >= 0) {
              if (sortedTasks[searchIndex].task_id !== draggedTaskId) {
                beforeTaskId = sortedTasks[searchIndex].task_id;
                break;
              }
              searchIndex--;
            }
            
            // The target task will be after our dropped task (unless it's the dragged task itself)
            if (targetTaskId !== draggedTaskId) {
              afterTaskId = targetTaskId;
            } else {
              // If dropping on itself, find the next task
              let nextIndex = targetIndex + 1;
              while (nextIndex < sortedTasks.length) {
                if (sortedTasks[nextIndex].task_id !== draggedTaskId) {
                  afterTaskId = sortedTasks[nextIndex].task_id;
                  break;
                }
                nextIndex++;
              }
            }
          } else {
            // Dropping after the target task
            // The target task will be before our dropped task (unless it's the dragged task itself)
            if (targetTaskId !== draggedTaskId) {
              beforeTaskId = targetTaskId;
            } else {
              // If dropping on itself, find the previous task
              let prevIndex = targetIndex - 1;
              while (prevIndex >= 0) {
                if (sortedTasks[prevIndex].task_id !== draggedTaskId) {
                  beforeTaskId = sortedTasks[prevIndex].task_id;
                  break;
                }
                prevIndex--;
              }
            }
            
            // Find the task that will be after our dropped task
            let searchIndex = targetIndex + 1;
            while (searchIndex < sortedTasks.length) {
              if (sortedTasks[searchIndex].task_id !== draggedTaskId) {
                afterTaskId = sortedTasks[searchIndex].task_id;
                break;
              }
              searchIndex++;
            }
          }
        }
      }
    } else if (sortedTasks.length > 0) {
      // Dropped at the end of the column
      // Find the last task that isn't the dragged task
      for (let i = sortedTasks.length - 1; i >= 0; i--) {
        if (sortedTasks[i].task_id !== draggedTaskId) {
          beforeTaskId = sortedTasks[i].task_id;
          break;
        }
      }
    }
    
    // Log the actual order keys for debugging
    const beforeTask = beforeTaskId ? tasks.find(t => t.task_id === beforeTaskId) : null;
    const afterTask = afterTaskId ? tasks.find(t => t.task_id === afterTaskId) : null;
    console.log('Drop position:', { 
      beforeTaskId, 
      beforeKey: beforeTask?.order_key,
      afterTaskId, 
      afterKey: afterTask?.order_key,
      draggedTaskId,
      draggedTaskKey: draggedTask?.order_key,
      targetStatusId: status.project_status_mapping_id,
      isDraggedTaskInSameStatus: sortedTasks.some(t => t.task_id === draggedTaskId),
      sortedTasksCount: sortedTasks.length,
      dropTargetElement: taskElement?.getAttribute('data-task-id')
    });
    
    // Validate that we don't have the same key for before and after
    if (beforeTask && afterTask && beforeTask.order_key === afterTask.order_key) {
      console.error('Invalid drop position: before and after keys are the same');
      return;
    }
    
    // Validate order: beforeKey should be less than afterKey when both exist
    if (beforeTask && afterTask && beforeTask.order_key && afterTask.order_key && 
        beforeTask.order_key >= afterTask.order_key) {
      console.error('Invalid drop position: before key is not less than after key');
      return;
    }
    
    // Call parent handler with new parameters
    onDrop(e, status.project_status_mapping_id, draggedTaskId, beforeTaskId, afterTaskId);
  };

  // Sort display tasks by order_key using standard string comparison
  // This ensures fractional-indexing keys are sorted correctly (e.g., 'Zz' < 'a0')
  const sortedTasks = [...displayTasks].sort((a, b) => {
    const keyA = a.order_key || '';
    const keyB = b.order_key || '';
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  });

  // Select-all state for this status column
  const statusTaskIds = displayTasks.map(t => t.task_id);
  const allTasksSelected = statusTaskIds.length > 0 && statusTaskIds.every(id => isSelected(id));
  const someTasksSelected = statusTaskIds.some(id => isSelected(id));

  // Helper to lighten hex color (for background)
  const lightenColor = (hex: string, percent: number) => {
    const num = parseInt(hex.replace('#', ''), 16);
    const r = Math.min(255, Math.floor((num >> 16) + (255 - (num >> 16)) * percent));
    const g = Math.min(255, Math.floor(((num >> 8) & 0x00FF) + (255 - ((num >> 8) & 0x00FF)) * percent));
    const b = Math.min(255, Math.floor((num & 0x0000FF) + (255 - (num & 0x0000FF)) * percent));
    return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
  };

  // Build inline styles for dynamic column width and optional configured color
  const columnStyle: React.CSSProperties = {
    width: `${columnWidth}px`,
    minWidth: `${columnWidth}px`,
    maxWidth: `${columnWidth}px`,
    ...(configuredColor ? {
      backgroundColor: isDark ? darkenColor(configuredColor, 0.75) : lightenColor(configuredColor, 0.85),
      borderColor: isDraggedOver ? undefined : (isDark ? darkenColor(configuredColor, 0.60) : lightenColor(configuredColor, 0.70))
    } : {})
  };

  return (
    <div
      className={`${styles.kanbanColumn} ${isRevealedHidden ? styles.revealedHiddenColumn : ''} ${configuredColor ? '' : backgroundColor} rounded-lg border-2 border-solid ${
        isDraggedOver ? 'border-[rgb(var(--color-primary-500))] ' + styles.dragOver : (configuredColor ? '' : borderColor)
      }`}
      style={columnStyle}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
    >
      {!hideHeader && (
        <div className={`font-bold ${zoomLevel <= 30 ? 'text-xs p-2' : 'text-sm p-3'} rounded-t-lg`}>
          <div className="flex items-center justify-between gap-toolbar">
            {statusTaskIds.length > 0 && (
              <Checkbox
                id={`select-status-column-${status.project_status_mapping_id}`}
                checked={allTasksSelected}
                indeterminate={someTasksSelected && !allTasksSelected}
                onChange={() => setTasksSelected(statusTaskIds, !allTasksSelected)}
                size="sm"
                containerClassName="flex-shrink-0"
                skipRegistration
              />
            )}
            <div
              className={`flex ${isRevealedHidden ? styles.revealedHiddenHeader : ''} ${configuredColor ? '' : darkBackgroundColor} ${zoomLevel <= 30 ? 'rounded-xl border px-2 py-1.5' : 'rounded-2xl border-2 ps-3 py-tile-y pe-4'} ${configuredColor ? '' : borderColor} shadow-sm items-center min-w-0 flex-1`}
              style={configuredColor ? {
                backgroundColor: isDark ? darkenColor(configuredColor, 0.60) : lightenColor(configuredColor, 0.70),
                borderColor: isDark ? darkenColor(configuredColor, 0.40) : lightenColor(configuredColor, 0.40)
              } : undefined}
            >
              <span className="flex-shrink-0">{statusIcon}</span>
              <span className={`${zoomLevel <= 30 ? 'ml-1.5 text-xs leading-tight' : 'ml-2'}`}>
                {status.custom_name || status.name}
              </span>
            </div>
            <div className={`${styles.statusHeader} flex-shrink-0 flex items-center`}>
              {!addCardHidden && <CreateButton
                id={`add-task-button-${status.status_id}`}
                collapse="always"
                onClick={() => onAddCard(status)}
                disabled={isAddingTask || !selectedPhase}
                className={zoomLevel <= 30 ? '!w-5 !h-5 !min-h-0 [&_svg]:h-3 [&_svg]:w-3' : '!w-6 !h-6 !min-h-0'}
                data-project-tree-data={JSON.stringify(projectTreeData)}
                label={t('projectDetail.addTask', 'Add task')}
              />}
              <span
                className={`${zoomLevel <= 30 ? 'text-[10px] px-1.5' : 'text-xs px-2'} font-medium py-0.5 rounded-full`}
                style={configuredColor ? {
                  backgroundColor: isDark ? darkenColor(configuredColor, 0.60) : lightenColor(configuredColor, 0.70),
                  color: isDark ? lightenColor(configuredColor, 0.40) : configuredColor
                } : undefined}
              >
                {displayTasks.length}
              </span>
              {onHideColumn && (
                <Button
                  id={`hide-column-button-${status.status_id}`}
                  variant="ghost"
                  size="sm"
                  onClick={() => onHideColumn(status)}
                  tooltipText={isRevealedHidden
                    ? t('projectDetail.showColumn', 'Show column')
                    : t('projectDetail.hideColumn', 'Hide column')}
                  tooltip={true}
                  className={`${zoomLevel <= 30 ? '!w-5 !h-5 !min-h-0' : '!w-6 !h-6 !min-h-0'} !p-0 !min-w-0 text-gray-400 hover:text-gray-600`}
                >
                  {isRevealedHidden
                    ? <Eye className={zoomLevel <= 30 ? 'w-3 h-3' : 'w-3.5 h-3.5'} />
                    : <EyeOff className={zoomLevel <= 30 ? 'w-3 h-3' : 'w-3.5 h-3.5'} />}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
      <div
        className={`${styles.kanbanTasks} ${styles.taskList}`}
        ref={tasksRef}
        data-kanban-column-tasks="true"
        style={{ gap: `${cardGap}px` }}
      >
        {sortedTasks.map((task): React.JSX.Element => {
          const taskType = taskTypes.find(t => t.type_key === task.task_type_key);
          const taskPriority = task.priority_id ? priorities.find(p => p.priority_id === task.priority_id) : undefined;
          return (
          <div key={task.task_id} data-task-id={task.task_id} className="relative">
            {/* Drop indicator before task. Absolutely positioned so it does not
                reflow the surrounding cards (which previously caused the drop
                target to flicker back and forth). Centred in the gap above the
                card via an inline offset. */}
            {dragOverTaskId === task.task_id && dropPosition === 'before' && (
              <div className={styles.dropIndicator} style={{ top: `-${cardGap / 2 + 1.5}px` }} />
            )}
            <TaskCard
              task={task}
              taskType={taskType}
              users={users}
              ticketLinks={ticketLinks[task.task_id] || []}
              taskResources={taskResources[task.task_id] || []}
              taskDependencies={taskDependencies[task.task_id]}
              taskTags={taskTags[task.task_id] || []}
              documentCount={taskDocumentCounts[task.task_id]}
              commentCount={taskCommentCounts[task.task_id]}
              externalLinks={taskLinkChips?.[task.task_id]}
              priority={taskPriority}
              isAnimating={animatingTasks.has(task.task_id)}
              searchQuery={searchQuery}
              searchCaseSensitive={searchCaseSensitive}
              searchWholeWord={searchWholeWord}
              zoomLevel={zoomLevel}
              onTaskSelected={onTaskSelected}
              onAssigneeChange={onAssigneeChange}
              onTeamAssign={onTeamAssign}
              teams={teams}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
              projectTreeData={projectTreeData}
              onMoveTaskClick={onMoveTaskClick}
              onDuplicateTaskClick={onDuplicateTaskClick}
              onEditTaskClick={onEditTaskClick}
              onDeleteTaskClick={onDeleteTaskClick}
              onTaskTagsChange={onTaskTagsChange}
              avatarUrls={avatarUrls}
              teamNames={teamNames}
              teamAvatarUrls={teamAvatarUrls}
            />
            {/* Drop indicator after task. Centred in the gap below the card so it
                lands on the same pixel as the next card's "before" indicator. */}
            {dragOverTaskId === task.task_id && dropPosition === 'after' && (
              <div className={styles.dropIndicator} style={{ bottom: `-${cardGap / 2 + 1.5}px` }} />
            )}
          </div>
        )})}
      </div>
    </div>
  );
};

export default StatusColumn;
