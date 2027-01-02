'use client';

import { useEffect, useState } from 'react';
import { useTruncationDetection } from '@alga-psa/ui/hooks';
import { IProjectTask, IProjectTicketLinkWithDetails, ITaskType, IProjectTaskDependency } from '@alga-psa/types';
import { IUserWithRoles } from '@alga-psa/types';
import { IPriority, IStandardPriority } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import { CheckSquare, Square, Ticket, MoreVertical, Move, Copy, Edit, Trash2, Bug, Sparkles, TrendingUp, Flag, BookOpen, Paperclip, Ban, GitBranch, Link2, Tag, MessageSquare, ClipboardList } from 'lucide-react';
import { extractTaskDescriptionText } from '../lib/taskRichText';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import UserAndTeamPicker from '@alga-psa/ui/components/UserAndTeamPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { getTeamAvatarUrlsBatchAction } from '@alga-psa/teams/actions';
import type { ITeam } from '@alga-psa/types';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import TeamAvatar from '@alga-psa/ui/components/TeamAvatar';
import { TagList } from '@alga-psa/ui/components';
import { TagManager } from '@alga-psa/tags/components';
import { Button } from '@alga-psa/ui/components/Button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@alga-psa/ui/components/DropdownMenu";
import styles from './ProjectDetail.module.css';
import { highlightSearchMatch } from '../lib/searchUtils';
import { calculateZoomScales } from './KanbanZoomControl';
import { useTranslation } from 'react-i18next';
import { useTaskTypeLabel } from '../lib/useTaskTypeLabel';
import type { TaskLinkChip } from '../lib/taskLinkChips';
import { ExternalLinkChips } from '@alga-psa/ui/components/externalLinks';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useTaskSelection } from './TaskSelectionContext';
import { useProjectDataSource } from '../context/ProjectDataSourceContext';

interface TaskCardProps {
  task: IProjectTask;
  users: IUserWithRoles[];
  taskType?: ITaskType;
  hasCriticalPath?: boolean;
  ticketLinks?: IProjectTicketLinkWithDetails[];
  taskResources?: any[];
  taskDependencies?: { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] };
  taskTags?: ITag[];
  documentCount?: number;
  commentCount?: number;
  /** Outside records that are this task, its origin first. */
  externalLinks?: TaskLinkChip[];
  priority?: IPriority | IStandardPriority;
  isAnimating?: boolean;
  searchQuery?: string;
  searchCaseSensitive?: boolean;
  searchWholeWord?: boolean;
  zoomLevel?: number;
  onTaskSelected: (task: IProjectTask) => void;
  onAssigneeChange: (taskId: string, newAssigneeId: string, newTaskName?: string) => void;
  onTeamAssign?: (taskId: string, teamId: string) => void | Promise<void>;
  teams?: ITeam[];
  onDragStart: (e: React.DragEvent, taskId: string) => void;
  onDragEnd: (e: React.DragEvent) => void;
  projectTreeData?: any[];
  onMoveTaskClick: (task: IProjectTask) => void;
  onDuplicateTaskClick: (task: IProjectTask) => void;
  onEditTaskClick: (task: IProjectTask) => void;
  onDeleteTaskClick: (task: IProjectTask) => void;
  onTaskTagsChange?: (taskId: string, tags: ITag[]) => void;
  avatarUrls?: Record<string, string | null>;
  teamNames?: Record<string, string>;
  teamAvatarUrls?: Record<string, string | null>;
}

const taskTypeIcons: Record<string, React.ComponentType<any>> = {
  task: ClipboardList,
  bug: Bug,
  feature: Sparkles,
  improvement: TrendingUp,
  epic: Flag,
  story: BookOpen
};

export const TaskCard: React.FC<TaskCardProps> = ({
  task,
  users,
  taskType,
  hasCriticalPath = false,
  ticketLinks,
  taskResources: providedTaskResources,
  taskDependencies,
  taskTags: providedTaskTags = [],
  documentCount: providedDocumentCount,
  commentCount = 0,
  externalLinks,
  priority,
  isAnimating = false,
  searchQuery = '',
  searchCaseSensitive = false,
  searchWholeWord = false,
  zoomLevel = 50,
  onTaskSelected,
  onAssigneeChange,
  onTeamAssign,
  teams = [],
  onDragStart,
  onDragEnd,
  projectTreeData,
  onMoveTaskClick,
  onDuplicateTaskClick,
  onEditTaskClick,
  onDeleteTaskClick,
  onTaskTagsChange,
  avatarUrls = {},
  teamNames = {},
  teamAvatarUrls = {},
}) => {
  const { t } = useTranslation(['features/projects', 'common']);
  const taskTypeLabel = useTaskTypeLabel();
  const projectSource = useProjectDataSource();
  // A non-native source admits status changes only: no assignment, tags, move, duplicate or delete from the card.
  const cardLocked = projectSource.kind !== 'native' || projectSource.screen.readOnly;
  const cardDragHidden = projectSource.screen.hideKanbanDrag || projectSource.screen.readOnly;
  // toLocaleDateString() with no locale follows the browser, not the app.
  const { formatDate } = useFormatters();
  const { isSelected, toggleTask, selectedTaskIds } = useTaskSelection();
  const selected = isSelected(task.task_id);
  // Use data from props — parent (StatusColumn) always provides arrays from batch-loaded data
  const [taskTickets, setTaskTickets] = useState<IProjectTicketLinkWithDetails[]>(
    task.ticket_links ?? ticketLinks ?? []
  );
  const [taskResources, setTaskResources] = useState<any[]>(
    task.resources ?? providedTaskResources ?? []
  );
  const [isDragging, setIsDragging] = useState(false);
  const [documentCount, setDocumentCount] = useState<number>(providedDocumentCount ?? 0);
  const [isDescriptionExpanded, setIsDescriptionExpanded] = useState(false);
  const [isTitleExpanded, setIsTitleExpanded] = useState(false);
  const [isTagsExpanded, setIsTagsExpanded] = useState(false);
  const { ref: descriptionRef, isTruncated: isDescriptionTruncated } = useTruncationDetection<HTMLParagraphElement>();
  const { ref: titleRef, isTruncated: isTitleTruncated } = useTruncationDetection<HTMLDivElement>();

  // Calculate zoom scales for dynamic sizing
  const zoomScales = calculateZoomScales(zoomLevel);
  const isCompact = zoomLevel <= 30;
  const useCollapsibleTags = zoomLevel <= 10; // Collapsible tags for compact (0) and one size up (10) only
  const taskTagsList = providedTaskTags || task.tags || [];
  const hasAnyTags = taskTagsList.length > 0;

  // Calculate tag size based on zoom level
  const getTagSize = (): 'sm' | 'md' | 'lg' => {
    if (zoomLevel <= 30) return 'sm';
    if (zoomLevel <= 70) return 'md';
    return 'lg';
  };
  const tagSize = getTagSize();

  const descriptionPlainText = extractTaskDescriptionText(task.description_rich_text ?? task.description);

  // Auto-expand description when search matches in description
  useEffect(() => {
    if (!searchQuery.trim() || !descriptionPlainText) {
      setIsDescriptionExpanded(false);
      return;
    }

    // Build regex for matching (same logic as filtering)
    const escapedQuery = searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = searchWholeWord ? `\\b${escapedQuery}\\b` : escapedQuery;
    const regex = new RegExp(pattern, searchCaseSensitive ? '' : 'i');

    // Auto-expand description if the match is in the description
    const matchesDescription = regex.test(descriptionPlainText);

    if (matchesDescription) {
      setIsDescriptionExpanded(true);
    } else {
      setIsDescriptionExpanded(false);
    }
  }, [searchQuery, searchCaseSensitive, searchWholeWord, descriptionPlainText]);

  // Update documentCount when providedDocumentCount changes
  useEffect(() => {
    if (providedDocumentCount !== undefined) {
      setDocumentCount(providedDocumentCount);
    }
  }, [providedDocumentCount]);

  const Icon = taskTypeIcons[task.task_type_key || 'task'] || ClipboardList;

  // Sync ticket links from props when they change
  useEffect(() => {
    const data = task.ticket_links ?? ticketLinks;
    if (data !== undefined) {
      setTaskTickets(data);
    }
  }, [task.task_id, task.ticket_links, ticketLinks]);

  // Sync task resources from props when they change
  useEffect(() => {
    const data = task.resources ?? providedTaskResources;
    if (data !== undefined) {
      setTaskResources(data);
    }
  }, [task.task_id, task.resources, providedTaskResources]);

  // Computed values - ensure we handle the loading state
  const checklistItems = task.checklist_items || [];
  const completedItems = checklistItems.filter(item => item.completed).length;
  const hasChecklist = checklistItems.length > 0;
  const allCompleted = hasChecklist && completedItems === checklistItems.length;

  const displayTickets = taskTickets;
  const completedTickets = displayTickets.filter(link => link.is_closed).length;
  const hasTickets = displayTickets.length > 0;
  const allTicketsCompleted = hasTickets && completedTickets === displayTickets.length;
  
  const displayResources = taskResources;

  const handleDragStart = (e: React.DragEvent) => {
    setIsDragging(true);
    onDragStart(e, task.task_id);
    
    // Add scroll zones indicator class to body
    document.body.classList.add('dragging-task');
    
    // Set data for transfer
    e.dataTransfer.setData('text/plain', task.task_id);
    e.dataTransfer.effectAllowed = 'move';
    
    // Set dragged element's height on the drag image
    if (e.target instanceof HTMLElement) {
      const rect = e.target.getBoundingClientRect();
      const dragImage = e.target.cloneNode(true) as HTMLElement;
      dragImage.style.width = `${rect.width}px`;
      dragImage.style.height = `${rect.height}px`;
      dragImage.style.transform = 'translateY(-1000px)';
      dragImage.classList.add('drag-image');

      // When dragging as part of a multi-selection, show a count badge on the drag image
      if (selected && selectedTaskIds.size > 1) {
        const badge = document.createElement('div');
        badge.textContent = String(selectedTaskIds.size);
        badge.style.position = 'absolute';
        badge.style.top = '-10px';
        badge.style.right = '-10px';
        badge.style.minWidth = '24px';
        badge.style.height = '24px';
        badge.style.padding = '0 6px';
        badge.style.borderRadius = '9999px';
        badge.style.background = 'rgb(var(--color-primary-500))';
        badge.style.color = '#fff';
        badge.style.fontSize = '12px';
        badge.style.fontWeight = '600';
        badge.style.display = 'flex';
        badge.style.alignItems = 'center';
        badge.style.justifyContent = 'center';
        badge.style.boxShadow = '0 1px 3px rgba(0,0,0,0.3)';
        dragImage.appendChild(badge);
      }

      document.body.appendChild(dragImage);
      e.dataTransfer.setDragImage(dragImage, rect.width / 2, rect.height / 2);
      setTimeout(() => document.body.removeChild(dragImage), 0);
    }
  };

  const handleDragEnd = (e: React.DragEvent) => {
    setIsDragging(false);
    onDragEnd(e);
    
    // Remove scroll zones indicator class from body
    document.body.classList.remove('dragging-task');
    
    // Clear data transfer
    e.dataTransfer.clearData();
  };

  const handleMoveClick = (event: Event) => {
    event.stopPropagation();
    console.log("Move task clicked:", task.task_id);
    onMoveTaskClick(task);
  };

  const handleDuplicateClick = (event: Event) => {
    event.stopPropagation();
    console.log("Duplicate task clicked:", task.task_id);
    onDuplicateTaskClick(task);
  };

  const handleEditClick = (event: Event) => {
    event.stopPropagation();
    console.log("Edit task clicked:", task.task_id);
    onEditTaskClick(task);
  };

  const handleDeleteClick = (event: Event) => {
    event.stopPropagation();
    console.log("Delete task clicked:", task.task_id);
    onDeleteTaskClick(task);
  };

  return (
    <div
      draggable={!cardDragHidden}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragOver={(e) => e.preventDefault()} // Allow drop
      onClick={() => {
        // Log that we're using cached project tree data when selecting a task
        console.log('Using cached project tree data when selecting task for editing');
        onTaskSelected(task);
      }}
      className={`${styles.taskCard} relative bg-[rgb(var(--color-card))] ${zoomScales.cardPadding} rounded-lg card-elevated card-elevated-hover cursor-pointer border flex flex-col ${zoomScales.cardGap} ${
        selected ? 'border-primary-500 ring-2 ring-primary-500' : 'border-gray-200'
      } ${
        isDragging ? styles.dragging : ''
      } ${isAnimating ? styles.entering : ''}`}
      aria-grabbed={isDragging}
      aria-label={t('projectDetail.taskCardAria', 'Task: {{taskName}}. Drag to reorder or use menu for actions.', {
        taskName: task.task_name,
      })}
    >
      {/* Selection checkbox */}
      <div
        className={`absolute ${zoomLevel <= 15 ? 'top-1 left-1' : 'top-1.5 left-2'} z-10 flex items-center`}
        onClick={(e) => e.stopPropagation()}
      >
        <Checkbox
          id={`task-select-${task.task_id}`}
          checked={selected}
          onChange={() => toggleTask(task.task_id)}
          aria-label={t('projectDetail.selectTaskAria', 'Select task {{taskName}}', { taskName: task.task_name })}
          className={`cursor-pointer ${zoomLevel <= 15 ? 'h-3 w-3' : ''}`}
        />
      </div>

      {/* Task type indicator */}
      <div className={`absolute ${zoomLevel <= 15 ? 'top-1 right-6' : 'top-2 right-8'}`} title={taskTypeLabel(taskType, task.task_type_key)}>
        <Icon
          className={zoomLevel <= 15 ? 'w-3 h-3' : 'w-4 h-4'}
          style={{ color: taskType?.color || '#6B7280' }}
        />
      </div>

      {/* Header strip — clicks here (around the checkbox / action menu) should not open the task */}
      <div
        className={`absolute top-0 left-0 right-0 cursor-default ${zoomLevel <= 15 ? 'h-5' : 'h-control'}`}
        onClick={(e) => e.stopPropagation()}
        aria-hidden="true"
      />

      {/* Action Menu Button */}
      <div className={`absolute ${zoomLevel <= 15 ? 'top-0.5 right-0.5' : 'top-1 right-1'} z-10`}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
            <Button id={`task-actions-${task.task_id}`} variant="ghost" size="icon-xs">
              <MoreVertical className={zoomLevel <= 15 ? 'h-3 w-3' : 'h-4 w-4'} />
              <span className="sr-only">{t('projectDetail.taskActions', 'Task actions')}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            {!cardLocked && <DropdownMenuItem onSelect={handleMoveClick}>
              <Move className="mr-toolbar h-4 w-4" />
              <span>{t('projectDetail.moveTaskTitle', 'Move task')}</span>
            </DropdownMenuItem>}
            {!cardLocked && <DropdownMenuItem onSelect={handleDuplicateClick}>
              <Copy className="mr-toolbar h-4 w-4" />
              <span>{t('dialogs.duplicateTask.title', 'Duplicate task')}</span>
            </DropdownMenuItem>}
            <DropdownMenuItem onSelect={handleEditClick}>
              <Edit className="mr-toolbar h-4 w-4" />
              <span>{t('taskForm.editTitle', 'Edit task')}</span>
            </DropdownMenuItem>
            {!cardLocked && <DropdownMenuItem onSelect={handleDeleteClick} className="text-destructive focus:text-destructive focus:bg-destructive/10">
              <Trash2 className="mr-toolbar h-4 w-4" />
              <span>{t('projectDetail.deleteTaskTitle', 'Delete task')}</span>
            </DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className={`${isCompact ? '' : 'mb-fact'} w-full px-fact`}>
        <div className="flex items-center gap-toolbar">
          <div
            ref={titleRef}
            className={`font-semibold ${zoomScales.titleSize} flex-1 ${!isTitleExpanded ? 'line-clamp-4' : ''}`}
          >
            {highlightSearchMatch(task.task_name, searchQuery, searchCaseSensitive, searchWholeWord)}
          </div>
          {priority && (
            <div className="flex items-center gap-toolbar flex-shrink-0">
              <div
                className={`${zoomLevel <= 15 ? 'w-2 h-2' : 'w-3 h-3'} rounded-full`}
                style={{ backgroundColor: priority.color || '#6B7280' }}
                title={t('projectDetail.priorityLevel', 'Priority level: {{priority}}', {
                  priority: priority.priority_name,
                })}
              />
              {zoomLevel > 15 && (
                <span className={`${zoomScales.metaSize} text-gray-600`}>{priority.priority_name}</span>
              )}
            </div>
          )}
        </div>
        {(isTitleTruncated || isTitleExpanded) && (
          <Button
            id={`toggle-title-${task.task_id}`}
            variant="ghost"
            size="inline"
            className={`${zoomScales.metaSize} text-[rgb(var(--color-primary-600))] hover:text-[rgb(var(--color-primary-700))] font-medium w-auto ${isCompact ? '' : 'mt-fact'}`}
            onClick={(e) => {
              e.stopPropagation();
              setIsTitleExpanded(!isTitleExpanded);
            }}
          >
            {isTitleExpanded
              ? t('projectDetail.seeLess', 'See less')
              : t('projectDetail.seeMore', 'See more')}
          </Button>
        )}
      </div>
      {descriptionPlainText && zoomScales.showDescription && (
        <div className={isCompact ? 'mb-title' : 'mb-head'}>
          <p
            ref={descriptionRef}
            className={`${zoomScales.descSize} text-gray-600 ${!isDescriptionExpanded ? 'line-clamp-2' : ''}`}
          >
            {highlightSearchMatch(descriptionPlainText, searchQuery, searchCaseSensitive, searchWholeWord)}
          </p>
          {(isDescriptionTruncated || isDescriptionExpanded) && (
            <Button
              id={`toggle-desc-${task.task_id}`}
              variant="ghost"
              size="inline"
              className={`${zoomScales.metaSize} text-[rgb(var(--color-primary-600))] hover:text-[rgb(var(--color-primary-700))] font-medium w-auto ${isCompact ? '' : 'mt-fact'}`}
              onClick={(e) => {
                e.stopPropagation();
                setIsDescriptionExpanded(!isDescriptionExpanded);
              }}
            >
              {isDescriptionExpanded
                ? t('projectDetail.seeLess', 'See less')
                : t('projectDetail.seeMore', 'See more')}
            </Button>
          )}
        </div>
      )}
      <div className="flex items-center gap-toolbar">
        {cardLocked ? (() => {
          const assignee = task.assigned_to ? users.find(u => u.user_id === task.assigned_to) : null;
          const assigneeName = assignee ? `${assignee.first_name} ${assignee.last_name}` : '';
          return assignee ? (
            <UserAvatar
              userId={assignee.user_id}
              userName={assigneeName}
              avatarUrl={avatarUrls[assignee.user_id] ?? null}
              size={zoomLevel <= 30 ? 'xs' : 'sm'}
            />
          ) : null;
        })() : <div onClick={(e) => e.stopPropagation()}>
          <UserAndTeamPicker
            value={task.assigned_to || ''}
            onValueChange={(newAssigneeId: string) => onAssigneeChange(task.task_id, newAssigneeId)}
            onTeamSelect={onTeamAssign ? (teamId: string) => onTeamAssign(task.task_id, teamId) : undefined}
            size={zoomLevel <= 30 ? 'xs' : 'sm'}
            users={users.filter(u =>
              !displayResources.some(r => r.additional_user_id === u.user_id)
            )}
            teams={teams}
            getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
            getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
            initialUserAvatarUrls={avatarUrls}
            initialTeamAvatarUrls={teamAvatarUrls}
          />
        </div>}
        {task.assigned_team_id && teamNames[task.assigned_team_id] && (
          <Tooltip content={teamNames[task.assigned_team_id]}>
            <span className="inline-flex items-center cursor-help">
              <TeamAvatar
                teamId={task.assigned_team_id}
                teamName={teamNames[task.assigned_team_id]}
                avatarUrl={teamAvatarUrls[task.assigned_team_id] ?? null}
                size="xs"
              />
            </span>
          </Tooltip>
        )}
        {displayResources.length > 0 && (
          <Tooltip
            content={
              <div className="text-xs space-y-fact">
                <div className="font-medium text-gray-300 mb-label">{t('taskForm.additionalAgentsLabel', 'Additional agents')}:</div>
                {displayResources.map((resource, i) => {
                  const resourceUser = users.find(u => u.user_id === resource.additional_user_id);
                  const userName = resourceUser ? `${resourceUser.first_name} ${resourceUser.last_name}` : t('projectDetail.unknownUser', 'Unknown');
                  return (
                    <div key={i} className="flex items-center gap-toolbar">
                      <UserAvatar
                        userId={resource.additional_user_id}
                        userName={userName}
                        avatarUrl={avatarUrls[resource.additional_user_id] ?? null}
                        size="xs"
                      />
                      <span>
                        {userName}
                        {resource.role && <span className="text-gray-400"> ({resource.role})</span>}
                      </span>
                    </div>
                  );
                })}
              </div>
            }
          >
            <span
              className={`font-medium cursor-help rounded ${zoomLevel <= 30 ? 'text-[10px] px-fact py-title' : 'text-xs px-fact py-title'}`}
              style={{
                color: 'rgb(var(--color-primary-500))',
                backgroundColor: 'rgb(var(--color-primary-50))'
              }}
            >
              +{displayResources.length}
            </span>
          </Tooltip>
        )}
      </div>
      <div className={`flex items-center justify-between ${zoomScales.metaSize} text-gray-500`}>
        <div className="flex items-center gap-toolbar">
          {task.start_date && task.due_date ? (
            // A dated span reads as a range; the "Due" label would mislabel its start.
            <span className='bg-primary-100 p-fact rounded-md'>
              {formatDate(new Date(task.start_date), { month: 'short', day: 'numeric' })}
              {' – '}
              {formatDate(new Date(task.due_date), { dateStyle: 'medium' })}
            </span>
          ) : task.due_date ? (
            <>{zoomLevel > 30 && `${t('projectDetail.dueLabel', 'Due')}: `}<span className='bg-primary-100 p-fact rounded-md'>{formatDate(new Date(task.due_date), { dateStyle: 'medium' })}</span></>
          ) : task.start_date ? (
            <>{zoomLevel > 30 && `${t('projectDetail.startsLabel', 'Starts')}: `}<span className='bg-primary-100 p-fact rounded-md'>{formatDate(new Date(task.start_date), { dateStyle: 'medium' })}</span></>
          ) : (
            zoomLevel > 30 && <>{t('projectDetail.noDueDate', 'No due date')}</>
          )}
        </div>
        <div className="flex items-center gap-toolbar">
          {hasChecklist && (
            <Tooltip
              content={
                <div className="text-xs space-y-fact max-w-xs">
                  <div className="font-medium text-gray-300 mb-label">{t('projectDetail.checklistItems', 'Checklist items:')}</div>
                  {checklistItems.map((item, i) => (
                    <div key={i} className="flex items-center gap-toolbar">
                      <CheckSquare className={`h-3 w-3 ${item.completed ? 'text-green-400' : 'text-gray-400'}`} />
                      <span className={item.completed ? 'line-through text-gray-400' : ''}>{item.item_name}</span>
                    </div>
                  ))}
                </div>
              }
            >
              <div className={`flex items-center gap-toolbar cursor-help ${allCompleted ? 'bg-success/10 text-success' : 'text-gray-500 dark:text-[rgb(var(--color-text-400))]'} px-inset-x py-fact rounded`}>
                {allCompleted ? (
                  <CheckSquare className="w-3 h-3" />
                ) : (
                  <Square className="w-3 h-3" />
                )}
                <span>{completedItems}/{checklistItems.length}</span>
              </div>
            </Tooltip>
          )}
          {taskTickets !== null && displayTickets.length > 0 && (
            <div className="flex items-center gap-toolbar text-gray-500 dark:text-[rgb(var(--color-text-600))] px-inset-x py-fact rounded bg-gray-50 dark:bg-[rgb(var(--color-border-100))]">
              <Ticket className="w-3 h-3" />
              <span>{displayTickets.length}</span>
            </div>
          )}
          {documentCount > 0 && (
            <div className="flex items-center gap-toolbar text-gray-500 dark:text-[rgb(var(--color-text-600))] px-inset-x py-fact rounded bg-gray-50 dark:bg-[rgb(var(--color-border-100))]">
              <Paperclip className="w-3 h-3" />
              <span>{documentCount}</span>
            </div>
          )}
          {commentCount > 0 && (
            <div className="flex items-center gap-toolbar text-gray-500 dark:text-[rgb(var(--color-text-600))] px-inset-x py-fact rounded bg-gray-50 dark:bg-[rgb(var(--color-border-100))]">
              <MessageSquare className="w-3 h-3" />
              <span>{commentCount}</span>
            </div>
          )}
          {/* Dependencies indicator */}
          {taskDependencies && (taskDependencies.predecessors.length > 0 || taskDependencies.successors.length > 0) && (
            <Tooltip
              content={
                <div className="text-xs space-y-head min-w-[220px]">
                  {taskDependencies.predecessors.length > 0 && (
                    <div>
                      <div className="font-medium text-gray-300 mb-label">{t('taskDependencies.dependsOn', 'Depends on:')}</div>
                      {taskDependencies.predecessors.map((d, i) => {
                        const isBlocking = d.dependency_type === 'blocks' || d.dependency_type === 'blocked_by';
                        return (
                          <div key={i} className="flex items-center gap-toolbar ml-toolbar">
                            <span className={isBlocking ? 'text-orange-400' : 'text-blue-400'}>
                              {isBlocking ? <Ban className="h-3 w-3" /> : <GitBranch className="h-3 w-3" />}
                            </span>
                            <span>{d.predecessor_task?.task_name || t('taskDependencies.unknownTask', 'Unknown task')}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {taskDependencies.successors.length > 0 && (
                    <div>
                      <div className="font-medium text-gray-300 mb-label">{t('projectDetail.blocksLabel', 'Blocks:')}</div>
                      {taskDependencies.successors.map((d, i) => {
                        const isBlocking = d.dependency_type === 'blocks' || d.dependency_type === 'blocked_by';
                        return (
                          <div key={i} className="flex items-center gap-toolbar ml-toolbar">
                            <span className={isBlocking ? 'text-red-400' : 'text-blue-400'}>
                              {isBlocking ? <Ban className="h-3 w-3" /> : <GitBranch className="h-3 w-3" />}
                            </span>
                            <span>{d.successor_task?.task_name || t('taskDependencies.unknownTask', 'Unknown task')}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              }
            >
              <div className={`flex items-center gap-toolbar px-inset-x py-fact rounded ${
                taskDependencies.predecessors.some(d => d.dependency_type === 'blocks' || d.dependency_type === 'blocked_by') ||
                taskDependencies.successors.some(d => d.dependency_type === 'blocks' || d.dependency_type === 'blocked_by')
                  ? 'bg-destructive/10 text-destructive'
                  : 'bg-primary/10 text-primary'
              }`}>
                {taskDependencies.predecessors.some(d => d.dependency_type === 'blocks' || d.dependency_type === 'blocked_by') ||
                 taskDependencies.successors.some(d => d.dependency_type === 'blocks' || d.dependency_type === 'blocked_by')
                  ? <Ban className="w-3 h-3" />
                  : <GitBranch className="w-3 h-3" />
                }
                <span>{taskDependencies.predecessors.length + taskDependencies.successors.length}</span>
              </div>
            </Tooltip>
          )}
        </div>
      </div>
      
      {/* On its own line: beside the badges there is no room for the key. */}
      {externalLinks && externalLinks.length > 0 && (
        <ExternalLinkChips id={`task-card-${task.task_id}-external-link`} links={externalLinks} max={1} short />
      )}

      {/* Tags at the very bottom */}
      <div className={isCompact ? '' : 'mt-head'} onClick={(e) => e.stopPropagation()}>
        {useCollapsibleTags ? (
          // Compact/small mode: show toggle if there are tags
          hasAnyTags && (
            <div>
              {!isTagsExpanded ? (
                <Button
                  id={`show-tags-${task.task_id}`}
                  variant="ghost"
                  size="inline"
                  className={`flex items-center text-gray-500 hover:text-gray-700 transition-colors w-auto ${isCompact ? 'text-[10px]' : 'text-xs'}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsTagsExpanded(true);
                  }}
                >
                  <Tag className={isCompact ? 'w-3 h-3' : 'w-3.5 h-3.5'} />
                  <span>{taskTagsList.length}</span>
                </Button>
              ) : (
                <div className="space-y-fact">
                  <Button
                    id={`hide-tags-${task.task_id}`}
                    variant="ghost"
                    size="inline"
                    className={`text-gray-400 hover:text-gray-600 transition-colors w-auto ${isCompact ? 'text-[10px]' : 'text-xs'}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsTagsExpanded(false);
                    }}
                  >
                    {t('projectDetail.hideTags', 'Hide tags')}
                  </Button>
                  {onTaskTagsChange && !cardLocked && task.task_id ? (
                    <TagManager
                      id={`task-tags-${task.task_id}`}
                      entityId={task.task_id}
                      entityType="project_task"
                      initialTags={taskTagsList}
                      onTagsChange={(tags) => {
                        onTaskTagsChange(task.task_id, tags);
                      }}
                      size={tagSize}
                    />
                  ) : (
                    <TagList
                      tags={taskTagsList}
                      maxDisplay={3}
                      allowColorEdit={false}
                      size={tagSize}
                    />
                  )}
                </div>
              )}
            </div>
          )
        ) : (
          // Normal mode: always show TagManager or TagList
          onTaskTagsChange && !cardLocked && task.task_id ? (
            <TagManager
              id={`task-tags-${task.task_id}`}
              entityId={task.task_id}
              entityType="project_task"
              initialTags={taskTagsList}
              onTagsChange={(tags) => {
                onTaskTagsChange(task.task_id, tags);
              }}
              size={tagSize}
            />
          ) : (
            hasAnyTags && (
              <TagList
                tags={taskTagsList}
                maxDisplay={3}
                allowColorEdit={false}
                size={tagSize}
              />
            )
          )
        )}
      </div>
      
      {/* Critical path indicator */}
      {hasCriticalPath && (
        <div className="absolute bottom-1 right-1">
          <Badge className="text-orange-600 bg-orange-50 border-transparent">{t('projectDetail.criticalPath', 'Critical path')}</Badge>
        </div>
      )}
    </div>
  );
};

export default TaskCard;
