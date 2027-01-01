/* @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { IProject, IProjectPhase, ProjectStatus } from '@alga-psa/types';

// Stable service/context values keep effects representative of the application.
const fixture = vi.hoisted(() => {
  const empty: any[] = [];
  const noop = () => {};
  const status = {
    project_status_mapping_id: 'status-1',
    status_id: 'status-1',
    name: 'Open',
    is_visible: true,
    is_closed: false,
  };
  const phases = ['Survey', 'Delivery'].map((phase_name, i) => ({
    tenant: 't1',
    project_id: 'project-1',
    phase_id: `phase-${i + 1}`,
    phase_name,
    description: null,
    wbs_code: null,
    order_key: i === 0 ? 'a' : 'b',
  }));
  const tasks = phases.map((phase, i) => ({
    tenant: 't1',
    task_id: `task-${i + 1}`,
    phase_id: phase.phase_id,
    task_name: i === 0 ? 'Survey task' : 'Delivery task',
    description: null,
    description_rich_text: null,
    assigned_to: null,
    assigned_team_id: null,
    wbs_code: null as string | null,
    project_status_mapping_id: 'status-1' as string | null,
    order_key: 'a',
    estimated_hours: 0,
    actual_hours: 0,
    start_date: null,
    due_date: null,
    task_type_key: 'task',
    created_at: new Date('2026-01-01'),
    updated_at: new Date('2026-01-01'),
  }));
  const tree = [
    {
      value: 'project-1',
      label: 'Masked project',
      type: 'project',
      children: [],
    },
  ];
  const data = {
    tasks,
    ticketLinks: {},
    taskResources: {},
    taskTags: {},
    checklistItems: {},
    taskDependencies: {},
  };
  const t = (key: string, fallback?: any) =>
    typeof fallback === 'string' ? fallback : (fallback?.defaultValue ?? key);
  const selection = {
    selectedTaskIds: new Set(),
    clearSelection: noop,
    setTasksSelected: noop,
    isSelected: () => false,
    toggleTask: noop,
  };
  const documents = { getDocumentCountsForEntities: async () => new Map() };
  const phaseStatuses = { 'phase-1': [status], 'phase-2': [status] };
  const getTasksForPhase = vi.fn(async () => data);
  const getStatuses = vi.fn(async () => [status]);
  const addTaskToPhase = vi.fn();
  const updateTaskWithChecklist = vi.fn();
  const moveTaskToPhase = vi.fn();
  const getProjectTaskData = vi.fn(async () => data);
  const getTaskChecklistItems = vi.fn(async () => empty);
  return {
    empty,
    noop,
    t,
    selection,
    documents,
    tasks,
    phases,
    data,
    status,
    phaseStatuses,
    getTasksForPhase,
    getStatuses,
    addTaskToPhase,
    updateTaskWithChecklist,
    moveTaskToPhase,
    getProjectTaskData,
    getTaskChecklistItems,
    tree,
    viewMode: 'kanban',
  };
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: fixture.t }) }));
vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: fixture.noop, closeDrawer: fixture.noop }),
}));
vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => ({ enabled: false }),
  useTruncationDetection: () => ({ ref: fixture.noop, isTruncated: false }),
}));
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: String }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: fixture.t }),
  useFormatters: () => ({ formatDate: () => '' }),
  useOptionalI18n: () => null,
}));
vi.mock('@alga-psa/user-composition/hooks', () => {
  const prefs: Record<string, any> = {};
  return {
    useUserPreferencesBatch: (entries: any[]) => {
      for (const entry of entries)
        prefs[entry.key] ??= {
          value: entry.defaultValue,
          setValue: fixture.noop,
          isLoading: false,
        };
      prefs.project_detail_view_mode.value = fixture.viewMode;
      return prefs;
    },
  };
});
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => fixture.documents,
}));
vi.mock('@alga-psa/tags/context', () => ({
  useTags: () => ({ tags: fixture.empty }),
}));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: () => ({}) }));
vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityId: async () => fixture.empty,
  findTagsByEntityIds: async () => fixture.empty,
  isTagActionError: () => false,
}));
vi.mock('@alga-psa/tags/components', () => ({
  TagManager: () => null,
  QuickAddTagPicker: () => null,
}));
vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermissions: async () => fixture.empty,
}));
vi.mock('@alga-psa/reference-data/actions', () => ({
  getAllPriorities: async () => fixture.empty,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction: async () => new Map(),
  getCurrentUser: async () => ({ user_id: 'user-1' }),
  searchUsersForMentions: async () => fixture.empty,
}));
vi.mock('@alga-psa/teams/actions', () => ({
  getTeams: async () => fixture.empty,
  getTeamAvatarUrlsBatchAction: async () => new Map(),
  isTeamActionError: () => false,
}));
vi.mock('../context/ProjectBillingIntegrationContext', () => ({
  useProjectBillingIntegration: () => null,
}));
vi.mock('../lib/useTaskTypeLabel', () => ({
  useTaskTypeLabel: () => () => 'Task',
}));
vi.mock('../lib/projectUtils', () => ({
  calculateProjectCompletion: async () => ({
    taskCompletionPercentage: 0,
    hoursCompletionPercentage: 0,
    budgetedHours: 0,
    spentHours: 0,
    remainingHours: 0,
  }),
}));
vi.mock('../actions/projectTaskCommentActions', () => ({
  getTaskCommentCountsBatch: async () => ({}),
}));
vi.mock('../actions/projectTaskStatusActions', () => ({
  getPhaseCustomStatusCounts: async () => ({}),
}));
vi.mock('../actions/projectActions', () => ({
  getAuthorizedProjectTags: async () => fixture.empty,
  getAuthorizedProjectTagSuggestions: async () => fixture.empty,
  getProjectTaskStatuses: fixture.getStatuses,
  getProjectStatusesByPhase: async () => fixture.phaseStatuses,
  getProjectTreeData: async () => fixture.tree,
  getProjectDetails: async () => fixture.data,
}));
vi.mock('../actions/projectTaskActions', () => ({
  addTaskToPhase: fixture.addTaskToPhase,
  getTaskTypes: async () => fixture.empty,
  getProjectTaskData: fixture.getProjectTaskData,
  updateTaskWithChecklist: fixture.updateTaskWithChecklist,
  moveTaskToPhase: fixture.moveTaskToPhase,
  getTaskDependencies: async () => ({ predecessors: [], successors: [] }),
  getEffectiveTaskService: async () => ({ inherited: null }),
  getTaskChecklistItems: fixture.getTaskChecklistItems,
  getTaskResourcesAction: async () => fixture.empty,
  getTasksForPhase: fixture.getTasksForPhase,
  getTaskById: async (id: string) =>
    fixture.tasks.find((task) => task.task_id === id),
}));
vi.mock('./TaskSelectionContext', () => ({
  useTaskSelection: () => fixture.selection,
}));
vi.mock('./useDependencyGuard', () => ({
  useDependencyGuard: () => ({
    confirmTaskChanges: async () => true,
    dependencyGuardDialog: null,
  }),
}));
// Phase navigation is a seam; the parent filtering and the entire board/card stack stay real.
vi.mock('./ProjectPhases', () => ({
  default: ({ phases, onPhaseSelect, onAddTask }: any) => (
    <nav aria-label="Phases">
      <button onClick={onAddTask}>Add task to phase</button>
      {phases.map((phase: any) => (
        <button key={phase.phase_id} onClick={() => onPhaseSelect(phase)}>
          {phase.phase_name}
        </button>
      ))}
    </nav>
  ),
}));
// Peripheral dialogs, pickers, printing, and cross-feature panels are isolated below.
// ProjectDetail, KanbanBoard, StatusColumn, TaskCard, TaskListView, TaskEdit, and TaskForm stay real.
vi.mock('./PhaseQuickAdd', () => ({ default: () => null }));
vi.mock('./DuplicateTaskDialog', () => ({ default: () => null }));
vi.mock('./MoveTaskDialog', () => ({ default: () => null }));
vi.mock('./BulkMoveTaskDialog', () => ({ default: () => null }));
vi.mock('./BulkAssignDialog', () => ({ default: () => null }));
vi.mock('./BulkAddTagsToTasksDialog', () => ({ default: () => null }));
vi.mock('./BulkTaskActionBar', () => ({ default: () => null }));
vi.mock('./PhaseTaskImportDialog', () => ({ default: () => null }));
vi.mock('./DonutChart', () => ({ default: () => null }));
vi.mock('./RemoveTeamDialog', () => ({ default: () => null }));
vi.mock('./ProjectGanttView', () => ({
  default: () => null,
  DEFAULT_GANTT_SETTINGS: {},
}));
vi.mock('./status-columns', () => ({ PhaseStatusScopeChip: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/components/CollapseToggleButton', () => ({
  CollapseToggleButton: () => null,
}));
vi.mock('@alga-psa/ui/components/ViewSwitcher', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/components/ViewDensityControl', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, title, message, confirmLabel, onConfirm }: any) =>
    isOpen ? <div role="alertdialog" aria-label={title}><p>{message}</p><button onClick={onConfirm}>{confirmLabel}</button></div> : null,
}));
vi.mock('@alga-psa/ui/components/UserAndTeamPicker', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/components/UserAvatar', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/TeamAvatar', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/skeletons/KanbanBoardSkeleton', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/components', () => ({
  TagFilter: () => null,
  TagList: () => null,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, onClick, onMouseDown, id, disabled, type }: any) => (
    <button id={id} disabled={disabled} onClick={onClick} onMouseDown={onMouseDown} type={type ?? "button"}>
      {children}
    </button>
  ),
}));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ children }: any) => children,
}));
vi.mock('@alga-psa/ui/components/Popover', () => ({
  Popover: ({ children }: any) => children,
  PopoverTrigger: ({ children }: any) => children,
  PopoverContent: () => null,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => children,
  DropdownMenuTrigger: ({ children }: any) => children,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
}));

// Load the actual task form through React's lazy boundary, rather than replacing its content.
vi.mock('next/dynamic', async () => {
  const { lazy } = await import('react');
  return { default: (loader: any) => lazy(loader) };
});
vi.mock('@alga-psa/projects/actions/serviceCatalogActions', () => ({
  getServices: async () => ({ services: fixture.empty }),
}));
vi.mock('../context/TicketIntegrationContext', () => ({
  useTicketIntegration: () => ({
    renderPrioritySelect: () => null,
    deleteTicket: fixture.noop,
  }),
}));
vi.mock('@alga-psa/ui/context', () => ({
  useSchedulingCallbacks: () => ({ launchTimeEntry: fixture.noop }),
  useOptionalActivityCrossFeature: () => null,
}));
vi.mock('@alga-psa/ui/editor', () => ({ TextEditor: () => null }));
vi.mock('./TaskTicketLinks', () => ({ default: () => null }));
vi.mock('./TaskDependencies', () => ({ TaskDependencies: () => null }));
vi.mock('./TaskDocumentsSimple', () => ({ default: () => null }));
vi.mock('./TaskCredentialsSection', () => ({
  TaskCredentialsSection: () => null,
}));
vi.mock('./TaskCommentThread', () => ({ default: () => null }));
vi.mock('./PrefillFromTicketDialog', () => ({ default: () => null }));
vi.mock('./TaskTypeSelector', () => ({ TaskTypeSelector: () => null }));
vi.mock('./TaskStatusSelect', () => ({
  default: ({ id, value, statuses, onValueChange }: any) => (
    <select aria-label="Task status" id={id} value={value} onChange={event => onValueChange(event.target.value)}>
      {statuses.map((status: ProjectStatus) =>
        <option key={status.project_status_mapping_id} value={status.project_status_mapping_id}>{status.name}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/SearchableSelect', () => ({
  SearchableSelect: () => null,
}));
vi.mock('@alga-psa/ui/components/TreeSelect', () => ({
  default: ({ placeholder, options, onValueChange }: any) => {
    const phases = options.flatMap((project: any) => project.children ?? []);
    return <select aria-label={placeholder} defaultValue="" onChange={event =>
      onValueChange(event.target.value, 'phase', false, { phase: event.target.value })}>
      <option value="" />
      {phases.map((phase: any) => <option key={phase.value} value={phase.value}>{phase.label}</option>)}
    </select>;
  },
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: () => null,
}));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: () => null,
  usePrintAction: () => fixture.noop,
}));
vi.mock('@alga-psa/ui/components/PrintableDetailHeader', () => ({
  PrintableDetailHeader: () => null,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, isOpen, footer }: any) =>
    isOpen ? <div role="dialog">{children}{footer}</div> : null,
  DialogContent: ({ children }: any) => children,
}));

vi.mock('./TaskShareActionsContext', () => ({
  useRegisterTaskShareActions: () => fixture.noop,
}));
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => ({
  PrintOptionsDialog: () => null,
  usePrintColumnSelection: () => ({
    selectedColumns: fixture.empty,
    setSelectedColumns: fixture.noop,
  }),
}));
vi.mock('@alga-psa/ui/components/PrintableTable', () => ({
  PrintableTable: () => null,
}));
vi.mock('@alga-psa/ui/components/tickets/PrioritySelect', () => ({
  PrioritySelect: () => null,
}));

import ProjectDetail from './ProjectDetail';
import * as projectActions from '../actions/projectActions';
import * as projectTaskActions from '../actions/projectTaskActions';
import { ProjectDataSourceProvider } from '../context/ProjectDataSourceContext';
import { NATIVE_PROJECT_SCREEN, type ProjectDataSource } from '../lib/projectDataSource';

// The screen reads through the project data source; bind it to the mocked actions above so the fixture is what loads.
const unused = async () => ({}) as never;
const dataSource = {
  kind: 'native',
  screen: NATIVE_PROJECT_SCREEN,
  project: { metadata: unused, update: unused },
  tasks: {
    data: projectTaskActions.getProjectTaskData,
    forPhase: projectTaskActions.getTasksForPhase,
    get: projectTaskActions.getTaskById,
    commentCounts: async () => ({}),
    updateStatus: unused, reorder: unused, reorderInStatus: unused, moveToPhase: projectTaskActions.moveTaskToPhase, update: projectTaskActions.updateTaskWithChecklist,
    checklist: projectTaskActions.getTaskChecklistItems,
    resources: projectTaskActions.getTaskResourcesAction,
    ticketLinks: async () => [],
  },
  options: {
    taskStatuses: projectActions.getProjectTaskStatuses,
    statusesByPhase: projectActions.getProjectStatusesByPhase,
    types: projectTaskActions.getTaskTypes,
    tree: projectActions.getProjectTreeData,
  },
  phases: { customStatusCounts: async () => ({}), reorder: unused, update: unused },
  editTask: async () => ({ ok: false, code: 'failed' }),
} as unknown as ProjectDataSource;

const renderWithSource = (node: React.ReactElement) =>
  render(<ProjectDataSourceProvider dataSource={dataSource}>{node}</ProjectDataSourceProvider>);

beforeEach(() => {
  fixture.viewMode = 'kanban';
  fixture.getTasksForPhase.mockReset();
  fixture.getStatuses.mockReset();
  fixture.addTaskToPhase.mockReset();
  fixture.updateTaskWithChecklist.mockReset();
  fixture.moveTaskToPhase.mockReset();
  fixture.getProjectTaskData.mockReset();
  fixture.getTaskChecklistItems.mockReset();
  fixture.tree[0].children = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('renders only the selected phase tasks on the board when phase and task WBS are masked', async () => {
  renderWithSource(
    <ProjectDetail
      project={
        {
          project_id: 'project-1',
          project_name: 'Masked project',
          tenant: 't1',
        } as IProject
      }
      phases={fixture.phases as unknown as IProjectPhase[]}
      statuses={[fixture.status] as ProjectStatus[]}
      users={[]}
    />,
  );

  // The phase response deliberately contains both phases' tasks: the parent must enforce membership.
  expect(await screen.findByText('Survey task')).toBeInTheDocument();
  expect(screen.queryByText('Delivery task')).not.toBeInTheDocument();
  fireEvent.click(
    within(screen.getByRole('navigation', { name: 'Phases' })).getByRole(
      'button',
      { name: 'Delivery' },
    ),
  );
  expect(await screen.findByText('Delivery task')).toBeInTheDocument();
  await waitFor(() =>
    expect(screen.queryByText('Survey task')).not.toBeInTheDocument(),
  );
  expect(fixture.getTasksForPhase).toHaveBeenCalledWith('phase-2');
  expect(document.body.textContent).not.toContain('null.');
  fireEvent.click(screen.getByText('Delivery task'));
  const taskName = await screen.findByDisplayValue('Delivery task', {}, { timeout: 5000 });
  fireEvent.change(taskName, { target: { value: 'Updated delivery task' } });
  expect(taskName).toHaveValue('Updated delivery task');
  expect(screen.queryByDisplayValue('Survey task')).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain('null.');
});

it('opens the actual task form from the project list with masked phase and task WBS', async () => {
  fixture.viewMode = 'list';
  renderWithSource(
    <ProjectDetail
      project={
        {
          project_id: 'project-1',
          project_name: 'Masked project',
          tenant: 't1',
        } as IProject
      }
      phases={fixture.phases as unknown as IProjectPhase[]}
      statuses={[fixture.status] as ProjectStatus[]}
      users={[]}
    />,
  );

  const taskButton = await screen.findByRole('button', { name: 'Survey task' });
  expect(screen.getByText('Survey')).toBeInTheDocument();
  expect(screen.getByText('Delivery')).toBeInTheDocument();
  fireEvent.click(taskButton);
  const taskName = await screen.findByDisplayValue('Survey task');
  fireEvent.change(taskName, { target: { value: 'Updated survey task' } });
  expect(taskName).toHaveValue('Updated survey task');
  expect(screen.queryByDisplayValue('Delivery task')).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain('null.');
});

function renderBoard(statuses: ProjectStatus[]) {
  return renderWithSource(
    <ProjectDetail
      project={{ project_id: 'project-1', project_name: 'Masked project', tenant: 't1' } as IProject}
      phases={fixture.phases as unknown as IProjectPhase[]}
      statuses={statuses}
      users={[]}
    />,
  );
}

function taskColumn(taskName: string) {
  return within(screen.getByText(taskName).closest('[data-kanban-column-tasks]')!.parentElement!);
}

it('uses separate columns for a protected status, a missing status and a visible status', async () => {
  const protectedTask = { ...fixture.tasks[0], project_status_mapping_id: null, status_hidden: true };
  const unassignedTask = {
    ...fixture.tasks[0], task_id: 'unassigned', task_name: 'Unassigned task', project_status_mapping_id: null,
  };
  const visibleTask = { ...fixture.tasks[0], task_id: 'visible', task_name: 'Visible task' };
  fixture.getTasksForPhase.mockResolvedValue({
    ...fixture.data,
    tasks: [protectedTask, unassignedTask, visibleTask, fixture.tasks[1]],
  });
  renderBoard([fixture.status as ProjectStatus]);

  await screen.findByText('Survey task');
  expect(taskColumn('Survey task').getByText('Status hidden')).toBeInTheDocument();
  expect(taskColumn('Survey task').queryByText('Needs status assignment')).not.toBeInTheDocument();
  expect(taskColumn('Unassigned task').getByText('Needs status assignment')).toBeInTheDocument();
  expect(taskColumn('Visible task').getByText('Open')).toBeInTheDocument();
  expect(screen.queryByText('Delivery task')).not.toBeInTheDocument();
});

it.each([false, true])('submits the real task form and inserts into the selected phase (status hidden: %s)', async (restricted) => {
  const statuses = restricted ? [] : [fixture.status as ProjectStatus];
  fixture.getStatuses.mockResolvedValue(restricted ? [] : [fixture.status]);
  const taskName = 'New delivery task';
  fixture.addTaskToPhase.mockResolvedValue({
    ...fixture.tasks[1],
    task_id: 'new-task',
    task_name: taskName,
    wbs_code: restricted ? null : '1.2.4',
    project_status_mapping_id: restricted ? null : fixture.status.project_status_mapping_id,
    ...(restricted ? { status_hidden: true } : {}),
  });
  if (restricted) {
    fixture.getTasksForPhase.mockResolvedValue({
      ...fixture.data,
      tasks: fixture.tasks.map(task => ({ ...task, project_status_mapping_id: null, status_hidden: true })),
    });
  }

  renderBoard(statuses);
  await screen.findByText('Survey task');
  const phases = within(screen.getByRole('navigation', { name: 'Phases' }));
  fireEvent.click(phases.getByRole('button', { name: 'Delivery' }));
  await screen.findByText('Delivery task');
  fireEvent.click(phases.getByRole('button', { name: 'Add task to phase' }));
  fireEvent.change(await screen.findByPlaceholderText('Enter task name...'), { target: { value: taskName } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  await screen.findByText(taskName);
  const [, payload] = fixture.addTaskToPhase.mock.calls[0];
  expect(fixture.addTaskToPhase).toHaveBeenCalledWith('phase-2', expect.objectContaining({
    task_name: taskName, phase_id: 'phase-2', wbs_code: '',
  }), []);
  if (restricted) {
    expect(payload).not.toHaveProperty('project_status_mapping_id');
    expect(taskColumn(taskName).getByText('Status hidden')).toBeInTheDocument();
    expect(screen.queryByText('Needs status assignment')).not.toBeInTheDocument();
    expect(document.querySelector('#kanban-scroll-container')).not.toHaveTextContent('1.2.4');
  } else {
    expect(payload).toHaveProperty('project_status_mapping_id', fixture.status.project_status_mapping_id);
    expect(taskColumn(taskName).getByText('Open')).toBeInTheDocument();
  }
  expect(screen.queryByText('Survey task')).not.toBeInTheDocument();
});


it('renders protected, unassigned, and visible tasks in separate list status groups', async () => {
  fixture.viewMode = 'list';
  const base = fixture.tasks[0];
  fixture.getProjectTaskData.mockResolvedValue({
    ...fixture.data,
    tasks: [
      { ...base, status_hidden: true, project_status_mapping_id: null } as typeof base,
      { ...base, task_id: 'unassigned', task_name: 'Unassigned task', project_status_mapping_id: null },
      { ...base, task_id: 'visible', task_name: 'Visible task' },
    ],
  });
  renderBoard([fixture.status as ProjectStatus]);
  await screen.findByRole('button', { name: 'Survey task' });
  for (const [label, taskName] of [
    ['Status hidden', 'Survey task'],
    ['Needs status assignment', 'Unassigned task'],
    ['Open', 'Visible task'],
  ]) {
    const heading = screen.getAllByText(label).find(element => element.closest('tbody > tr'))!.closest('tr')!;
    expect(within(heading.nextElementSibling as HTMLElement).getByRole('button', { name: taskName })).toBeInTheDocument();
  }
});

const checklist = [{
  task_id: 'task-1', checklist_item_id: 'check-1', item_name: 'Existing checklist item', completed: false, order_number: 1,
}];

it.each([
  ['WBS only', ['wbs_code'], false, true],
  ['checklist only', ['checklist_items'], false, false],
  ['scalar and status', ['estimated_hours', 'due_date', 'project_status_mapping_id', 'checklist_items'], true, false],
] as const)('submits only the edited name through the native form with %s masked', async (_case, hiddenFields, statusHidden, checklistVisible) => {
  const task = {
    ...fixture.tasks[0], hidden_fields: hiddenFields,
    estimated_hours: statusHidden ? null : 120,
    due_date: statusHidden ? null : new Date('2026-03-01'),
    ...(statusHidden ? { status_hidden: true, project_status_mapping_id: null } : {}),
  } as typeof fixture.tasks[number];
  fixture.getTasksForPhase.mockResolvedValue({
    ...fixture.data, tasks: [task],
    checklistItems: checklistVisible ? { [task.task_id]: checklist } : {},
  });
  if (statusHidden) fixture.getStatuses.mockResolvedValue([]);
  const name = 'Edited survey task';
  fixture.updateTaskWithChecklist.mockResolvedValue({ ...task, task_name: name });
  renderBoard(statusHidden ? [] : [fixture.status as ProjectStatus]);
  fireEvent.click(await screen.findByText('Survey task'));
  const input = await screen.findByDisplayValue('Survey task');
  expect(Boolean(screen.queryByText('Existing checklist item'))).toBe(checklistVisible);
  fireEvent.change(input, { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText(name);

  expect(fixture.updateTaskWithChecklist).toHaveBeenCalledExactlyOnceWith(task.task_id, { task_name: name });
  expect(fixture.moveTaskToPhase).not.toHaveBeenCalled();
  expect(screen.queryByDisplayValue(name)).not.toBeInTheDocument();
  if (statusHidden) expect(taskColumn(name).getByText('Status hidden')).toBeInTheDocument();
});

it('sends an explicit empty checklist after deleting the last visible item', async () => {
  const task = fixture.tasks[0];
  fixture.getTasksForPhase.mockResolvedValue({
    ...fixture.data, tasks: [task], checklistItems: { [task.task_id]: checklist },
  });
  fixture.updateTaskWithChecklist.mockResolvedValue(task);
  renderBoard([fixture.status as ProjectStatus]);
  fireEvent.click(await screen.findByText('Survey task'));
  await screen.findByText('Existing checklist item');
  fireEvent.mouseDown(document.getElementById('remove-checklist-check-1')!);
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(screen.queryByDisplayValue('Survey task')).not.toBeInTheDocument());
  expect(fixture.updateTaskWithChecklist).toHaveBeenCalledExactlyOnceWith(task.task_id, { checklist_items: [] });
});

it('applies a permitted status change without sending the original order or checklist', async () => {
  const next = { ...fixture.status, project_status_mapping_id: 'next-status', name: 'Review' };
  fixture.getStatuses.mockResolvedValue([fixture.status, next]);
  const task = fixture.tasks[0];
  const moved = { ...task, project_status_mapping_id: next.project_status_mapping_id, order_key: 'a3' };
  fixture.moveTaskToPhase.mockImplementation(async () => {
    fixture.getTasksForPhase.mockResolvedValue({ ...fixture.data, tasks: [moved] });
    return moved;
  });
  renderBoard([fixture.status as ProjectStatus, next as ProjectStatus]);
  fireEvent.click(await screen.findByText('Survey task'));
  fireEvent.change(await screen.findByLabelText('Task status'), { target: { value: next.project_status_mapping_id } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(taskColumn('Survey task').getByText('Review')).toBeInTheDocument());
  expect(fixture.moveTaskToPhase).toHaveBeenCalledExactlyOnceWith(task.task_id, task.phase_id, next.project_status_mapping_id);
  expect(fixture.updateTaskWithChecklist).not.toHaveBeenCalled();
});

it('uses the destination task projection when the native phase move completes', async () => {
  fixture.viewMode = 'list';
  const task = { ...fixture.tasks[0], wbs_code: '1.1.1' };
  const moved = { ...task, phase_id: 'phase-2', project_status_mapping_id: null, status_hidden: true,
    wbs_code: null, hidden_fields: ['wbs_code', 'project_status_mapping_id'], order_key: 'a3' };
  fixture.getProjectTaskData.mockResolvedValue({ ...fixture.data, tasks: [task, fixture.tasks[1]] });
  fixture.moveTaskToPhase.mockImplementation(async () => {
    // Keep subsequent reloads pending so the assertion observes the action result applied by the parent.
    fixture.getProjectTaskData.mockImplementation(() => new Promise(() => {}));
    return moved;
  });
  fixture.tree[0].children = [{ value: 'phase-2', type: 'phase', label: 'Delivery', children: [] }] as never[];
  renderBoard([fixture.status as ProjectStatus]);
  fireEvent.click(await screen.findByRole('button', { name: /Survey task/ }));
  fireEvent.change(await screen.findByLabelText('Select move destination...'), { target: { value: 'phase-2' } });
  fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Move task' })).getByRole('button', { name: 'Move' }));
  await waitFor(() => expect(screen.queryByDisplayValue('Survey task')).not.toBeInTheDocument());
  expect(fixture.moveTaskToPhase).toHaveBeenCalledExactlyOnceWith(task.task_id, 'phase-2', undefined);
  expect(fixture.updateTaskWithChecklist).not.toHaveBeenCalled();
  expect(screen.queryByText('1.1.1')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Delivery'));
  const hiddenHeading = await screen.findByText('Status hidden');
  if (!screen.queryByRole('button', { name: /Survey task/ })) fireEvent.click(hiddenHeading);
  expect(await screen.findByRole('button', { name: /Survey task/ })).toBeInTheDocument();
});


it.each([true, false])('removes the source card after a cross-project editor move (destination readable: %s)', async readable => {
  const task = fixture.tasks[0];
  const otherProject = {
    value: 'project-2', label: 'Destination project', type: 'project',
    children: [{ value: 'phase-3', type: 'phase', label: 'Destination phase', children: [] }],
  };
  fixture.tree.push(otherProject as (typeof fixture.tree)[number]);
  fixture.moveTaskToPhase.mockImplementation(async () => {
    fixture.getTasksForPhase.mockImplementation(() => new Promise(() => {}));
    return readable ? { ...task, phase_id: 'phase-3', hidden_fields: ['description'], description: null } : null;
  });
  try {
    renderBoard([fixture.status as ProjectStatus]);
    fireEvent.click(await screen.findByText('Survey task'));
    fireEvent.change(await screen.findByLabelText('Select move destination...'), { target: { value: 'phase-3' } });
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Move task' })).getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(screen.queryByText('Survey task')).not.toBeInTheDocument());
    expect(screen.queryByDisplayValue('Survey task')).not.toBeInTheDocument();
    expect(fixture.moveTaskToPhase).toHaveBeenCalledExactlyOnceWith(task.task_id, 'phase-3', undefined);
    expect(fixture.updateTaskWithChecklist).not.toHaveBeenCalled();
  } finally {
    fixture.tree.pop();
  }
});

it('shows a neutral completion state, not 0% complete, for a phase whose statuses are hidden', async () => {
  const hidden = { ...fixture.tasks[0], project_status_mapping_id: null, status_hidden: true };
  fixture.getTasksForPhase.mockResolvedValue({ ...fixture.data, tasks: [hidden, fixture.tasks[1]] });
  renderBoard([]);

  await screen.findByText('Survey task');
  expect(await screen.findByText('Progress not available')).toBeInTheDocument();
  // The test translator returns the template, so its presence is the summary line.
  expect(screen.queryByText('{{completed}} / {{total}} done')).not.toBeInTheDocument();
});

it('keeps the completion summary for a phase whose statuses are visible', async () => {
  const closed = { ...fixture.status, is_closed: true };
  fixture.getTasksForPhase.mockResolvedValue({ ...fixture.data, tasks: [fixture.tasks[0]] });
  renderBoard([closed as ProjectStatus]);

  await screen.findByText('Survey task');
  expect(await screen.findByText('{{completed}} / {{total}} done')).toBeInTheDocument();
  expect(screen.queryByText('Progress not available')).not.toBeInTheDocument();
});

async function openEditorAndMoveTo(phaseId: string) {
  fireEvent.click(await screen.findByText('Survey task'));
  const name = await screen.findByDisplayValue('Survey task');
  fireEvent.change(name, { target: { value: 'Edited survey task' } });
  fireEvent.change(await screen.findByLabelText('Select move destination...'), { target: { value: phaseId } });
  return within(await screen.findByRole('alertdialog', { name: 'Move task' }));
}

it('saves unsaved editor changes before a move, and says so, even when the destination hides those fields', async () => {
  fixture.tree[0].children = [{ value: 'phase-2', type: 'phase', label: 'Delivery', children: [] }] as never[];
  const task = fixture.tasks[0];
  fixture.updateTaskWithChecklist.mockResolvedValue({ ...task, task_name: 'Edited survey task' });
  fixture.moveTaskToPhase.mockImplementation(async () => {
    fixture.getTasksForPhase.mockImplementation(() => new Promise(() => {}));
    // The destination restricts the name, so nothing after the move could still save the edit.
    return { ...task, phase_id: 'phase-2', task_name: 'Project task', hidden_fields: ['task_name'] };
  });
  renderBoard([fixture.status as ProjectStatus]);

  const confirm = await openEditorAndMoveTo('phase-2');
  expect(confirm.getByText(/Your unsaved changes will be saved first/)).toBeInTheDocument();
  fireEvent.click(confirm.getByRole('button', { name: 'Move' }));

  await waitFor(() => expect(fixture.moveTaskToPhase).toHaveBeenCalledOnce());
  expect(fixture.updateTaskWithChecklist).toHaveBeenCalledExactlyOnceWith(
    task.task_id, expect.objectContaining({ task_name: 'Edited survey task' }),
  );
  // The edit is written before the move, so the move cannot drop it.
  expect(fixture.updateTaskWithChecklist.mock.invocationCallOrder[0])
    .toBeLessThan(fixture.moveTaskToPhase.mock.invocationCallOrder[0]);
});

it('keeps the editor open with every edit, and moves nothing, when the edits cannot be saved', async () => {
  fixture.tree[0].children = [{ value: 'phase-2', type: 'phase', label: 'Delivery', children: [] }] as never[];
  fixture.updateTaskWithChecklist.mockResolvedValue({ actionError: 'Could not save the task' });
  renderBoard([fixture.status as ProjectStatus]);

  const confirm = await openEditorAndMoveTo('phase-2');
  fireEvent.click(confirm.getByRole('button', { name: 'Move' }));

  await waitFor(() => expect(fixture.updateTaskWithChecklist).toHaveBeenCalledOnce());
  expect(fixture.moveTaskToPhase).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('Edited survey task')).toBeInTheDocument();
});

it('does not claim to save anything when a move carries no other edits', async () => {
  fixture.tree[0].children = [{ value: 'phase-2', type: 'phase', label: 'Delivery', children: [] }] as never[];
  renderBoard([fixture.status as ProjectStatus]);

  fireEvent.click(await screen.findByText('Survey task'));
  await screen.findByDisplayValue('Survey task');
  fireEvent.change(await screen.findByLabelText('Select move destination...'), { target: { value: 'phase-2' } });
  const confirm = within(await screen.findByRole('alertdialog', { name: 'Move task' }));
  expect(confirm.queryByText(/unsaved changes/)).not.toBeInTheDocument();
});
