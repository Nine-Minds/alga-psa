/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import type { IProjectTask } from '@alga-psa/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : _key) }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  // Mark which format was asked for, so the test can tell a short start from a full due date.
  useFormatters: () => ({
    formatDate: (date: Date, options?: Intl.DateTimeFormatOptions) =>
      `${options?.dateStyle ? 'full' : 'short'}:${date.toISOString().slice(0, 10)}`,
  }),
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));
vi.mock('@alga-psa/ui/hooks', () => ({
  useTruncationDetection: () => ({ ref: { current: null }, isTruncated: false }),
}));
vi.mock('@alga-psa/ui/components/UserAndTeamPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/UserAvatar', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/TeamAvatar', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components', () => ({ TagList: () => null }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn(async () => new Map()) }));
vi.mock('@alga-psa/teams/actions', () => ({ getTeamAvatarUrlsBatchAction: vi.fn(async () => new Map()) }));
vi.mock('../../lib/useTaskTypeLabel', () => ({ useTaskTypeLabel: () => () => 'Task' }));
vi.mock('../TaskSelectionContext', () => ({
  useTaskSelection: () => ({ isSelected: () => false, toggleTask: vi.fn(), setTasksSelected: vi.fn(), selectedTaskIds: new Set() }),
}));

import { projectFamilyRow } from '../../lib/projectFamilyProjection';
import TaskCard from '../TaskCard';

afterEach(cleanup);

const noop = () => undefined;
function renderCard(fields: Partial<IProjectTask>, zoomLevel = 50, redactions: string[] = [], props: Partial<React.ComponentProps<typeof TaskCard>> = {}) {
  const task = {
    tenant: 't',
    task_id: 'task-1',
    phase_id: 'p',
    task_name: 'Rack the switch',
    description: null,
    assigned_to: null,
    estimated_hours: 0,
    actual_hours: 0,
    project_status_mapping_id: 's',
    wbs_code: '1.1',
    task_type_key: 'task',
    created_at: new Date(),
    updated_at: new Date(),
    ...fields,
  } as IProjectTask;
  return render(
    <TaskCard
      task={projectFamilyRow('task', task, redactions)}
      users={[]}
      zoomLevel={zoomLevel}
      onTaskSelected={noop}
      onAssigneeChange={noop}
      onDragStart={noop}
      onDragEnd={noop}
      onMoveTaskClick={noop}
      onDuplicateTaskClick={noop}
      onEditTaskClick={noop}
      onDeleteTaskClick={noop}
      {...props}
    />,
  ).container.textContent ?? '';
}

const START = new Date('2026-10-05T00:00:00.000Z');
const DUE = new Date('2026-10-09T00:00:00.000Z');

describe('TaskCard dates', () => {
  it('shows a range, without the "Due" label, when the task has both dates', () => {
    const text = renderCard({ start_date: START, due_date: DUE });
    expect(text).toContain('short:2026-10-05 – full:2026-10-09');
    // "Due: Oct 5 – Oct 9" would mislabel the start.
    expect(text).not.toContain('Due');
  });

  it('keeps the existing "Due" label for a task with only a due date', () => {
    const text = renderCard({ start_date: null, due_date: DUE });
    expect(text).toContain('Due: full:2026-10-09');
    expect(text).not.toContain('–');
  });

  it('labels a lone start date', () => {
    const text = renderCard({ start_date: START, due_date: null });
    expect(text).toContain('Starts: full:2026-10-05');
    expect(text).not.toContain('No due date');
  });

  it('says there is no due date when the task has neither', () => {
    expect(renderCard({ start_date: null, due_date: null })).toContain('No due date');
  });

  it('drops the labels but keeps the dates on a compact card', () => {
    expect(renderCard({ start_date: null, due_date: DUE }, 20)).not.toContain('Due:');
    expect(renderCard({ start_date: null, due_date: DUE }, 20)).toContain('full:2026-10-09');
    cleanup();
    expect(renderCard({ start_date: START, due_date: null }, 20)).not.toContain('Starts:');
  });
});

it('renders rich task descriptions for unrestricted readers and omits both formats after redaction', () => {
  const fields = {
    description: 'Plain fallback',
    description_rich_text: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Protected rollout' }] }]),
  };
  expect(renderCard(fields)).toContain('Protected rollout');
  const projected = renderCard(fields, 50, ['tasks.description']);
  expect(projected).toContain('Rack the switch');
  expect(projected).not.toContain('Protected rollout');
  expect(projected).not.toContain('Plain fallback');
});

it('shows the outside key and status of the task, and opens the record without opening the task', () => {
  const link = {
    link_id: 'l1', system: 'jira', external_id: 'OPS-42', realm: 'acme.atlassian.net', title: null, external_status: 'To Do',
    display: { label: 'Jira', icon: 'Kanban', href: 'https://acme.atlassian.net/browse/OPS-42' },
  };
  const onTaskSelected = vi.fn();
  const text = renderCard({}, 50, [], { externalLinks: [link, { ...link, link_id: 'l2' }], onTaskSelected });
  // The site would push the key out of sight on a card; the hover title names it.
  expect(text).toContain('Jira · OPS-42');
  expect(text).not.toContain('acme.atlassian.net');
  expect(text).toContain('To Do');
  expect(text).toContain('+1');
  const chip = document.getElementById('task-card-task-1-external-link-l1') as HTMLAnchorElement;
  expect(chip.href).toBe(link.display.href);
  expect(chip.title).toBe('Jira · acme.atlassian.net/OPS-42 · To Do');
  expect([chip.target, chip.rel]).toEqual(['_blank', 'noopener noreferrer']);
  chip.addEventListener('click', (event) => event.preventDefault());
  fireEvent.click(chip);
  expect(onTaskSelected).not.toHaveBeenCalled();
});
