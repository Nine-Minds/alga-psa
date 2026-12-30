'use client';

import React from 'react';
import { ListViewMenu, type ListViewMenuProps } from '@alga-psa/list-views/components';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ProjectStatus } from '@alga-psa/types';
import { getKanbanStatusIdentity } from '../lib/kanbanPreferences';
import { DEFAULT_GANTT_SETTINGS, type GanttSettings, type GanttZoom } from './ProjectGanttView';

/** Preferences of one person, for all projects. The keys are stored, so they never change. */
export const PROJECT_HEADER_PINNED_SETTING = 'project_header_pinned';
export const PROJECT_KANBAN_ZOOM_LEVEL_SETTING = 'project_kanban_zoom_level';
export const PROJECT_KANBAN_STICKY_STATUS_NAMES_SETTING = 'project_kanban_sticky_status_names';
export const PROJECT_LIST_DENSITY_LEVEL_SETTING = 'project_list_density_level';
export const PROJECT_GANTT_SETTINGS_SETTING = 'project_gantt_settings';

/** For `useUserPreferencesBatch`: what the menu reads and writes. */
export const PROJECT_VIEW_MENU_PREFERENCES = [
  { key: PROJECT_HEADER_PINNED_SETTING, defaultValue: false, debounceMs: 300 },
  { key: PROJECT_KANBAN_ZOOM_LEVEL_SETTING, defaultValue: 50, debounceMs: 300 },
  { key: PROJECT_KANBAN_STICKY_STATUS_NAMES_SETTING, defaultValue: false, debounceMs: 300 },
  { key: PROJECT_LIST_DENSITY_LEVEL_SETTING, defaultValue: 50, debounceMs: 300 },
  { key: PROJECT_GANTT_SETTINGS_SETTING, defaultValue: DEFAULT_GANTT_SETTINGS, debounceMs: 300 },
];

const STEP = 10;

type Look = Omit<ListViewMenuProps, 'id' | 'controller' | 'defaults'>;

interface ProjectViewMenuProps {
  viewMode: 'kanban' | 'list' | 'gantt';
  /** From `useUserPreferencesBatch`. */
  preferences: Record<string, { value: any; setValue: (value: any) => void }>;
  /** The columns of the board, in the order of the project, and those this person hides. */
  board: {
    statuses: ProjectStatus[];
    hiddenStatusIdentities: ReadonlySet<string>;
    onToggleStatus: (status: ProjectStatus) => void;
  };
}

function boardColumns({ statuses, hiddenStatusIdentities, onToggleStatus }: ProjectViewMenuProps['board']): Look['columns'] {
  if (statuses.length === 0) return undefined;
  const idOf = (status: ProjectStatus) => status.project_status_mapping_id;
  const isShown = (status: ProjectStatus) => !hiddenStatusIdentities.has(getKanbanStatusIdentity(status));
  return {
    catalog: {
      namespace: 'features/projects',
      fixedOrder: true,
      columns: statuses.map((status) => ({
        id: idOf(status),
        labelKey: '',
        label: status.custom_name || status.name,
        color: status.color ?? undefined,
      })),
    },
    value: {
      columnVisibility: Object.fromEntries(statuses.map((status) => [idOf(status), isShown(status)])),
      columnOrder: statuses.map(idOf),
    },
    onChange: (next) => {
      const toggled = statuses.find((status) => (next?.columnVisibility?.[idOf(status)] ?? true) !== isShown(status));
      if (toggled) onToggleStatus(toggled);
    },
  };
}

/** How the open view of a project looks. Which view is open is up to the switcher beside it. */
export function ProjectViewMenu({ viewMode, preferences, board }: ProjectViewMenuProps) {
  const { t } = useTranslation('features/projects');
  const zoom = preferences[PROJECT_KANBAN_ZOOM_LEVEL_SETTING];
  const stickyStatusNames = preferences[PROJECT_KANBAN_STICKY_STATUS_NAMES_SETTING];
  const listDensity = preferences[PROJECT_LIST_DENSITY_LEVEL_SETTING];
  const headerPinned = preferences[PROJECT_HEADER_PINNED_SETTING];
  const gantt = preferences[PROJECT_GANTT_SETTINGS_SETTING];
  const ganttSettings: GanttSettings = { ...DEFAULT_GANTT_SETTINGS, ...gantt.value };
  const setGantt = (patch: Partial<GanttSettings>) => gantt.setValue({ ...ganttSettings, ...patch });

  const pinHeader = {
    id: 'pin-header',
    label: t('projectDetail.pinHeader', 'Pin header to top'),
    checked: headerPinned.value,
    onChange: headerPinned.setValue,
  };
  const ganttOption = (key: Exclude<keyof GanttSettings, 'zoom'>, label: string, hint: string) => ({
    id: `gantt-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
    label,
    hint,
    checked: ganttSettings[key],
    onChange: (checked: boolean) => setGantt({ [key]: checked }),
  });

  const looks: Record<ProjectViewMenuProps['viewMode'], () => Look> = {
    kanban: () => ({
      columns: boardColumns(board),
      density: {
        label: t('kanbanZoom.label', 'Column width'),
        decreaseTitle: t('kanbanZoom.decrease.title', 'Decrease column width'),
        increaseTitle: t('kanbanZoom.increase.title', 'Increase column width'),
        value: zoom.value,
        onChange: zoom.setValue,
        step: STEP,
      },
      display: [
        pinHeader,
        {
          id: 'sticky-status-names',
          label: t('projectDetail.showStickyStatusNames', 'Show sticky status names'),
          checked: stickyStatusNames.value,
          onChange: stickyStatusNames.setValue,
        },
      ],
    }),
    list: () => ({
      density: { value: listDensity.value, onChange: listDensity.setValue, step: STEP },
      display: [pinHeader],
    }),
    gantt: () => ({
      scale: {
        label: t('gantt.zoomLabel', 'Timeline scale'),
        value: ganttSettings.zoom,
        onChange: (value) => setGantt({ zoom: value as GanttZoom }),
        options: [
          { value: 'day', label: t('gantt.zoomDay', 'Day'), id: 'gantt-zoom-day' },
          { value: 'week', label: t('gantt.zoomWeek', 'Week'), id: 'gantt-zoom-week' },
          { value: 'month', label: t('gantt.zoomMonth', 'Month'), id: 'gantt-zoom-month' },
        ],
      },
      display: [
        pinHeader,
        ganttOption(
          'showBlocking',
          t('gantt.showBlocking', 'Blocking links'),
          t('gantt.showBlockingHint', 'Arrows between tasks that must finish in order'),
        ),
        ganttOption(
          'showRelated',
          t('gantt.showRelated', 'Related links'),
          t('gantt.showRelatedHint', 'Dotted lines between related tasks'),
        ),
        ganttOption(
          'showCriticalPath',
          t('gantt.showCriticalPath', 'Critical path'),
          t('gantt.showCriticalPathHint', 'Highlight the tasks that set the finish date'),
        ),
        ganttOption(
          'hideClosed',
          t('gantt.hideClosed', 'Hide completed tasks'),
          t('gantt.hideClosedHint', 'Show only work that is still open'),
        ),
      ],
    }),
  };

  return <ListViewMenu id="project-view-menu" {...looks[viewMode]()} />;
}
