/* @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { IProjectPhase, IProjectTask } from '@alga-psa/types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, fallback?: string | { defaultValue?: string }) =>
  typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key }) }));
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

import TaskListView from './TaskListView';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('opens a task with an omitted name and searches only the visible task text', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const task = { task_id: 'task-1', phase_id: 'phase-1', description: 'Visible description' } as IProjectTask;
  const props = {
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
  const view = render(<TaskListView {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Task name hidden' }));
  expect(props.onTaskClick).toHaveBeenCalledWith(task);

  view.rerender(<TaskListView {...props} searchQuery="description" />);
  expect(screen.getByRole('button', { name: 'Task name hidden' })).toBeTruthy();
  expect(view.container.querySelector('mark')?.textContent).toBe('description');

  view.rerender(<TaskListView {...props} searchQuery="Task name hidden" searchWholeWord />);
  expect(screen.queryByRole('button', { name: 'Task name hidden' })).toBeNull();
});
