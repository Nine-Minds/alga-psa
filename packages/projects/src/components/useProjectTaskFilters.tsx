import { useMemo } from 'react';
import type { IPriority, IStandardPriority, ITag, ITaskType, ITeam, IUserWithRoles } from '@alga-psa/types';
import { assigneeFilter, selectFilter, splitAssignees, tagsFilter, toggleFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { getTeamAvatarUrlsBatchAction } from '@alga-psa/teams/actions';
import { BookOpen, Bug, ClipboardList, Flag, Sparkles, TrendingUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useTaskTypeLabel } from '../lib/useTaskTypeLabel';

const taskTypeIcons: Record<string, React.ComponentType<{ className?: string; style?: React.CSSProperties }>> = {
  task: ClipboardList,
  bug: Bug,
  feature: Sparkles,
  improvement: TrendingUp,
  epic: Flag,
  story: BookOpen
};

/** Say how the text and the assignee are matched. Alone they filter nothing. */
const MATCH_SWITCHES = ['wholeWord', 'caseSensitive', 'primaryAssignee'];

const hasOneAgent = (assignee: unknown) => splitAssignees((assignee ?? []) as string[]).userIds.length === 1;

/**
 * The task filters of a project. The board, the list and the timeline share them, so a change of
 * view keeps them. `criteria` goes to the shared predicate in lib/taskFilters.
 * `hasActiveFilters` tells the timeline whether tasks are filtered out at all.
 */
export function useProjectTaskFilters({ tags, users, teams, priorities, taskTypes }: {
  tags: ITag[];
  users: IUserWithRoles[];
  teams: ITeam[];
  priorities: (IPriority | IStandardPriority)[];
  taskTypes: ITaskType[];
}) {
  const { t } = useTranslation(['features/projects', 'common']);
  const taskTypeLabel = useTaskTypeLabel();
  const list = useListController({
    id: 'project-tasks',
    search: { placeholder: t('projectDetail.searchTasksPlaceholder', 'Search tasks...'), onEveryKey: true },
    filters: [
      toggleFilter({ key: 'wholeWord', name: t('projectDetail.wholeWord', 'Whole word') }),
      toggleFilter({ key: 'caseSensitive', name: t('projectDetail.caseSensitive', 'Case sensitive') }),
      tagsFilter({ key: 'tags', name: t('taskForm.tagsTitle', 'Tags'), tags }),
      assigneeFilter({
        key: 'assignee',
        name: t('tasks.assignee', 'Assignee'),
        unassigned: t('tasks.unassigned', 'Unassigned'),
        users,
        teams,
        getUserAvatarUrlsBatch: getUserAvatarUrlsBatchAction,
        getTeamAvatarUrlsBatch: getTeamAvatarUrlsBatchAction,
      }),
      toggleFilter({
        key: 'primaryAssignee',
        name: t('projectDetail.primaryAssigneeFilter', 'Primary assignee only'),
        usable: (values) => hasOneAgent(values.assignee),
      }),
      selectFilter({
        key: 'priority',
        name: t('projectDetail.priority', 'Priority'),
        all: 'all',
        optionsLoadLater: true,
        options: [
          { value: 'all', label: t('taskTicketLinks.allPriorities', 'All priorities') },
          ...priorities.map((priority) => ({ value: priority.priority_id, label: priority.priority_name, color: priority.color })),
        ],
      }),
      selectFilter({
        key: 'type',
        name: t('projectDetail.taskType', 'Task type'),
        all: 'all',
        optionsLoadLater: true,
        options: [
          { value: 'all', label: t('projectDetail.allTypes', 'All types') },
          ...taskTypes.map((taskType) => {
            const Icon = taskTypeIcons[taskType.type_key] || ClipboardList;
            return {
              value: taskType.type_key,
              label: taskTypeLabel(taskType),
              icon: <Icon className="h-4 w-4 shrink-0" style={{ color: taskType.color || '#6B7280' }} />,
            };
          }),
        ],
      }),
    ],
    // "Primary assignee only" speaks of one agent.
    adjust: (next) => (next.primaryAssignee && !hasOneAgent(next.assignee) ? { ...next, primaryAssignee: false } : next),
    address: { prefix: 'tasks.' },
  });

  const { search, values } = list.query;
  const criteria = useMemo(() => {
    const { userIds, teamIds, unassigned } = splitAssignees(values.assignee);
    return {
      searchQuery: search,
      searchWholeWord: values.wholeWord,
      searchCaseSensitive: values.caseSensitive,
      priorityId: values.priority,
      taskTypeKey: values.type,
      tags: values.tags,
      agentIds: userIds,
      teamIds,
      includeUnassigned: unassigned,
      primaryAgentOnly: values.primaryAssignee,
    };
  }, [search, values]);

  const hasActiveFilters = search.trim() !== '' || list.filters.some(({ filter, active }) => active && !MATCH_SWITCHES.includes(filter.key));

  return { list, criteria, hasActiveFilters };
}
