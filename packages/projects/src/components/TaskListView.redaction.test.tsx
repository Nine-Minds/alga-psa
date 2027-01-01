/* @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { IProjectPhase, IProjectTask, ProjectStatus } from '@alga-psa/types';

// `t` is referenced by memoised groups, so it must be stable across renders as it is in i18next.
const stableT = vi.hoisted(() => (key: string, fallback?: string | { defaultValue?: string }) =>
  typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key);
const stableTranslation = vi.hoisted(() => ({ t: stableT }));
vi.mock('react-i18next', () => ({ useTranslation: () => stableTranslation }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: () => '' }),
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));
vi.mock('@alga-psa/ui/lib', () => ({ useCurrencyFormat: () => ({ money: String, symbol: '$' }) }));
vi.mock('@alga-psa/ui/components', () => ({ TagList: () => null }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/teams/actions', () => ({ getTeamAvatarUrlsBatchAction: vi.fn() }));
vi.mock('./TaskStatusSelect', () => ({ TaskStatusSelect: () => null }));
vi.mock('./TaskTypeSelector', () => ({ TaskTypeSelector: () => null }));
vi.mock('../context/ProjectDataSourceContext', () => ({ useProjectDataSource: () => ({ kind: 'native', screen: {} }) }));

import { projectFamilyRow } from '../lib/projectFamilyProjection';
import TaskListView from './TaskListView';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function listProps(task: IProjectTask) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  return {
    phases: [{ phase_id: 'phase-1', phase_name: 'Phase one' } as IProjectPhase],
    tasks: [task],
    statuses: [],
    statusesByPhase: {},
    selectedTaskTags: [],
    selectedAgentFilter: [],
    selectedTeamFilter: [],
    taskResources: {},
    taskTags: {},
    checklistItems: {},
    users: [],
    onTaskClick: vi.fn(),
  };
}

it('opens a task with an omitted name and searches only the visible task text', () => {
  const task = { task_id: 'task-1', phase_id: 'phase-1', description: 'Visible description' } as IProjectTask;
  const props = listProps(task);
  const view = render(<TaskListView {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Task name hidden' }));
  expect(props.onTaskClick).toHaveBeenCalledWith(task);

  view.rerender(<TaskListView {...props} searchQuery="description" />);
  expect(screen.getByRole('button', { name: 'Task name hidden' })).toBeTruthy();
  expect(view.container.querySelector('mark')?.textContent).toBe('description');

  view.rerender(<TaskListView {...props} searchQuery="Task name hidden" searchWholeWord />);
  expect(screen.queryByRole('button', { name: 'Task name hidden' })).toBeNull();
});

it('renders and searches rich descriptions only when the projected task contains them', () => {
  const task = {
    task_id: 'task-1',
    phase_id: 'phase-1',
    task_name: 'Visible task',
    description: 'Markdown fallback',
    description_rich_text: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Sensitive rollout' }] }]),
  } as IProjectTask;
  const allowed = listProps(projectFamilyRow('task', task, ['projects.description']));
  const hidden = { ...allowed, tasks: [projectFamilyRow('task', task, ['fields.project_tasks.description'])] };
  const view = render(<TaskListView {...allowed} searchQuery="rollout" />);
  expect(screen.getByRole('button', { name: 'Visible task' })).toBeTruthy();
  expect(view.container.querySelector('mark')?.textContent).toBe('rollout');

  view.rerender(<TaskListView {...hidden} searchQuery="rollout" />);
  expect(screen.queryByRole('button', { name: 'Visible task' })).toBeNull();

  view.unmount();
  const unfiltered = render(<TaskListView {...hidden} />);
  expect(screen.getByRole('button', { name: 'Visible task' })).toBeTruthy();
  expect(unfiltered.container.textContent).not.toContain('Sensitive rollout');
  expect(unfiltered.container.textContent).not.toContain('Markdown fallback');
});

it('shows neutral phase progress, not 0%, when a task status is hidden from the reader', () => {
  const closed = { project_status_mapping_id: 'map-done', is_closed: true, name: 'Done' } as unknown as ProjectStatus;
  const visible = { task_id: 'task-1', phase_id: 'phase-1', task_name: 'Visible task', project_status_mapping_id: 'map-done' } as IProjectTask;
  const allowed = { ...listProps(visible), statuses: [closed] };
  const view = render(<TaskListView {...allowed} />);
  expect(view.container.textContent).toContain('100%');
  expect(view.container.textContent).not.toContain('Progress not available');

  const hiddenStatus = { task_id: 'task-1', phase_id: 'phase-1', task_name: 'Visible task', status_hidden: true } as IProjectTask;
  view.rerender(<TaskListView {...allowed} tasks={[hiddenStatus]} />);
  expect(view.container.querySelector('#phase-completion-hidden-phase-1')?.textContent).toBe('Progress not available');
  expect(view.container.textContent).not.toMatch(/\d+%/);
});
