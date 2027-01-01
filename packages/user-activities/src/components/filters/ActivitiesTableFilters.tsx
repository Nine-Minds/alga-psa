'use client';

import React, { useImperativeHandle, useMemo } from 'react';
import {
  ActivityFilters as ActivityFiltersType,
  ActivityType,
  IPriority,
  IStatus,
  ITag,
  ProjectWithPhases,
} from "@alga-psa/types";

import { keepSavedViewsInAddress } from '@alga-psa/list-views';
import { ListViewMenu } from '@alga-psa/list-views/components';
import type { ListColumnsController } from '@alga-psa/list-views/hooks';
import { ListFilterToolbar } from "@alga-psa/ui/components/ListFilterToolbar";
import {
  clientsFilter,
  customFilter,
  dateRangeFilter,
  multiSelectFilter,
  selectFilter,
  tagsFilter,
  toggleFilter,
} from "@alga-psa/ui/components/ListFilters";
import { TagFilter } from "@alga-psa/ui/components/tags/TagFilter";
import TreeSelect, { TreeSelectOption } from "@alga-psa/ui/components/TreeSelect";
import { useClientPickerSearch } from "@alga-psa/ui/context";
import { useListController } from "@alga-psa/ui/hooks/useListController";
import { dateToString } from "@alga-psa/ui/lib/dateInput";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { textListParam } from "@alga-psa/ui/lib/listAddress";
import {
  ACTIVITY_LIST_ADDRESS,
  activityFiltersFromAddress,
  applyActivityFilterValues,
  DEFAULT_ACTIVITY_FILTER_VALUES,
  LEFT_OUT,
  toActivityFilterValues,
} from '../../lib/activityFilterValues';
import type { ActivityListViews } from '../../hooks/useActivityListViews';
import { DEFAULT_TABLE_TYPES } from '../constants';

const PRIORITY_FILTERABLE_TYPES = new Set<string>([ActivityType.TICKET, ActivityType.PROJECT_TASK]);

type ProjectNodeType = 'project' | 'phase' | 'status';

interface ActivitiesTableFiltersProps {
  filters: ActivityFiltersType;
  onChange: (filters: ActivityFiltersType) => void;
  /** The page address was changed from outside. See `ActivityFilterState.setAddressFilters`. */
  onAddress: (filters: ActivityFiltersType | null) => void;
  /** False for filters of this visit only ("View all"): they stay out of the page address. */
  inAddress: boolean;
  /** The saved views, for a person who may use them. */
  views?: ActivityListViews;
  /** Given where the flat table is shown: the cards and the groups have no columns. */
  columns?: ListColumnsController;
  priorities?: IPriority[];
  projects?: ProjectWithPhases[];
  boards?: Array<{ board_id?: string; board_name?: string }>;
  ticketStatuses?: IStatus[];
  ticketTags?: ITag[];
  projectTaskTags?: ITag[];
  /**
   * Per-list "not loaded yet" flags (from `useActivityFilterOptions`). A list that is loading keeps
   * its control in the row, disabled and saying "Loading…"; a control hides only once its list has
   * loaded empty. The flags a list has no control for (priorities) are ignored.
   */
  loading?: Partial<Record<'projects' | 'boards' | 'ticketStatuses' | 'ticketTags' | 'projectTaskTags', boolean>>;
}

// Deduplicate statuses by name, optionally scoped to a board
function buildUniqueStatusOptions(
  statuses: IStatus[],
  boardId?: string
): Array<{ value: string; label: string }> {
  const seen = new Map<string, string>(); // name → first status_id
  for (const s of statuses) {
    if (boardId && s.board_id !== boardId) continue;
    if (!seen.has(s.name)) {
      seen.set(s.name, s.status_id);
    }
  }
  return Array.from(seen.entries()).map(([name, id]) => ({
    value: id,
    label: name,
  }));
}

// Collect all status_ids that share a name (for cross-board filtering)
function getStatusIdsByName(statuses: IStatus[], statusId: string): string[] {
  const target = statuses.find((s) => s.status_id === statusId);
  if (!target) return [statusId];
  return statuses
    .filter((s) => s.name === target.name)
    .map((s) => s.status_id);
}

const isLeftOut = (chosen: string) => chosen.startsWith(LEFT_OUT);
const idOf = (chosen: string) => (isLeftOut(chosen) ? chosen.slice(LEFT_OUT.length) : chosen);

/** Entries of a list or a tree to show or to leave out. The value is described in `ActivityFilterValues`. */
function treeFilter<const K extends string, T extends string>({ key, name, searchPlaceholder, options, text, sameAs = (id) => [id] }: {
  key: K;
  name: string;
  searchPlaceholder: string;
  options: TreeSelectOption<T>[];
  /** What the control and the chip say about the choice. */
  text: (included: string[], excluded: string[]) => string;
  /** All ids that are chosen together with this one. */
  sameAs?: (id: string) => string[];
}) {
  const valueText = (value: string[]) =>
    text(value.filter((chosen) => !isLeftOut(chosen)), value.filter(isLeftOut).map(idOf));
  const marked = (nodes: TreeSelectOption<T>[], value: string[]): TreeSelectOption<T>[] => nodes.map((node) => ({
    ...node,
    selected: value.includes(node.value),
    excluded: value.includes(`${LEFT_OUT}${node.value}`),
    ...(node.children ? { children: marked(node.children, value) } : {}),
  }));
  return customFilter({
    ...textListParam,
    key,
    name,
    defaultValue: [] as string[],
    valueText,
    texts: [name, '0000000000000000'],
    render: ({ id, value, onChange }) => (
      <div id={id}>
        <TreeSelect<T>
          options={marked(options, value)}
          value=""
          onValueChange={(picked, _type, excluded) => {
            if (!picked) {
              onChange([]);
              return;
            }
            const ids = sameAs(picked);
            const signed = ids.map((other) => (excluded ? `${LEFT_OUT}${other}` : other));
            const rest = value.filter((chosen) => !ids.includes(idOf(chosen)));
            onChange(signed.some((chosen) => value.includes(chosen)) ? rest : [...rest, ...signed]);
          }}
          placeholder={valueText(value) || name}
          multiSelect
          showExclude
          showReset
          allowEmpty
          showSearch
          searchPlaceholder={searchPlaceholder}
          modeToggle
          // Never some to show and others to leave out at once.
          onModeChange={(mode) => onChange(value.filter((chosen) => isLeftOut(chosen) === (mode === 'exclude')))}
        />
      </div>
    ),
  });
}

/**
 * The place of a list control whose options have not arrived. Same key and value as the control
 * it stands in for, so a saved or addressed choice survives the wait; the control is disabled and says `label`.
 */
function loadingFilter<const K extends string>({ key, name, label, control }: {
  key: K;
  name: string;
  label: string;
  control: 'tree' | 'tags';
}) {
  return customFilter({
    ...textListParam,
    key,
    name,
    defaultValue: [] as string[],
    valueText: (value: string[]) => (value.length > 0 ? '…' : ''),
    texts: [name, label],
    render: ({ id }) => control === 'tags' ? (
      <TagFilter id={id} disabled tags={[]} selectedTags={[]} onToggleTag={() => {}} onClearTags={() => {}}
        triggerLabel={label} triggerClassName="w-full justify-start" />
    ) : (
      <div id={id}>
        <TreeSelect<string> options={[]} value="" disabled placeholder={label} onValueChange={() => {}} />
      </div>
    ),
  });
}

/** Tags by id. `tags` has one entry for every item with the tag; the picker shows each text once. */
function tagIdsFilter<const K extends string>({ key, name, tags }: { key: K; name: string; tags: ITag[] }) {
  const byText = tagsFilter({ key, name, tags: [...new Map([...tags].reverse().map((tag) => [tag.tag_text, tag])).values()].reverse() });
  const textOf = (id: string) => tags.find((tag) => tag.tag_id === id)?.tag_text;
  return {
    ...byText,
    valueText: (value: string[]) => value.map((id) => textOf(id) ?? '…').join(', '),
    render: ({ value, onChange, ...control }: Parameters<typeof byText.render>[0]) => byText.render({
      ...control,
      value: value.map((id) => textOf(id) ?? id),
      onChange: (texts) => onChange(texts.map((text) =>
        value.find((id) => textOf(id) === text) ?? tags.find((tag) => tag.tag_text === text)?.tag_id ?? text)),
    }),
  };
}

export function ActivitiesTableFilters({
  filters,
  onChange,
  onAddress,
  inAddress,
  views,
  columns,
  priorities = [],
  projects = [],
  boards = [],
  ticketStatuses = [],
  ticketTags = [],
  projectTaskTags = [],
  loading = {},
}: ActivitiesTableFiltersProps) {
  const { t } = useTranslation('msp/user-activities');
  const loadingLabel = t('filters.placeholders.loadingOptions', { defaultValue: 'Loading…' });
  const values = useMemo(() => toActivityFilterValues(filters), [filters]);

  const hasTickets = values.types.includes(ActivityType.TICKET);
  const hasProjectTasks = values.types.includes(ActivityType.PROJECT_TASK);
  // Opportunity steps ride the Schedule source, so their scope filter is only
  // meaningful while Schedule activities are shown.
  const hasSchedule = values.types.includes(ActivityType.SCHEDULE);
  const hasPriorityFilter =
    values.types.length === 1 && PRIORITY_FILTERABLE_TYPES.has(values.types[0]) && priorities.length > 0;
  // The client filter searches on the server through the searcher the MSP shell supplies; without one
  // (no provider mounted) the filter is hidden rather than loading a client list.
  const { searchClients } = useClientPickerSearch();

  // -------- What a choice is called ----------------------------------------

  const excluding = (names: string[]) => (names.length === 0 ? '' : names.length === 1
    ? t('filters.summary.excludingName', { name: names[0], defaultValue: 'excl {{name}}' })
    : t('filters.summary.excludingCount', { count: names.length, defaultValue: 'excl {{count}}' }));
  const joined = (...parts: string[]) => parts.filter(Boolean).join(', ');
  const count = {
    boards: (n: number) => t('filters.summary.boards', { count: n, defaultValue: '{{count}} boards' }),
    statuses: (n: number) => t('filters.summary.statuses', { count: n, defaultValue: '{{count}} statuses' }),
    projects: (n: number) => t('filters.summary.projects', { count: n, defaultValue: '{{count}} projects' }),
    phases: (n: number) => t('filters.summary.phases', { count: n, defaultValue: '{{count}} phases' }),
  };
  const boardNames = (ids: string[]) => ids.map((id) => boards.find((b) => b.board_id === id)?.board_name ?? '…');
  const statusNames = (ids: string[]) =>
    [...new Set(ids.map((id) => ticketStatuses.find((s) => s.status_id === id)?.name ?? '…'))];

  const boardText = (included: string[], excluded: string[]) => {
    const names = boardNames(included);
    return joined(names.length > 1 ? count.boards(names.length) : names.join(), excluding(boardNames(excluded)));
  };
  const statusText = (included: string[], excluded: string[]) => {
    const names = statusNames(included);
    return joined(names.length > 1 ? count.statuses(names.length) : names.join(), excluding(statusNames(excluded)));
  };
  const projectText = (included: string[], excluded: string[]) => {
    const of = (kind: ProjectNodeType) => included.filter((id) => id.startsWith(`${kind}:`)).length;
    // A single project shows its name.
    const only = included.length === 1 && excluded.length === 0
      ? projects.find((p) => `project:${p.project_id}` === included[0])?.project_name
      : undefined;
    return only ?? joined(
      of('project') > 0 ? count.projects(of('project')) : '',
      of('phase') > 0 ? count.phases(of('phase')) : '',
      of('status') > 0 ? count.statuses(of('status')) : '',
      excluded.length > 0 ? t('filters.summary.excludingCount', { count: excluded.length, defaultValue: 'excl {{count}}' }) : '',
    );
  };

  // -------- Options --------------------------------------------------------

  const boardOptions = useMemo(
    () => boards
      .filter((b) => b.board_id && b.board_name)
      .map((b) => ({ value: b.board_id!, label: b.board_name!, type: 'board' as const })),
    [boards]
  );
  // If exactly one board is selected, its statuses only
  const shownBoards = values.boards.filter((chosen) => !isLeftOut(chosen));
  const onlyBoard = shownBoards.length === 1 ? shownBoards[0] : undefined;
  const statusOptions = useMemo(
    () => buildUniqueStatusOptions(ticketStatuses, onlyBoard).map((o) => ({ ...o, type: 'ticketStatus' as const })),
    [ticketStatuses, onlyBoard]
  );
  const projectOptions = useMemo((): TreeSelectOption<ProjectNodeType>[] =>
    projects.filter((p) => !p.is_inactive).map((p) => ({
      value: `project:${p.project_id}`,
      label: p.project_name,
      type: 'project',
      children: p.phases.map((phase) => ({
        value: `phase:${phase.phase_id}`,
        label: phase.phase_name,
        type: 'phase',
        children: (phase.statuses || []).map((st) => ({
          value: `status:${st.mapping_id}`,
          label: st.name + (st.is_closed ? t('filters.statusClosedSuffix', { defaultValue: ' (closed)' }) : ''),
          type: 'status',
        })),
      })),
    })), [projects, t]);

  // -------- The row --------------------------------------------------------

  const list = useListController({
    id: 'activities',
    search: { placeholder: t('filters.placeholders.search', { defaultValue: 'Search activities...' }) },
    filters: [
      multiSelectFilter({
        key: 'types',
        name: t('filters.names.types', { defaultValue: 'Types' }),
        defaultValue: DEFAULT_TABLE_TYPES,
        // No type at all means every type.
        none: t('filters.names.allTypes', { defaultValue: 'All types' }),
        options: [
          { value: ActivityType.SCHEDULE, label: t('filters.activityTypeOptions.schedule', { defaultValue: 'Schedule' }) },
          { value: ActivityType.PROJECT_TASK, label: t('filters.activityTypeOptions.projectTask', { defaultValue: 'Project tasks' }) },
          { value: ActivityType.TICKET, label: t('filters.activityTypeOptions.ticket', { defaultValue: 'Tickets' }) },
          { value: ActivityType.WORKFLOW_TASK, label: t('filters.activityTypeOptions.workflowTask', { defaultValue: 'Workflow tasks' }) },
        ],
      }),
      ...(searchClients ? [clientsFilter({ key: 'clientIds', name: t('filters.labels.client', { defaultValue: 'Client' }) })] : []),
      ...(hasPriorityFilter ? [selectFilter({
        key: 'priorityId',
        name: t('filters.labels.priority', { defaultValue: 'Priority' }),
        all: '',
        optionsLoadLater: true,
        options: priorities.map((p) => ({ value: p.priority_id, label: p.priority_name, color: p.color || '#94a3b8' })),
      })] : []),
      // Deal steps carry their own assignee, so "mine" and "my deals" are
      // different questions once work is handed to a colleague.
      ...(hasSchedule ? [selectFilter({
        key: 'dealWork',
        name: t('filters.labels.opportunityScope', { defaultValue: 'Deal work' }),
        defaultValue: 'assigned',
        options: [
          { value: 'assigned', label: t('filters.opportunityScopeOptions.assigned', { defaultValue: 'Deal steps assigned' }) },
          { value: 'owned', label: t('filters.opportunityScopeOptions.owned', { defaultValue: 'Deal steps on owned deals' }) },
          { value: 'all', label: t('filters.opportunityScopeOptions.all', { defaultValue: 'Deal steps assigned or owned' }) },
        ],
      })] : []),
      ...(hasTickets && loading.boards ? [loadingFilter({
        key: 'boards', name: t('filters.names.board', { defaultValue: 'Board' }), label: loadingLabel, control: 'tree',
      })] : []),
      ...(hasTickets && !loading.boards && boardOptions.length > 0 ? [treeFilter({
        key: 'boards',
        name: t('filters.names.board', { defaultValue: 'Board' }),
        searchPlaceholder: t('filters.placeholders.searchBoards', { defaultValue: 'Search boards...' }),
        options: boardOptions,
        text: boardText,
      })] : []),
      ...(hasTickets && loading.ticketStatuses ? [loadingFilter({
        key: 'ticketStatuses', name: t('filters.names.ticketStatus', { defaultValue: 'Ticket status' }), label: loadingLabel, control: 'tree',
      })] : []),
      ...(hasTickets && !loading.ticketStatuses && statusOptions.length > 0 ? [treeFilter({
        key: 'ticketStatuses',
        name: t('filters.names.ticketStatus', { defaultValue: 'Ticket status' }),
        searchPlaceholder: t('filters.placeholders.searchStatuses', { defaultValue: 'Search statuses...' }),
        options: statusOptions,
        text: statusText,
        // Across boards a status stands for every status of its name.
        sameAs: (id) => (onlyBoard ? [id] : getStatusIdsByName(ticketStatuses, id)),
      })] : []),
      ...(hasTickets && loading.ticketTags ? [loadingFilter({
        key: 'ticketTags', name: t('filters.names.ticketTags', { defaultValue: 'Ticket tags' }), label: loadingLabel, control: 'tags',
      })] : []),
      ...(hasTickets && !loading.ticketTags && ticketTags.length > 0
        ? [tagIdsFilter({ key: 'ticketTags', name: t('filters.names.ticketTags', { defaultValue: 'Ticket tags' }), tags: ticketTags })]
        : []),
      ...(hasProjectTasks && loading.projects ? [loadingFilter({
        key: 'projects', name: t('filters.names.project', { defaultValue: 'Project' }), label: loadingLabel, control: 'tree',
      })] : []),
      ...(hasProjectTasks && !loading.projects && projects.length > 0 ? [treeFilter({
        key: 'projects',
        name: t('filters.names.project', { defaultValue: 'Project' }),
        searchPlaceholder: t('filters.placeholders.searchProjects', { defaultValue: 'Search projects...' }),
        options: projectOptions,
        text: projectText,
      })] : []),
      ...(hasProjectTasks && loading.projectTaskTags ? [loadingFilter({
        key: 'taskTags', name: t('filters.names.taskTags', { defaultValue: 'Task tags' }), label: loadingLabel, control: 'tags',
      })] : []),
      ...(hasProjectTasks && !loading.projectTaskTags && projectTaskTags.length > 0
        ? [tagIdsFilter({ key: 'taskTags', name: t('filters.names.taskTags', { defaultValue: 'Task tags' }), tags: projectTaskTags })]
        : []),
      dateRangeFilter({ key: 'due', name: t('filters.labels.dueDate', { defaultValue: 'Due date' }) }),
      dateRangeFilter({ key: 'created', name: t('filters.labels.createdShort', { defaultValue: 'Created' }) }),
      toggleFilter({ key: 'closed', name: t('filters.labels.showClosed', { defaultValue: 'Show closed' }) }),
    ],
    adjust: (next, previous) => {
      const adjusted = { ...next };
      if (next.types !== previous.types) {
        // The filters of a type go with it.
        if (!next.types.includes(ActivityType.TICKET)) Object.assign(adjusted, { boards: [], ticketStatuses: [], ticketTags: [] });
        if (!next.types.includes(ActivityType.PROJECT_TASK)) Object.assign(adjusted, { projects: [], taskTags: [] });
        if (!next.types.includes(ActivityType.SCHEDULE)) adjusted.dealWork = 'assigned';
        if (next.types.length !== 1 || !PRIORITY_FILTERABLE_TYPES.has(next.types[0])) adjusted.priorityId = '';
      }
      // The chosen statuses may belong to the boards alone.
      if (next.boards.length === 0 && previous.boards.length > 0) adjusted.ticketStatuses = [];
      // "Due until" starts today. Created dates lie in the past, so that period may stay open.
      if (next.due !== previous.due && next.due.to && !next.due.from) adjusted.due = { ...next.due, from: dateToString(new Date()) };
      return adjusted;
    },
    kept: {
      search: filters.search ?? '',
      values,
      // Reset leaves out the filters that are not in the row now.
      onChange: (next) => onChange(applyActivityFilterValues(filters, next.search, { ...DEFAULT_ACTIVITY_FILTER_VALUES, ...next.values })),
      // Read here, because the address may hold filters that are not in the row yet.
      onAddress: () => onAddress(activityFiltersFromAddress(new URLSearchParams(window.location.search))),
    },
    preset: views && { values: views.appliedValues },
    address: inAddress && (views?.isSettled ?? true) ? { upgrade: ACTIVITY_LIST_ADDRESS.upgrade } : false,
  });

  useImperativeHandle(views?.row, () => list);

  return (
    <ListFilterToolbar
      controller={list}
      className="mb-head border-b border-border pb-head"
      end={(views || columns) && (
        <ListViewMenu
          id="user-activities-view-picker"
          controller={views && keepSavedViewsInAddress(views.controller, list)}
          columns={columns}
        />
      )}
    />
  );
}
