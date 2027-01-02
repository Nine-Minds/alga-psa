'use client';

import React, { useEffect, useMemo, useState } from 'react';

import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import type { ClientPickerSearchFn } from '@alga-psa/ui/components/AsyncClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import UserAndTeamPicker from '@alga-psa/ui/components/UserAndTeamPicker';
import { BoardPicker } from '@alga-psa/ui/components/settings/general/BoardPicker';
import { getAllUsersBasic, getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { getTeamAvatarUrlsBatchAction, getTeamsBasic, isTeamActionError } from '@alga-psa/teams/actions';
import type {
  IBoard,
  IContact,
  IUser,
  ITeam,
  TicketFieldOptions,
} from '@alga-psa/types';
import type { InputMapping, MappingValue } from '@alga-psa/workflows/runtime';

export type WorkflowActionInputPickerField = {
  name: string;
  nullable?: boolean;
  editor?: {
    kind: 'text' | 'picker' | 'color' | 'json' | 'custom';
    dependencies?: string[];
    fixedValueHint?: string;
    allowsDynamicReference?: boolean;
    picker?: {
      resource: string;
    };
  };
  picker?: {
    kind: string;
    dependencies?: string[];
    fixedValueHint?: string;
  };
};

type DependencyStatus = 'fixed' | 'missing' | 'dynamic';

type DependencyResolution = {
  path: string;
  status: DependencyStatus;
  value?: string;
};

type WorkflowPickerOption = SelectOption & {
  boardId?: string | null;
  /** A priority's family (R3), so a board-scoped list can drop the other one. */
  isFromItilStandard?: boolean | null;
  clientId?: string | null;
  parentId?: string | null;
  projectId?: string | null;
  phaseId?: string | null;
  assigneeType?: 'user' | 'team';
};

type WorkflowTicketSearchResult = {
  ticket_id: string;
  ticket_number?: string | null;
  title?: string | null;
  status_name?: string | null;
};

type WorkflowProjectPickerProject = {
  project_id: string;
  project_name: string;
  phases?: Array<{
    phase_id: string;
    phase_name: string;
    statuses?: Array<{ mapping_id: string; name: string }>;
  }>;
};

type WorkflowProjectTaskPickerTask = {
  task_id: string;
  task_name: string;
  phase_id?: string | null;
};

type WorkflowProjectStatusPickerStatus = {
  mapping_id: string;
  name: string;
  project_id: string;
  phase_id?: string | null;
};

type WorkflowPickerData = {
  ticketOptions: TicketFieldOptions | null;
  contacts: IContact[];
  users: IUser[];
  teams: ITeam[];
  tickets: WorkflowTicketSearchResult[];
  projects: WorkflowProjectPickerProject[];
  projectTasks: WorkflowProjectTaskPickerTask[];
  projectStatuses: WorkflowProjectStatusPickerStatus[];
  emailSenders: Array<{ sender_id: string; email_address: string; display_name?: string | null }>;
};

const EMPTY_PICKER_DATA: WorkflowPickerData = {
  ticketOptions: null,
  contacts: [],
  users: [],
  teams: [],
  tickets: [],
  projects: [],
  projectTasks: [],
  projectStatuses: [],
  emailSenders: [],
};

const EMPTY_TICKET_FIELD_OPTIONS: TicketFieldOptions = {
  boards: [],
  statuses: [],
  priorities: [],
  categories: [],
  users: [],
  locations: [],
};

export type WorkflowPickerActions = {
  getAllContacts: () => Promise<IContact[]>;
  getContactsByClient: (clientId: string) => Promise<IContact[]>;
  getAvailableStatuses: (boardId: string) => Promise<{ statuses: TicketFieldOptions['statuses'] }>;
  getTicketFieldOptions: () => Promise<{ options: TicketFieldOptions }>;
  /** Server-side client search, injected by the host (this package may not import @alga-psa/clients). */
  searchClients: ClientPickerSearchFn;
  getTicketById: (ticketId: string) => Promise<{
    ticket_id?: string;
    ticket_number?: string | null;
    title?: string | null;
    board_id?: string | null;
  } | null>;
  getTicketsForList: (input: {
    boardFilterState: 'active' | 'inactive' | 'all';
    searchQuery: string;
  }) => Promise<{ tickets?: WorkflowTicketSearchResult[] } | null>;
  getProjectsWithPhases: () => Promise<WorkflowProjectPickerProject[] | { permissionError: string }>;
  getProjectTaskData: (projectId: string) => Promise<{ tasks: WorkflowProjectTaskPickerTask[] } | { permissionError: string }>;
  getSelectableEmailSenders: () => Promise<Array<{ sender_id: string; email_address: string; display_name?: string | null }>>;
};

type TFn = (key: string, options?: Record<string, unknown>) => string;

const buildTicketPickerDependencyHints = (t: TFn): Partial<Record<string, Record<string, string>>> => ({
  contact: {
    client_id: t('automation.actionInput.dependencyHints.contactClient', { defaultValue: 'Choose a fixed client first to load contact options.' }),
  },
  'client-location': {
    client_id: t('automation.actionInput.dependencyHints.locationClient', { defaultValue: 'Choose a fixed client first to load location options.' }),
  },
  'ticket-category': {
    board_id: t('automation.actionInput.dependencyHints.categoryBoard', { defaultValue: 'Choose a fixed board first to load category options.' }),
  },
  'ticket-status': {
    board_id: t('automation.actionInput.dependencyHints.statusBoard', { defaultValue: 'Choose a fixed board first to load status options.' }),
    ticket_id: t('automation.actionInput.dependencyHints.statusTicket', { defaultValue: 'Choose a fixed ticket first to load status options.' }),
  },
  'ticket-subcategory': {
    board_id: t('automation.actionInput.dependencyHints.subcategoryBoard', { defaultValue: 'Choose a fixed board first to load subcategory options.' }),
    category_id: t('automation.actionInput.dependencyHints.subcategoryCategory', { defaultValue: 'Choose a fixed category first to load subcategory options.' }),
  },
  'project-phase': {
    project_id: t('automation.actionInput.dependencyHints.projectPhaseProject', { defaultValue: 'Choose a fixed project first to load phase options.' }),
    target_project_id: t('automation.actionInput.dependencyHints.projectPhaseTargetProject', { defaultValue: 'Choose a fixed project first to load phase options.' }),
    'filters.project_id': t('automation.actionInput.dependencyHints.projectPhaseFilterProject', { defaultValue: 'Choose a fixed project first to load phase options.' }),
  },
  'project-task': {
    project_id: t('automation.actionInput.dependencyHints.projectTaskProject', { defaultValue: 'Choose a fixed project first to load task options.' }),
    phase_id: t('automation.actionInput.dependencyHints.projectTaskPhase', { defaultValue: 'Choose a fixed phase first to load task options.' }),
    target_project_id: t('automation.actionInput.dependencyHints.projectTaskTargetProject', { defaultValue: 'Choose a fixed project first to load task options.' }),
    target_phase_id: t('automation.actionInput.dependencyHints.projectTaskTargetPhase', { defaultValue: 'Choose a fixed phase first to load task options.' }),
    'filters.project_id': t('automation.actionInput.dependencyHints.projectTaskFilterProject', { defaultValue: 'Choose a fixed project first to load task options.' }),
    'filters.phase_id': t('automation.actionInput.dependencyHints.projectTaskFilterPhase', { defaultValue: 'Choose a fixed phase first to load task options.' }),
  },
  'project-task-status': {
    project_id: t('automation.actionInput.dependencyHints.projectStatusProject', { defaultValue: 'Choose a fixed project first to load status options.' }),
    phase_id: t('automation.actionInput.dependencyHints.projectStatusPhase', { defaultValue: 'Choose a fixed phase first to load status options.' }),
    target_project_id: t('automation.actionInput.dependencyHints.projectStatusTargetProject', { defaultValue: 'Choose a fixed project first to load status options.' }),
    target_phase_id: t('automation.actionInput.dependencyHints.projectStatusTargetPhase', { defaultValue: 'Choose a fixed phase first to load status options.' }),
    'filters.project_id': t('automation.actionInput.dependencyHints.projectStatusFilterProject', { defaultValue: 'Choose a fixed project first to load status options.' }),
    'filters.phase_id': t('automation.actionInput.dependencyHints.projectStatusFilterPhase', { defaultValue: 'Choose a fixed phase first to load status options.' }),
  },
});

export const WORKFLOW_FIXED_PICKER_SUPPORTED_RESOURCES = new Set([
  'board',
  'client',
  'project',
  'project-phase',
  'project-task',
  'project-task-status',
  'contact',
  'user',
  'user-or-team',
  'ticket',
  'ticket-status',
  'ticket-priority',
  'ticket-category',
  'ticket-subcategory',
  'client-location',
  'email-sender',
]);

const DEDICATED_PICKER_KINDS = new Set([
  'board',
  'client',
  'contact',
  'user',
  'user-or-team',
  'ticket',
]);

const getPathSegments = (path: string): string[] =>
  path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);

const getValueAtPath = (value: unknown, path: string): unknown => {
  const segments = getPathSegments(path);
  let current = value;

  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isNaN(index) ? undefined : current[index];
      continue;
    }

    if (!current || typeof current !== 'object') {
      return undefined;
    }

    current = (current as Record<string, unknown>)[segment];
  }

  return current;
};

const resolveDependency = (
  rootInputMapping: InputMapping,
  dependencyPath: string
): DependencyResolution => {
  const rawValue = getValueAtPath(rootInputMapping, dependencyPath) as MappingValue | undefined;

  if (typeof rawValue === 'string' && rawValue.trim().length > 0) {
    return {
      path: dependencyPath,
      status: 'fixed',
      value: rawValue,
    };
  }

  if (rawValue && typeof rawValue === 'object') {
    if ('$expr' in rawValue || '$secret' in rawValue) {
      return {
        path: dependencyPath,
        status: 'dynamic',
      };
    }
  }

  return {
    path: dependencyPath,
    status: 'missing',
  };
};

const buildDisabledExplanation = (
  kind: string,
  dependencies: DependencyResolution[],
  hintsMap: Partial<Record<string, Record<string, string>>>
): string | undefined => {
  const hints = hintsMap[kind];
  if (!hints) return undefined;

  const unresolved = dependencies.find((dependency) => dependency.status !== 'fixed' && hints[dependency.path]);
  return unresolved ? hints[unresolved.path] : undefined;
};

const getWorkflowPickerPlaceholder = (
  field: WorkflowActionInputPickerField,
  isLoading: boolean,
  t: TFn,
  explanation?: string
): string => {
  if (isLoading) {
    return t('automation.actionInput.fallbacks.loadingOptions', { defaultValue: 'Loading options...' });
  }

  if (explanation) {
    return explanation;
  }

  const hint = field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim();
  if (hint) {
    return hint;
  }

  return t('automation.actionInput.fallbacks.selectName', { defaultValue: 'Select {{name}}', name: field.name.replace(/_/g, ' ') });
};

const toBoards = (ticketOptions: TicketFieldOptions | null): IBoard[] =>
  (ticketOptions?.boards ?? []).map((board) => ({
    board_id: board.id,
    board_name: board.name,
    is_default: board.is_default,
    is_inactive: false,
  } as IBoard));

const mapTicketFieldOptions = (
  kind: string,
  ticketOptions: TicketFieldOptions | null
): WorkflowPickerOption[] => {
  if (!ticketOptions) {
    return [];
  }

  switch (kind) {
    case 'board':
      return ticketOptions.boards.map((board) => ({
        value: board.id,
        label: board.name,
      }));
    case 'ticket-status':
      return ticketOptions.statuses.map((status) => ({
        value: status.id,
        label: status.name,
      }));
    case 'ticket-priority':
      return ticketOptions.priorities.map((priority) => ({
        value: priority.id,
        label: priority.name,
        isFromItilStandard: priority.is_from_itil_standard ?? null,
      }));
    case 'ticket-category':
    case 'ticket-subcategory':
      return ticketOptions.categories.map((category) => ({
        value: category.id,
        label: category.name,
        boardId: category.board_id ?? null,
        parentId: category.parent_id ?? null,
      }));
    case 'client-location':
      return ticketOptions.locations.map((location) => ({
        value: location.id,
        label: location.name,
        clientId: location.client_id ?? null,
      }));
    default:
      return [];
  }
};

const mapWorkflowPickerOptions = (
  kind: string,
  data: WorkflowPickerData
): WorkflowPickerOption[] => {
  switch (kind) {
    case 'email-sender':
      return data.emailSenders.map((sender) => ({
        value: sender.sender_id,
        label: sender.display_name ? `${sender.display_name} <${sender.email_address}>` : sender.email_address,
      }));
    case 'project':
      return data.projects.map((project) => ({
        value: project.project_id,
        label: project.project_name,
      }));
    case 'project-phase':
      return data.projects.flatMap((project) =>
        (project.phases ?? []).map((phase) => ({
          value: phase.phase_id,
          label: `${project.project_name} · ${phase.phase_name}`,
          projectId: project.project_id,
        }))
      );
    case 'project-task':
      return data.projectTasks.map((task) => ({
        value: task.task_id,
        label: task.task_name,
        phaseId: task.phase_id ?? null,
      }));
    case 'project-task-status':
      return data.projectStatuses.map((status) => ({
        value: status.mapping_id,
        label: status.name,
        projectId: status.project_id,
        phaseId: status.phase_id ?? null,
      }));
    case 'contact':
      return data.contacts.map((contact) => ({
        value: contact.contact_name_id,
        label: contact.email ? `${contact.full_name} (${contact.email})` : contact.full_name,
        clientId: contact.client_id ?? null,
      }));
    case 'user':
      return data.users.map((user) => ({
        value: user.user_id,
        label: `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username,
      }));
    case 'user-or-team':
      return [
        ...data.users.map((user) => ({
          value: user.user_id,
          label: `User: ${`${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username}`,
          assigneeType: 'user' as const,
        })),
        ...data.teams.map((team) => ({
          value: team.team_id,
          label: `Team: ${team.team_name}`,
          assigneeType: 'team' as const,
        })),
      ];
    case 'ticket':
      return data.tickets.map((ticket) => ({
        value: ticket.ticket_id,
        label: ticket.ticket_number ? `${ticket.ticket_number} · ${ticket.title ?? ticket.ticket_id}` : (ticket.title ?? ticket.ticket_id),
      }));
    default:
      return mapTicketFieldOptions(kind, data.ticketOptions);
  }
};

const filterWorkflowPickerOptions = (
  kind: string,
  options: WorkflowPickerOption[],
  dependencies: DependencyResolution[],
  data: WorkflowPickerData
): WorkflowPickerOption[] => {
  const dependencyValues = new Map(
    dependencies
      .filter((dependency) => dependency.status === 'fixed' && dependency.value)
      .map((dependency) => [dependency.path, dependency.value as string])
  );

  switch (kind) {
    case 'contact': {
      const clientId = dependencyValues.get('client_id');
      return clientId
        ? options.filter((option) => option.clientId === clientId)
        : options;
    }
    case 'client-location': {
      const clientId = dependencyValues.get('client_id');
      return clientId
        ? options.filter((option) => option.clientId === clientId)
        : options;
    }
    case 'ticket-priority': {
      // R3/F093: with a board fixed, the picker offers only the priorities of that board's
      // family — the same rule the server applies on the write. With no fixed board (a condition
      // comparing a ticket's priority, an expression-bound board) every priority stays listed.
      const boardId = dependencyValues.get('board_id');
      if (!boardId) return options;
      const board = data.ticketOptions?.boards.find((candidate) => candidate.id === boardId);
      if (!board) return options;
      return options.filter(
        (option) => Boolean(option.isFromItilStandard) === (board.priority_type === 'itil')
      );
    }
    case 'ticket-category': {
      const boardId = dependencyValues.get('board_id');
      return options.filter(
        (option) =>
          option.parentId === null &&
          (boardId ? option.boardId === boardId : true)
      );
    }
    case 'ticket-subcategory': {
      const boardId = dependencyValues.get('board_id');
      const categoryId = dependencyValues.get('category_id');
      return options.filter(
        (option) =>
          option.parentId !== null &&
          (boardId ? option.boardId === boardId : true) &&
          (categoryId ? option.parentId === categoryId : true)
      );
    }
    case 'project-phase': {
      const projectId = dependencyValues.get('project_id') ?? dependencyValues.get('target_project_id') ?? dependencyValues.get('filters.project_id');
      return projectId ? options.filter((option) => option.projectId === projectId) : options;
    }
    case 'project-task': {
      const phaseId = dependencyValues.get('phase_id') ?? dependencyValues.get('target_phase_id') ?? dependencyValues.get('filters.phase_id');
      return phaseId ? options.filter((option) => option.phaseId === phaseId) : options;
    }
    case 'project-task-status': {
      const projectId = dependencyValues.get('project_id') ?? dependencyValues.get('target_project_id') ?? dependencyValues.get('filters.project_id');
      const phaseId = dependencyValues.get('phase_id') ?? dependencyValues.get('target_phase_id') ?? dependencyValues.get('filters.phase_id');
      return options.filter((option) =>
        (!projectId || option.projectId === projectId) &&
        (!phaseId || option.phaseId === phaseId || option.phaseId === null)
      );
    }
    case 'user-or-team': {
      const assigneeType = dependencyValues.get('assignee.type');
      return assigneeType === 'user' || assigneeType === 'team'
        ? options.filter((option) => option.assigneeType === assigneeType)
        : options;
    }
    default:
      return options;
  }
};

const appendCurrentValueOption = (
  options: WorkflowPickerOption[],
  currentValue: string | null
): WorkflowPickerOption[] => {
  if (!currentValue || options.some((option) => option.value === currentValue)) {
    return options;
  }

  return [
    ...options,
    {
      value: currentValue,
      label: currentValue,
    },
  ];
};

const getResolvedDependencyValueFromAny = (
  dependencies: DependencyResolution[],
  paths: string[]
): string | undefined => {
  for (const path of paths) {
    const value = getResolvedDependencyValue(dependencies, path);
    if (value) return value;
  }
  return undefined;
};

const isActionPermissionErrorLike = (value: unknown): value is { permissionError: string } =>
  Boolean(value && typeof value === 'object' && 'permissionError' in value);

const loadWorkflowPickerData = async (
  kind: string,
  dependencies: DependencyResolution[],
  actions: WorkflowPickerActions
): Promise<WorkflowPickerData> => {
  switch (kind) {
    case 'email-sender':
      return { ...EMPTY_PICKER_DATA, emailSenders: await actions.getSelectableEmailSenders() };
    case 'project': {
      const projects = await actions.getProjectsWithPhases();
      return {
        ...EMPTY_PICKER_DATA,
        projects: isActionPermissionErrorLike(projects) ? [] : projects,
      };
    }
    case 'project-phase': {
      const projects = await actions.getProjectsWithPhases();
      return {
        ...EMPTY_PICKER_DATA,
        projects: isActionPermissionErrorLike(projects) ? [] : projects,
      };
    }
    case 'project-task-status': {
      const projects = await actions.getProjectsWithPhases();
      const safeProjects = isActionPermissionErrorLike(projects) ? [] : projects;
      return {
        ...EMPTY_PICKER_DATA,
        projects: safeProjects,
        projectStatuses: safeProjects.flatMap((project) =>
          (project.phases ?? []).flatMap((phase) =>
            (phase.statuses ?? []).map((status) => ({
              mapping_id: status.mapping_id,
              name: status.name,
              project_id: project.project_id,
              phase_id: phase.phase_id,
            }))
          )
        ),
      };
    }
    case 'project-task': {
      const projectId = getResolvedDependencyValueFromAny(dependencies, ['project_id', 'target_project_id', 'filters.project_id']);
      if (!projectId) return EMPTY_PICKER_DATA;
      const taskData = await actions.getProjectTaskData(projectId);
      return {
        ...EMPTY_PICKER_DATA,
        projectTasks: isActionPermissionErrorLike(taskData) ? [] : taskData.tasks,
      };
    }
    case 'ticket-status': {
      const fixedBoard = dependencies.find((dependency) => dependency.path === 'board_id');
      const fixedTicket = dependencies.find((dependency) => dependency.path === 'ticket_id');
      let boardId: string | null = null;

      if (fixedBoard?.status === 'fixed' && fixedBoard.value) {
        boardId = fixedBoard.value;
      } else if (fixedTicket?.status === 'fixed' && fixedTicket.value) {
        const ticket = await actions.getTicketById(fixedTicket.value);
        boardId = ticket?.board_id ?? null;
      }

      if (!boardId) {
        return {
          ...EMPTY_PICKER_DATA,
          ticketOptions: EMPTY_TICKET_FIELD_OPTIONS,
        };
      }

      const { statuses } = await actions.getAvailableStatuses(boardId);
      return {
        ...EMPTY_PICKER_DATA,
        ticketOptions: {
          ...EMPTY_TICKET_FIELD_OPTIONS,
          statuses,
        },
      };
    }
    case 'contact': {
      const fixedClient = dependencies.find((dependency) => dependency.path === 'client_id');
      const contacts = fixedClient?.status === 'fixed' && fixedClient.value
        ? await actions.getContactsByClient(fixedClient.value)
        : await actions.getAllContacts();
      return {
        ...EMPTY_PICKER_DATA,
        contacts,
      };
    }
    case 'user':
      return {
        ...EMPTY_PICKER_DATA,
        users: await getAllUsersBasic(true, 'internal'),
      };
    case 'user-or-team': {
      const [users, teams] = await Promise.all([
        getAllUsersBasic(true, 'internal'),
        getTeamsBasic(),
      ]);
      const safeTeams = isTeamActionError(teams) ? [] : teams;

      return {
        ...EMPTY_PICKER_DATA,
        users,
        teams: safeTeams.map((team) => ({
          ...team,
          members: [],
        })),
      };
    }
    case 'client':
      // Clients are searched on the server by the picker itself; there is nothing to preload.
      return EMPTY_PICKER_DATA;
    default:
      return {
        ...EMPTY_PICKER_DATA,
        ticketOptions: (await actions.getTicketFieldOptions()).options,
      };
  }
};

const WorkflowTicketPicker: React.FC<{
  field: WorkflowActionInputPickerField;
  value: string | null;
  onChange: (value: string | null) => void;
  idPrefix: string;
  disabled?: boolean;
  actions: WorkflowPickerActions;
}> = ({ field, value, onChange, idPrefix, disabled, actions }) => {
  const { t } = useTranslation('msp/workflows');
  const [search, setSearch] = useState('');
  const [options, setOptions] = useState<WorkflowPickerOption[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const normalizedSearch = search.trim();

    const loadOptions = async () => {
      if (!normalizedSearch) {
        if (value) {
          try {
            setIsLoading(true);
            setLoadError(null);
            const ticket = await actions.getTicketById(value);
            if (!active) return;
            setOptions(ticket?.ticket_id ? ([{
              value: ticket.ticket_id,
              label: ticket.ticket_number ? `${ticket.ticket_number} · ${ticket.title ?? ticket.ticket_id}` : (ticket.title ?? ticket.ticket_id),
            }] satisfies WorkflowPickerOption[]) : []);
          } catch (error) {
            if (!active) return;
            console.error('Failed to load selected workflow ticket picker value:', error);
            setOptions(value ? ([{ value, label: value }] satisfies WorkflowPickerOption[]) : []);
            setLoadError(t('automation.actionInput.errors.loadTicket', { defaultValue: 'Failed to load ticket' }));
          } finally {
            if (active) {
              setIsLoading(false);
            }
          }
          return;
        }

        setOptions([]);
        setLoadError(null);
        setIsLoading(false);
        return;
      }

      try {
        setIsLoading(true);
        setLoadError(null);
        const result = await actions.getTicketsForList({
          boardFilterState: 'active',
          searchQuery: normalizedSearch,
        });
        if (!active) return;
        const mapped: WorkflowPickerOption[] = ((result as { tickets?: WorkflowTicketSearchResult[] } | null)?.tickets ?? [])
          .slice(0, 25)
          .map((ticket) => ({
            value: ticket.ticket_id,
            label: ticket.ticket_number ? `${ticket.ticket_number} · ${ticket.title ?? ticket.ticket_id}` : (ticket.title ?? ticket.ticket_id),
          }));
        setOptions(appendCurrentValueOption(mapped, value));
      } catch (error) {
        if (!active) return;
        console.error('Failed to search tickets for workflow picker:', error);
        setOptions(appendCurrentValueOption([], value));
        setLoadError(t('automation.actionInput.errors.searchTickets', { defaultValue: 'Failed to search tickets' }));
      } finally {
        if (active) {
          setIsLoading(false);
        }
      }
    };

    const timeoutId = window.setTimeout(() => {
      void loadOptions();
    }, normalizedSearch ? 200 : 0);

    return () => {
      active = false;
      window.clearTimeout(timeoutId);
    };
  }, [search, value, actions, t]);

  const placeholder = field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('automation.actionInput.fallbacks.ticketSearchPlaceholder', { defaultValue: 'Search tickets by number or title' });

  return (
    <div className="space-y-field">
      <Input
        id={`${idPrefix}-literal-ticket-search`}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder={placeholder}
        disabled={disabled}
      />
      <CustomSelect
        id={`${idPrefix}-literal-picker`}
        options={options}
        value={value ?? ''}
        onValueChange={(nextValue) => onChange(nextValue || null)}
        placeholder={search.trim().length > 0
          ? t('automation.actionInput.fallbacks.ticketSelect', { defaultValue: 'Select ticket' })
          : t('automation.actionInput.fallbacks.ticketTypeAbove', { defaultValue: 'Type above to search tickets' })}
        disabled={disabled || isLoading || (search.trim().length === 0 && !value)}
      />
      {loadError && (
        <p className="text-[11px] text-gray-500">{loadError}</p>
      )}
    </div>
  );
};

const renderDedicatedPicker = ({
  field,
  pickerKind,
  data,
  dependencyResolutions,
  value,
  onChange,
  idPrefix,
  disabled,
  actions,
  t,
}: {
  field: WorkflowActionInputPickerField;
  pickerKind: string;
  data: WorkflowPickerData;
  dependencyResolutions: DependencyResolution[];
  value: string | null;
  onChange: (value: string | null) => void;
  idPrefix: string;
  disabled?: boolean;
  actions: WorkflowPickerActions;
  t: TFn;
}): React.ReactNode => {
  switch (pickerKind) {
    case 'board': {
      const boards = toBoards(data.ticketOptions);
      return (
        <BoardPicker
          id={`${idPrefix}-literal-picker`}
          boards={boards}
          selectedBoardId={value}
          onSelect={(nextValue) => onChange(nextValue)}
          filterState="active"
          onFilterStateChange={() => {}}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('automation.actionInput.fallbacks.selectBoard', { defaultValue: 'Select board' })}
        />
      );
    }
    case 'client': {
      return (
        <ClientPicker
          id={`${idPrefix}-literal-picker`}
          searchClients={actions.searchClients}
          selectedClientId={value}
          onSelect={(nextValue) => onChange(nextValue)}
          filterState="active"
          onFilterStateChange={() => {}}
          clientTypeFilter="all"
          onClientTypeFilterChange={() => {}}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('automation.actionInput.fallbacks.selectClient', { defaultValue: 'Select client' })}
        />
      );
    }
    case 'contact':
      return (
        <ContactPicker
          id={`${idPrefix}-literal-picker`}
          contacts={data.contacts}
          value={value ?? ''}
          onValueChange={(nextValue) => onChange(nextValue || null)}
          clientId={getResolvedDependencyValue(dependencyResolutions, 'client_id')}
          label={field.name.replace(/_/g, ' ')}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('automation.actionInput.fallbacks.selectContact', { defaultValue: 'Select contact' })}
        />
      );
    case 'user':
      return (
        <UserPicker
          id={`${idPrefix}-literal-picker`}
          label={field.name.replace(/_/g, ' ')}
          value={value ?? ''}
          onValueChange={(nextValue) => onChange(nextValue || null)}
          users={data.users}
          userTypeFilter="internal"
          getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('automation.actionInput.fallbacks.selectUser', { defaultValue: 'Select user' })}
          buttonWidth="full"
        />
      );
    case 'user-or-team':
      return (
        <UserAndTeamPicker
          id={`${idPrefix}-literal-picker`}
          label={field.name.replace(/_/g, ' ')}
          value={value ?? ''}
          onValueChange={(nextValue) => onChange(nextValue || null)}
          onTeamSelect={(teamId) => onChange(teamId)}
          users={data.users}
          teams={data.teams}
          userTypeFilter="internal"
          getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
          getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('automation.actionInput.fallbacks.selectUserOrTeam', { defaultValue: 'Select user or team' })}
          buttonWidth="full"
        />
      );
    case 'ticket':
      return (
        <WorkflowTicketPicker
          field={field}
          value={value}
          onChange={onChange}
          idPrefix={idPrefix}
          disabled={disabled}
          actions={actions}
        />
      );
    default:
      return null;
  }
};

const getResolvedDependencyValue = (
  dependencies: DependencyResolution[],
  path: string
): string | undefined => dependencies.find((dependency) => dependency.path === path && dependency.status === 'fixed')?.value;

export const WorkflowActionInputFixedPicker: React.FC<{
  field: WorkflowActionInputPickerField;
  value: string | null;
  onChange: (value: string | null) => void;
  idPrefix: string;
  rootInputMapping: InputMapping;
  actions: WorkflowPickerActions;
  disabled?: boolean;
}> = ({
  field,
  value,
  onChange,
  idPrefix,
  rootInputMapping,
  actions,
  disabled,
}) => {
  const { t } = useTranslation('msp/workflows');
  const [data, setData] = useState<WorkflowPickerData>(EMPTY_PICKER_DATA);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadedDependencySignature, setLoadedDependencySignature] = useState<string | null>(null);

  const dependencyHints = useMemo(() => buildTicketPickerDependencyHints(t), [t]);

  const pickerKind = field.editor?.picker?.resource ?? field.picker?.kind;
  const dependencyResolutions = useMemo(
    () =>
      (field.editor?.dependencies ?? field.picker?.dependencies ?? []).map((dependency) =>
        resolveDependency(rootInputMapping, dependency)
      ),
    [field.editor?.dependencies, field.picker?.dependencies, rootInputMapping]
  );
  const disabledExplanation = useMemo(
    () => (pickerKind ? buildDisabledExplanation(pickerKind, dependencyResolutions, dependencyHints) : undefined),
    [dependencyResolutions, pickerKind, dependencyHints]
  );
  const dependencySignature = useMemo(
    () => JSON.stringify(dependencyResolutions),
    [dependencyResolutions]
  );
  const baseOptions = useMemo(() => {
    if (!pickerKind) return [];
    return mapWorkflowPickerOptions(pickerKind, data);
  }, [data, pickerKind]);
  const filteredOptions = useMemo(() => {
    if (!pickerKind) return [];
    return filterWorkflowPickerOptions(pickerKind, baseOptions, dependencyResolutions, data);
  }, [baseOptions, dependencyResolutions, pickerKind]);
  const pickerOptions = useMemo(() => {
    return appendCurrentValueOption(filteredOptions, value);
  }, [filteredOptions, value]);
  const hasResolvedDependencies = useMemo(
    () =>
      dependencyResolutions.length > 0 &&
      dependencyResolutions.every((dependency) => dependency.status === 'fixed'),
    [dependencyResolutions]
  );
  const hasDedicatedPicker = pickerKind ? DEDICATED_PICKER_KINDS.has(pickerKind) : false;

  useEffect(() => {
    if (!pickerKind || pickerKind === 'ticket') {
      setData(EMPTY_PICKER_DATA);
      setLoadError(null);
      setLoadedDependencySignature(null);
      return;
    }

    if (disabledExplanation) {
      setData(EMPTY_PICKER_DATA);
      setLoadError(null);
      setLoadedDependencySignature(null);
      return;
    }

    let active = true;
    setIsLoading(true);
    setLoadError(null);
    setLoadedDependencySignature(null);

    loadWorkflowPickerData(pickerKind, dependencyResolutions, actions)
      .then((nextData) => {
        if (!active) return;
        setData(nextData);
        setLoadedDependencySignature(dependencySignature);
      })
      .catch((error) => {
        if (!active) return;
        console.error('Failed to load workflow picker options:', error);
        setData(EMPTY_PICKER_DATA);
        setLoadError(t('automation.actionInput.errors.loadOptions', { defaultValue: 'Failed to load options' }));
      })
      .finally(() => {
        if (active) {
          setIsLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [actions, dependencyResolutions, dependencySignature, disabledExplanation, pickerKind]);

  useEffect(() => {
    if (!hasResolvedDependencies || !value || loadedDependencySignature !== dependencySignature) {
      return;
    }

    const stillValid = filteredOptions.some((option) => option.value === value);
    if (!stillValid) {
      onChange(null);
    }
  }, [dependencySignature, filteredOptions, hasResolvedDependencies, loadedDependencySignature, onChange, value]);

  if (!pickerKind) {
    return null;
  }

  if (pickerKind === 'email-sender' && !isLoading && data.emailSenders.length <= 1) {
    return null;
  }

  const shouldRenderFallback =
    disabled ||
    isLoading ||
    Boolean(disabledExplanation) ||
    Boolean(loadError) ||
    !hasDedicatedPicker;

  return (
    <div className="space-y-head">
      {shouldRenderFallback ? (
        <CustomSelect
          id={`${idPrefix}-literal-picker`}
          options={pickerOptions}
          value={value ?? ''}
          onValueChange={(nextValue) => onChange(nextValue || null)}
          placeholder={getWorkflowPickerPlaceholder(field, isLoading, t, disabledExplanation)}
          disabled={disabled || isLoading || Boolean(disabledExplanation) || Boolean(loadError)}
        />
      ) : (
        renderDedicatedPicker({
          field,
          pickerKind,
          data,
          dependencyResolutions,
          value,
          onChange,
          idPrefix,
          disabled,
          actions,
          t,
        })
      )}
      {(disabledExplanation || loadError) && (
        <p className="text-[11px] text-gray-500">
          {disabledExplanation ?? loadError}
        </p>
      )}
    </div>
  );
};

export default WorkflowActionInputFixedPicker;
