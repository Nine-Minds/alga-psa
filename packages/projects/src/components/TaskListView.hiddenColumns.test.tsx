/* @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IProjectPhase, IProjectTask } from '@alga-psa/types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, fallback?: string | { defaultValue?: string }) =>
  typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: () => '' }),
  useTranslation: () => ({ t: (key: string, options?: string | { defaultValue?: string; count?: number }) =>
    typeof options === 'string'
      ? options
      : (options?.defaultValue ?? key).replace('{{count}}', String(options?.count)) }),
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

const COLUMN_COUNT = 14;
let width = 0;
let resized: () => void = () => {};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderAt(containerWidth: number, columnWidths?: Record<string, number>) {
  width = containerWidth;
  return render(
    <TaskListView
      phases={[{ phase_id: 'phase-1', phase_name: 'Phase one' } as IProjectPhase]}
      tasks={[{ task_id: 'task-1', phase_id: 'phase-1', task_name: 'Task' } as IProjectTask]}
      statuses={[]}
      statusesByPhase={{}}
      selectedTaskTags={[]}
      selectedAgentFilter={[]}
      selectedTeamFilter={[]}
      taskResources={{}}
      taskTags={{}}
      checklistItems={{}}
      users={[]}
      onTaskClick={vi.fn()}
      columnWidths={columnWidths}
    />
  );
}

// Without the table for printing, which has its own columns.
const headers = () => Array.from(document.querySelectorAll('thead th')).filter((th) => !th.closest('.app-print-root'));
const toggle = () => document.querySelector<HTMLButtonElement>('[data-automation-id="project-task-list-columns-toggle"]');

it('counts the hidden columns on the button, shows them all and goes back, without a row of its own', () => {
  renderAt(1000);
  const fitting = headers().length;
  const hidden = COLUMN_COUNT - fitting;
  expect(hidden).toBeGreaterThan(1);
  expect(toggle()?.textContent).toBe(`+${hidden}`);
  expect(toggle()?.getAttribute('aria-label')).toBe(`${hidden} columns hidden. Show all`);
  expect(toggle()?.parentElement?.className).toContain('absolute');
  expect(document.querySelector('[role="alert"]')).toBeNull();

  fireEvent.click(toggle()!);
  expect(headers()).toHaveLength(COLUMN_COUNT);
  expect(toggle()?.textContent).toBe(`−${hidden}`);
  expect(toggle()?.getAttribute('aria-label')).toBe('Showing all columns; scroll horizontally to see them. Show less');
  expect(screen.getByRole('status').textContent).toBe('Showing all columns; scroll horizontally to see them.');
  expect(document.querySelector('[role="alert"]')).toBeNull();

  fireEvent.click(toggle()!);
  expect(headers()).toHaveLength(fitting);
});

it('has no button while every column fits, also after all were shown', () => {
  renderAt(1000);
  fireEvent.click(toggle()!);
  width = 3000;
  act(() => resized());
  expect(headers()).toHaveLength(COLUMN_COUNT);
  expect(toggle()).toBeNull();
  expect(headers().at(-1)?.className).not.toContain('pr-14');
});

it('keeps the last label clear of the button', () => {
  // Three columns: the handle (64 px), the name and the status.
  const view = renderAt(64 + 540 + 110 + 20, { name: 540, status: 110 });
  expect(headers()).toHaveLength(3);
  expect(headers().at(-1)?.className).toContain('pr-14');
  expect(headers().at(-1)?.querySelector('.truncate')).not.toBeNull();
  view.unmount();

  // Priority at its narrowest has no room for a label beside the button.
  renderAt(64 + 540 + 110 + 90 + 20, { name: 540, status: 110, priority: 90 });
  const last = headers().at(-1);
  expect(headers()).toHaveLength(4);
  expect(last?.className).not.toContain('pr-14');
  expect(last?.querySelector('.sr-only')?.textContent).toBeTruthy();
});

it('shows the outside key of a task in its row, without opening the task', () => {
  width = 1000;
  const onTaskClick = vi.fn();
  render(
    <TaskListView
      phases={[{ phase_id: 'phase-1', phase_name: 'Phase one' } as IProjectPhase]}
      tasks={['task-1', 'task-2'].map((task_id) => ({ task_id, phase_id: 'phase-1', task_name: task_id }) as IProjectTask)}
      statuses={[]}
      statusesByPhase={{}}
      selectedTaskTags={[]}
      selectedAgentFilter={[]}
      selectedTeamFilter={[]}
      taskResources={{}}
      taskTags={{}}
      checklistItems={{}}
      users={[]}
      onTaskClick={onTaskClick}
      taskLinkChips={{ 'task-1': [{
          link_id: 'l1', system: 'jira', external_id: 'OPS-42', realm: 'acme.atlassian.net', title: null, external_status: 'To Do',
          display: { label: 'Jira', icon: 'Kanban', href: 'https://acme.atlassian.net/browse/OPS-42' },
        }], 'task-2': [] }}
    />
  );
  const chip = document.getElementById('task-row-task-1-external-link-l1') as HTMLAnchorElement;
  expect(chip.textContent).toContain('Jira · OPS-42');
  expect(chip.title).toContain('acme.atlassian.net/OPS-42');
  expect(chip.href).toBe('https://acme.atlassian.net/browse/OPS-42');
  chip.addEventListener('click', (event) => event.preventDefault());
  fireEvent.click(chip);
  expect(onTaskClick).not.toHaveBeenCalled();
  expect(document.querySelectorAll('[id*="-external-link-"]')).toHaveLength(1);
});
