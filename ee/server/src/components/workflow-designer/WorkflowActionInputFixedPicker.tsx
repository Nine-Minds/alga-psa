'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';

import SearchableSelect, { type SelectOption } from '@alga-psa/ui/components/SearchableSelect';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { AsyncClientPicker } from '@alga-psa/ui/components/AsyncClientPicker';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import UserAndTeamPicker from '@alga-psa/ui/components/UserAndTeamPicker';
import MultiUserAndTeamPicker from '@alga-psa/ui/components/MultiUserAndTeamPicker';
import { BoardPicker } from '@alga-psa/ui/components/settings/general/BoardPicker';
import { getAllContacts, getContactsByClient } from '@alga-psa/clients/actions';
import { getAvailableStatuses, getTicketFieldOptions } from '@alga-psa/integrations/actions';
import { getAllUsersBasic, getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { getTeamAvatarUrlsBatchAction, getTeamsBasic, isTeamActionError } from '@alga-psa/teams/actions';
import { getTicketById } from '@alga-psa/tickets/actions/ticketActions';
import { listTicketFilterContactGroups } from '@alga-psa/tickets/actions/clientLookupActions';
import { getRoles } from '@alga-psa/auth/actions';
import { listWorkflowAssetOptionsAction, listWorkflowContractOptionsAction } from './workflowPickerServerActions';
import { AsyncSearchableSelect } from '@alga-psa/ui/components/AsyncSearchableSelect';
import { formatWorkflowTicketLabel, searchWorkflowTickets } from './workflowTicketPickerSearch';
import { getProjectsWithPhases } from '@alga-psa/projects/actions/projectActions';
import { getProjectTaskData } from '@alga-psa/projects/actions/projectTaskActions';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TFunction } from 'i18next';
import { groupSharedStatusIds, toAnyBoardStatusValue } from './workflowStatusGroups';
import type {
  IBoard,
  IContact,
  IUser,
  ITeam,
  TicketFieldOptions,
} from '@alga-psa/types';
import type { InputMapping, MappingValue } from '@alga-psa/workflows/runtime';

// LEVERAGE: pattern workflow-fixed-picker-copies — ee/packages/workflows/src/components/automation-hub/
// WorkflowActionInputFixedPicker.tsx is a second, diverging copy of this picker (data loading via injected
// actions). Kind support, labels, and fixes (role, ticket search, multi-pickers) land in one copy only.
/** Extra detail about a picked value, for pickers that mix entity kinds (users and teams). */
export type WorkflowPickerChangeMeta = {
  assigneeType?: 'user' | 'team';
  /** For a "(any board)" status choice: every status id the list offered under that name. */
  anyBoardStatusIds?: string[];
};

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
  /** The client's name, for the "Filtered to <client>" note on client-scoped lists. */
  clientName?: string | null;
  parentId?: string | null;
  projectId?: string | null;
  phaseId?: string | null;
  assigneeType?: 'user' | 'team';
  anyBoardStatusIds?: string[];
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
  contactGroups: Array<{ group_id: string; name: string; client_name: string | null }>;
  users: IUser[];
  teams: ITeam[];
  tickets: WorkflowTicketSearchResult[];
  projects: WorkflowProjectPickerProject[];
  projectTasks: WorkflowProjectTaskPickerTask[];
  projectStatuses: WorkflowProjectStatusPickerStatus[];
  roles: Array<{ role_id: string; role_name: string; msp?: boolean | null }>;
  contracts: WorkflowContractPickerContract[];
  assets: WorkflowAssetPickerAsset[];
};

export type WorkflowAssetPickerAsset = {
  asset_id: string;
  asset_name?: string | null;
  asset_tag?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  warranty_end_date?: string | null;
};

export type WorkflowContractPickerContract = {
  contract_id: string;
  contract_name?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  client_contract_id?: string | null;
  decision_due_date?: string | null;
  renewal_mode?: string | null;
  renewal_cycle_key?: string | null;
};

const EMPTY_PICKER_DATA: WorkflowPickerData = {
  ticketOptions: null,
  contacts: [],
  contactGroups: [],
  users: [],
  teams: [],
  tickets: [],
  projects: [],
  projectTasks: [],
  projectStatuses: [],
  roles: [],
  contracts: [],
  assets: [],
};

const EMPTY_TICKET_FIELD_OPTIONS: TicketFieldOptions = {
  boards: [],
  statuses: [],
  priorities: [],
  categories: [],
  users: [],
  locations: [],
};

type DependencyHintDefaults = Partial<Record<string, Record<string, string>>>;

const TICKET_PICKER_DEPENDENCY_HINT_DEFAULTS: DependencyHintDefaults = {
  contact: {
    client_id: 'Choose a fixed client first to load contact options.',
  },
  'contact-group': {
    client_id: 'Choose a fixed client first to load contact group options.',
  },
  'client-location': {
    client_id: 'Choose a fixed client first to load location options.',
  },
  'ticket-category': {
    board_id: 'Choose a fixed board first to load category options.',
  },
  'ticket-category-any': {
    board_id: 'Choose a fixed board first to load category options.',
  },
  'ticket-status': {
    board_id: 'Choose a fixed board first to load status options.',
    ticket_id: 'Choose a fixed ticket first to load status options.',
  },
  'ticket-subcategory': {
    board_id: 'Choose a fixed board first to load subcategory options.',
    category_id: 'Choose a fixed category first to load subcategory options.',
  },
  'project-phase': {
    project_id: 'Choose a fixed project first to load phase options.',
    target_project_id: 'Choose a fixed project first to load phase options.',
    'filters.project_id': 'Choose a fixed project first to load phase options.',
  },
  'project-task': {
    project_id: 'Choose a fixed project first to load task options.',
    phase_id: 'Choose a fixed phase first to load task options.',
    target_project_id: 'Choose a fixed project first to load task options.',
    target_phase_id: 'Choose a fixed phase first to load task options.',
    'filters.project_id': 'Choose a fixed project first to load task options.',
    'filters.phase_id': 'Choose a fixed phase first to load task options.',
  },
  'project-task-status': {
    project_id: 'Choose a fixed project first to load status options.',
    phase_id: 'Choose a fixed phase first to load status options.',
    target_project_id: 'Choose a fixed project first to load status options.',
    target_phase_id: 'Choose a fixed phase first to load status options.',
    'filters.project_id': 'Choose a fixed project first to load status options.',
    'filters.phase_id': 'Choose a fixed phase first to load status options.',
  },
};

export const WORKFLOW_FIXED_PICKER_SUPPORTED_RESOURCES = new Set([
  'board',
  'client',
  'project',
  'project-phase',
  'project-task',
  'project-task-status',
  'contact',
  'contact-group',
  'user',
  'user-or-team',
  'ticket',
  'ticket-status',
  'ticket-priority',
  'ticket-category',
  'ticket-category-any',
  'ticket-subcategory',
  'client-location',
  'role',
  'contract',
  'asset',
]);

/** Kinds that can be picked as a list (array inputs such as recipient or assignee ids). */
export const WORKFLOW_FIXED_PICKER_MULTI_RESOURCES = new Set(
  Array.from(WORKFLOW_FIXED_PICKER_SUPPORTED_RESOURCES).filter((kind) => kind !== 'ticket' && kind !== 'user-or-team')
);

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

/**
 * Resolves a picker's dependencies against the step's input mapping. The result keeps its identity
 * until a resolved value changes, so callers that pass a fresh mapping object on every render (or
 * re-render for unrelated reasons) don't make the picker reload its options. A reload swaps the
 * dedicated picker for the loading placeholder, which closed an open dropdown before the user's
 * pick could land.
 */
const useDependencyResolutions = (
  dependencies: string[] | undefined,
  rootInputMapping: InputMapping
): DependencyResolution[] => {
  const resolutions = (dependencies ?? []).map((dependency) => resolveDependency(rootInputMapping, dependency));
  const signature = JSON.stringify(resolutions);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by value, not identity
  return useMemo(() => resolutions, [signature]);
};

const buildDisabledExplanation = (
  t: TFunction,
  kind: string,
  dependencies: DependencyResolution[]
): string | undefined => {
  const hints = TICKET_PICKER_DEPENDENCY_HINT_DEFAULTS[kind];
  if (!hints) return undefined;

  const unresolved = dependencies.find((dependency) => dependency.status !== 'fixed' && hints[dependency.path]);
  if (!unresolved) return undefined;
  return t(`actionInputFixedPicker.dependencyHints.${kind}.${unresolved.path}`, {
    defaultValue: hints[unresolved.path],
  });
};

const getAssignmentTypeDependencyValue = (
  dependencyValues: Map<string, string>
): 'user' | 'team' | 'queue' | undefined => {
  const candidatePaths = ['assignee.type', 'assignment.primary.type', 'patch.assignment.primary.type'];

  for (const candidatePath of candidatePaths) {
    const value = dependencyValues.get(candidatePath);
    if (value === 'user' || value === 'team' || value === 'queue') {
      return value;
    }
  }

  return undefined;
};

const getWorkflowPickerPlaceholder = (
  t: TFunction,
  field: WorkflowActionInputPickerField,
  isLoading: boolean,
  explanation?: string
): string => {
  if (isLoading) {
    return t('actionInputFixedPicker.loadingOptions', { defaultValue: 'Loading options...' });
  }

  if (explanation) {
    return explanation;
  }

  const hint = field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim();
  if (hint) {
    return hint;
  }

  return t('actionInputFixedPicker.placeholders.field', {
    field: field.name.replace(/_/g, ' '),
    defaultValue: 'Select {{field}}',
  });
};

const getWorkflowPickerSearchPlaceholder = (t: TFunction, field: WorkflowActionInputPickerField): string =>
  field.editor?.fixedValueHint?.trim()
  ?? field.picker?.fixedValueHint?.trim()
  ?? t('actionInputFixedPicker.searchPlaceholder', { defaultValue: 'Search' });

const toBoards = (ticketOptions: TicketFieldOptions | null): IBoard[] =>
  (ticketOptions?.boards ?? []).map((board) => ({
    board_id: board.id,
    board_name: board.name,
    is_default: board.is_default,
    is_inactive: false,
  } as IBoard));

const mapTicketFieldOptions = (
  kind: string,
  ticketOptions: TicketFieldOptions | null,
  detailLabels: WorkflowPickerOptionDetailLabels,
  includeAnyBoardStatus: boolean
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
    case 'ticket-status': {
      // Statuses belong to a board, so the same name can appear once per board. Unscoped lists
      // carry board_name and show it; board-scoped lists drop it (every row is the same board).
      const statusOption = (status: TicketFieldOptions['statuses'][number]): WorkflowPickerOption => ({
        value: status.id,
        label: status.board_name ? `${status.name} · ${status.board_name}` : status.name,
        boardId: status.board_id ?? null,
      });
      if (!includeAnyBoardStatus) return ticketOptions.statuses.map(statusOption);
      // "<name> (any board)" comes first, then that name's board-specific rows.
      const shared = groupSharedStatusIds(ticketOptions.statuses);
      const emitted = new Set<string>();
      const options: WorkflowPickerOption[] = [];
      for (const status of ticketOptions.statuses) {
        if (!shared.has(status.name)) {
          options.push(statusOption(status));
          continue;
        }
        if (emitted.has(status.name)) continue;
        emitted.add(status.name);
        options.push({
          value: toAnyBoardStatusValue(status.name),
          label: detailLabels.anyBoardStatus(status.name),
          anyBoardStatusIds: shared.get(status.name),
        });
        options.push(...ticketOptions.statuses.filter((other) => other.name === status.name).map(statusOption));
      }
      return options;
    }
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
    case 'ticket-category-any': {
      // One dropdown for the whole category tree (like the ticket UI): subcategories show as
      // "Parent → Child" so they're findable by either name; parents keep their plain name.
      const nameById = new Map(ticketOptions.categories.map((category) => [category.id, category.name]));
      return ticketOptions.categories.map((category) => {
        const parentName = category.parent_id ? nameById.get(category.parent_id) : undefined;
        return {
          value: category.id,
          label: parentName ? `${parentName} → ${category.name}` : category.name,
          boardId: category.board_id ?? null,
          parentId: category.parent_id ?? null,
        };
      });
    }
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

/** Second-line wording for record options whose key date matters (contract end, warranty end). */
export type WorkflowPickerOptionDetailLabels = {
  endsOn: (date: string) => string;
  noEndDate: string;
  warrantyEndsOn: (date: string) => string;
  noWarrantyEnd: string;
  anyBoardStatus: (name: string) => string;
  user: (name: string) => string;
  team: (name: string) => string;
};

const DEFAULT_OPTION_DETAIL_LABELS: WorkflowPickerOptionDetailLabels = {
  endsOn: (date) => `Ends ${date}`,
  noEndDate: 'No end date',
  warrantyEndsOn: (date) => `Warranty ends ${date}`,
  noWarrantyEnd: 'No warranty end date',
  anyBoardStatus: (name) => `${name} (any board)`,
  user: (name) => `User: ${name}`,
  team: (name) => `Team: ${name}`,
};

export const useWorkflowPickerOptionDetailLabels = (): WorkflowPickerOptionDetailLabels => {
  const { t } = useTranslation('msp/workflows');
  return useMemo(() => ({
    endsOn: (date) => t('actionInputFixedPicker.details.endsOn', { defaultValue: 'Ends {{date}}', date }),
    noEndDate: t('actionInputFixedPicker.details.noEndDate', { defaultValue: 'No end date' }),
    warrantyEndsOn: (date) => t('actionInputFixedPicker.details.warrantyEndsOn', { defaultValue: 'Warranty ends {{date}}', date }),
    noWarrantyEnd: t('actionInputFixedPicker.details.noWarrantyEnd', { defaultValue: 'No warranty end date' }),
    anyBoardStatus: (name) => t('actionInputFixedPicker.details.anyBoardStatus', { defaultValue: '{{name}} (any board)', name }),
    user: (name) => t('actionInputFixedPicker.details.user', { name, defaultValue: 'User: {{name}}' }),
    team: (name) => t('actionInputFixedPicker.details.team', { name, defaultValue: 'Team: {{name}}' }),
  }), [t]);
};

const dateOnly = (value: string | null | undefined): string | null => (value ? value.slice(0, 10) : null);

export const mapWorkflowPickerOptions = (
  kind: string,
  data: WorkflowPickerData,
  detailLabels: WorkflowPickerOptionDetailLabels = DEFAULT_OPTION_DETAIL_LABELS,
  { includeAnyBoardStatus = false }: { includeAnyBoardStatus?: boolean } = {}
): WorkflowPickerOption[] => {
  switch (kind) {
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
    case 'contact-group':
      return data.contactGroups.map((group) => ({
        value: group.group_id,
        label: [group.client_name, group.name].filter(Boolean).join(' · '),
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
          label: detailLabels.user(`${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username),
          assigneeType: 'user' as const,
        })),
        ...data.teams.map((team) => ({
          value: team.team_id,
          label: detailLabels.team(team.team_name),
          assigneeType: 'team' as const,
        })),
      ];
    case 'role':
      // Workflows notify and assign internal (MSP) users, so client-portal roles are left out.
      return data.roles
        .filter((role) => role.msp !== false)
        .map((role) => ({ value: role.role_id, label: role.role_name }));
    case 'contract':
      // The end date is what contract date triggers fire on, so every row says it (or that there is none).
      return data.contracts.map((contract) => ({
        value: contract.contract_id,
        label: [contract.contract_name || contract.contract_id, contract.client_name].filter(Boolean).join(' · '),
        secondaryLabel: dateOnly(contract.end_date) ? detailLabels.endsOn(dateOnly(contract.end_date)!) : detailLabels.noEndDate,
        clientId: contract.client_id ?? null,
        clientName: contract.client_name ?? null,
      }));
    case 'asset':
      return data.assets.map((asset) => ({
        value: asset.asset_id,
        label: [asset.asset_name || asset.asset_tag || asset.asset_id, asset.client_name].filter(Boolean).join(' · '),
        secondaryLabel: dateOnly(asset.warranty_end_date)
          ? detailLabels.warrantyEndsOn(dateOnly(asset.warranty_end_date)!)
          : detailLabels.noWarrantyEnd,
        keywords: asset.asset_tag ?? undefined,
        clientId: asset.client_id ?? null,
        clientName: asset.client_name ?? null,
      }));
    case 'ticket':
      return data.tickets.map((ticket) => ({
        value: ticket.ticket_id,
        label: ticket.ticket_number ? `${ticket.ticket_number} · ${ticket.title ?? ticket.ticket_id}` : (ticket.title ?? ticket.ticket_id),
      }));
    default:
      return mapTicketFieldOptions(kind, data.ticketOptions, detailLabels, includeAnyBoardStatus);
  }
};

/** Client contracts (contract, client, dates), shared by the contract picker and record fill. */
export const loadWorkflowContracts = async (): Promise<WorkflowContractPickerContract[]> => {
  const result = await listWorkflowContractOptionsAction();
  return result
    .filter((contract) => Boolean(contract.contract_id))
    .map((contract) => ({
      contract_id: contract.contract_id,
      contract_name: contract.contract_name ?? null,
      client_id: contract.client_id ?? null,
      client_name: contract.client_name ?? null,
      start_date: contract.start_date ?? null,
      end_date: contract.end_date ?? null,
      client_contract_id: contract.client_contract_id ?? null,
      decision_due_date: contract.decision_due_date ?? null,
      renewal_mode: contract.renewal_mode ?? null,
      renewal_cycle_key: contract.renewal_cycle_key ?? null,
    }));
};

/** Kinds whose options are narrowed to a client chosen elsewhere (record lists, not lookups). */
const CLIENT_SCOPED_OPTION_KINDS = new Set(['contract']);

/** The fixed client a client-scoped list is narrowed to, if any. */
export const getWorkflowPickerClientScope = (
  kind: string | undefined,
  dependencies: DependencyResolution[]
): string | null => {
  if (!kind || !CLIENT_SCOPED_OPTION_KINDS.has(kind)) return null;
  // Trigger payloads name the client clientId; action inputs name it client_id.
  const scope = dependencies.find(
    (dependency) => (dependency.path === 'client_id' || dependency.path === 'clientId') && dependency.status === 'fixed' && dependency.value
  );
  return scope?.value ?? null;
};

const dedupeWorkflowPickerOptions = (options: WorkflowPickerOption[]): WorkflowPickerOption[] => {
  const seen = new Set<string>();
  return options.filter((option) => (seen.has(option.value) ? false : (seen.add(option.value), true)));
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
    case 'contract': {
      const clientId = getWorkflowPickerClientScope(kind, dependencies);
      return dedupeWorkflowPickerOptions(clientId ? options.filter((option) => option.clientId === clientId) : options);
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
    case 'ticket-category-any': {
      // Parents and subcategories alike; only the board narrows the list.
      const boardId = dependencyValues.get('board_id');
      return boardId ? options.filter((option) => option.boardId === boardId) : options;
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
      const assigneeType = getAssignmentTypeDependencyValue(dependencyValues);
      if (assigneeType === 'user') {
        return options.filter((option) => option.assigneeType === 'user');
      }
      if (assigneeType === 'team' || assigneeType === 'queue') {
        return options.filter((option) => option.assigneeType === 'team');
      }
      return options;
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

const loadWorkflowPickerData = async (
  kind: string,
  dependencies: DependencyResolution[]
): Promise<WorkflowPickerData> => {
  switch (kind) {
    case 'project': {
      const projects = await getProjectsWithPhases();
      return {
        ...EMPTY_PICKER_DATA,
        projects: isActionPermissionError(projects) ? [] : projects,
      };
    }
    case 'project-phase': {
      const projects = await getProjectsWithPhases();
      return {
        ...EMPTY_PICKER_DATA,
        projects: isActionPermissionError(projects) ? [] : projects,
      };
    }
    case 'project-task-status': {
      const projects = await getProjectsWithPhases();
      const safeProjects = isActionPermissionError(projects) ? [] : projects;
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
      const taskData = await getProjectTaskData(projectId);
      return {
        ...EMPTY_PICKER_DATA,
        projectTasks: isActionPermissionError(taskData) ? [] : taskData.tasks,
      };
    }
    case 'ticket-status': {
      const fixedBoard = dependencies.find((dependency) => dependency.path === 'board_id');
      const fixedTicket = dependencies.find((dependency) => dependency.path === 'ticket_id');
      if (!fixedBoard && !fixedTicket) {
        // No board scope declared (e.g. comparing a ticket's status in a condition): offer every ticket status.
        return {
          ...EMPTY_PICKER_DATA,
          ticketOptions: (await getTicketFieldOptions()).options,
        };
      }
      let boardId: string | null = null;

      if (fixedBoard?.status === 'fixed' && fixedBoard.value) {
        boardId = fixedBoard.value;
      } else if (fixedTicket?.status === 'fixed' && fixedTicket.value) {
        const ticket = await getTicketById(fixedTicket.value);
        boardId = ticket?.board_id ?? null;
      }

      if (!boardId) {
        return {
          ...EMPTY_PICKER_DATA,
          ticketOptions: EMPTY_TICKET_FIELD_OPTIONS,
        };
      }

      const { statuses } = await getAvailableStatuses(boardId);
      return {
        ...EMPTY_PICKER_DATA,
        ticketOptions: {
          ...EMPTY_TICKET_FIELD_OPTIONS,
          // One board, so the board name would only repeat on every row.
          statuses: statuses.map(({ board_name: _boardName, ...status }) => status),
        },
      };
    }
    case 'contact': {
      const fixedClient = dependencies.find((dependency) => dependency.path === 'client_id');
      const contacts = fixedClient?.status === 'fixed' && fixedClient.value
        ? await getContactsByClient(fixedClient.value)
        : await getAllContacts();
      return {
        ...EMPTY_PICKER_DATA,
        contacts,
      };
    }
    case 'contact-group': {
      // One client's groups: the fixed client, or the fixed ticket's. With an expression-bound
      // ticket the client is unknown here, so every group is listed under its client's name.
      const ticketId = getResolvedDependencyValue(dependencies, 'ticket_id');
      const clientId = getResolvedDependencyValue(dependencies, 'client_id')
        ?? (ticketId ? (await getTicketById(ticketId))?.client_id : null);
      return {
        ...EMPTY_PICKER_DATA,
        contactGroups: await listTicketFilterContactGroups(clientId),
      };
    }
    case 'client':
      // Clients are searched on the server by the picker itself; there is nothing to preload.
      return EMPTY_PICKER_DATA;
    case 'user':
      return {
        ...EMPTY_PICKER_DATA,
        users: await getAllUsersBasic(true, 'internal'),
      };
    case 'role':
      return {
        ...EMPTY_PICKER_DATA,
        roles: await getRoles(),
      };
    case 'contract':
      return {
        ...EMPTY_PICKER_DATA,
        contracts: await loadWorkflowContracts(),
      };
    case 'asset':
      return {
        ...EMPTY_PICKER_DATA,
        assets: await listWorkflowAssetOptionsAction(),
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
    default:
      return {
        ...EMPTY_PICKER_DATA,
        ticketOptions: (await getTicketFieldOptions()).options,
      };
  }
};

const WorkflowTicketPicker: React.FC<{
  field: WorkflowActionInputPickerField;
  value: string | null;
  onChange: (value: string | null) => void;
  idPrefix: string;
  disabled?: boolean;
}> = ({ field, value, onChange, idPrefix, disabled }) => {
  const { t } = useTranslation('msp/workflows');
  const [selectedLabel, setSelectedLabel] = useState<string | undefined>(undefined);

  // Resolve a readable label for a value that was set earlier (saved mapping, prior run payload).
  useEffect(() => {
    if (!value) {
      setSelectedLabel(undefined);
      return;
    }
    let active = true;
    setSelectedLabel(value);
    getTicketById(value)
      .then((ticket) => {
        if (!active || !ticket) return;
        setSelectedLabel(formatWorkflowTicketLabel(ticket, value));
      })
      .catch((error) => {
        if (!active) return;
        console.error('Failed to load selected workflow ticket picker value:', error);
      });
    return () => {
      active = false;
    };
  }, [value]);

  const loadOptions = useCallback(
    (args: { search: string; page: number; limit: number }) => searchWorkflowTickets(args),
    []
  );

  const placeholder = field.editor?.fixedValueHint?.trim()
    || field.picker?.fixedValueHint?.trim()
    || t('actionInputFixedPicker.ticketSearchPlaceholder', { defaultValue: 'Search tickets by number or title' });

  return (
    <AsyncSearchableSelect
      id={`${idPrefix}-literal-picker`}
      value={value ?? ''}
      onChange={(nextValue, option) => {
        if (option?.label) setSelectedLabel(option.label);
        onChange(nextValue || null);
      }}
      loadOptions={loadOptions}
      limit={25}
      placeholder={t('actionInputFixedPicker.ticketSelect', { defaultValue: 'Select ticket' })}
      searchPlaceholder={placeholder}
      selectedLabel={selectedLabel}
      emptyMessage={t('actionInputFixedPicker.ticketNoMatches', {
        defaultValue: 'No tickets match. Try the ticket number (for example 1122) or words from the title.',
      })}
      dropdownMode="overlay"
      disabled={disabled}
    />
  );
};

const renderDedicatedPicker = ({
  t,
  field,
  pickerKind,
  data,
  dependencyResolutions,
  value,
  onChange,
  idPrefix,
  disabled,
  hideLabel,
}: {
  t: TFunction;
  field: WorkflowActionInputPickerField;
  pickerKind: string;
  data: WorkflowPickerData;
  dependencyResolutions: DependencyResolution[];
  value: string | null;
  onChange: (value: string | null, meta?: WorkflowPickerChangeMeta) => void;
  idPrefix: string;
  disabled?: boolean;
  hideLabel?: boolean;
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
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('actionInputFixedPicker.placeholders.board', { defaultValue: 'Select board' })}
        />
      );
    }
    case 'client': {
      return (
        <ClientPicker
          id={`${idPrefix}-literal-picker`}
          searchClients={searchClientsForPicker}
          selectedClientId={value}
          onSelect={(nextValue) => onChange(nextValue)}
          filterState="active"
          onFilterStateChange={() => {}}
          clientTypeFilter="all"
          onClientTypeFilterChange={() => {}}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('actionInputFixedPicker.placeholders.client', { defaultValue: 'Select client' })}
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
          labelStyle={hideLabel ? 'none' : undefined}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('actionInputFixedPicker.placeholders.contact', { defaultValue: 'Select contact' })}
        />
      );
    case 'user':
      return (
        <UserPicker
          id={`${idPrefix}-literal-picker`}
          label={field.name.replace(/_/g, ' ')}
          labelStyle={hideLabel ? 'none' : undefined}
          value={value ?? ''}
          onValueChange={(nextValue) => onChange(nextValue || null)}
          users={data.users}
          userTypeFilter="internal"
          getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('actionInputFixedPicker.placeholders.user', { defaultValue: 'Select user' })}
          buttonWidth="full"
        />
      );
    case 'user-or-team': {
      const dependencyValues = new Map(
        dependencyResolutions
          .filter((dependency) => dependency.status === 'fixed' && dependency.value)
          .map((dependency) => [dependency.path, dependency.value as string])
      );
      const assigneeType = getAssignmentTypeDependencyValue(dependencyValues);
      const filteredUsers = assigneeType === 'team' || assigneeType === 'queue' ? [] : data.users;
      const filteredTeams = assigneeType === 'user' ? [] : data.teams;

      return (
        <UserAndTeamPicker
          id={`${idPrefix}-literal-picker`}
          label={field.name.replace(/_/g, ' ')}
          labelStyle={hideLabel ? 'none' : undefined}
          value={value ?? ''}
          onValueChange={(nextValue) => onChange(nextValue || null, { assigneeType: 'user' })}
          onTeamSelect={(teamId) => onChange(teamId, { assigneeType: 'team' })}
          users={filteredUsers}
          teams={filteredTeams}
          userTypeFilter="internal"
          getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
          getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('actionInputFixedPicker.placeholders.userOrTeam', { defaultValue: 'Select user or team' })}
          buttonWidth="full"
        />
      );
    }
    case 'ticket':
      return (
        <WorkflowTicketPicker
          field={field}
          value={value}
          onChange={onChange}
          idPrefix={idPrefix}
          disabled={disabled}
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

export const WorkflowActionInputFixedMultiPicker: React.FC<{
  field: WorkflowActionInputPickerField;
  values: string[];
  onChange: (values: string[]) => void;
  idPrefix: string;
  rootInputMapping: InputMapping;
  disabled?: boolean;
}> = ({
  field,
  values,
  onChange,
  idPrefix,
  rootInputMapping,
  disabled,
}) => {
  const { t } = useTranslation('msp/workflows');
  const [data, setData] = useState<WorkflowPickerData>(EMPTY_PICKER_DATA);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const optionDetailLabels = useWorkflowPickerOptionDetailLabels();

  const pickerKind = field.editor?.picker?.resource ?? field.picker?.kind;
  const dependencyResolutions = useDependencyResolutions(
    field.editor?.dependencies ?? field.picker?.dependencies,
    rootInputMapping
  );
  const disabledExplanation = useMemo(
    () => (pickerKind ? buildDisabledExplanation(t, pickerKind, dependencyResolutions) : undefined),
    [dependencyResolutions, pickerKind, t]
  );
  const dependencySignature = useMemo(
    () => JSON.stringify(dependencyResolutions),
    [dependencyResolutions]
  );

  const supportsKind = Boolean(pickerKind && WORKFLOW_FIXED_PICKER_MULTI_RESOURCES.has(pickerKind));

  useEffect(() => {
    if (!pickerKind || !supportsKind) {
      setData(EMPTY_PICKER_DATA);
      setLoadError(null);
      return;
    }

    if (disabledExplanation) {
      setData(EMPTY_PICKER_DATA);
      setLoadError(null);
      return;
    }

    let active = true;
    setIsLoading(true);
    setLoadError(null);

    loadWorkflowPickerData(pickerKind, dependencyResolutions)
      .then((nextData) => {
        if (!active) return;
        setData(nextData);
      })
      .catch((error) => {
        if (!active) return;
        console.error('Failed to load workflow multi-picker options:', error);
        setData(EMPTY_PICKER_DATA);
        setLoadError(error instanceof Error ? error.message : t('actionInputFixedPicker.errors.loadOptions', {
          defaultValue: 'Failed to load options',
        }));
      })
      .finally(() => {
        if (active) {
          setIsLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [dependencyResolutions, dependencySignature, disabledExplanation, pickerKind, supportsKind]);

  const options = useMemo(() => {
    if (!pickerKind || pickerKind === 'user') return [];
    return filterWorkflowPickerOptions(pickerKind, mapWorkflowPickerOptions(pickerKind, data, optionDetailLabels), dependencyResolutions, data);
  }, [data, dependencyResolutions, optionDetailLabels, pickerKind]);

  if (!pickerKind || !supportsKind) {
    return null;
  }

  if (pickerKind === 'client') {
    return (
      <div className="space-y-toolbar" id={`${idPrefix}-literal-multi-picker`}>
        {/* Searches and pages on the server; selected clients are named from their ids. */}
        <AsyncClientPicker
          id={`${idPrefix}-literal-picker`}
          searchClients={searchClientsForPicker}
          selectedClientIds={values}
          onSelectedClientIdsChange={onChange}
          placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('actionInputFixedPicker.addValue', { defaultValue: 'Add a value' })}
          disabled={disabled}
        />
      </div>
    );
  }

  if (pickerKind !== 'user') {
    const labelByValue = new Map(options.map((option) => [option.value, String(option.label)]));
    const remainingOptions = options.filter((option) => !values.includes(option.value));
    const placeholder = field.editor?.fixedValueHint?.trim()
      ?? field.picker?.fixedValueHint?.trim()
      ?? t('actionInputFixedPicker.addValue', { defaultValue: 'Add a value' });
    return (
      <div className="space-y-2" id={`${idPrefix}-literal-multi-picker`}>
        {values.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {values.map((value) => (
              <span
                key={value}
                className="inline-flex items-center gap-1 rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] px-2 py-0.5 text-xs text-[rgb(var(--color-text-700))]"
              >
                {labelByValue.get(value) ?? value}
                <button
                  id={`${idPrefix}-literal-multi-remove-${value}`}
                  type="button"
                  className="text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-text-900))] disabled:opacity-50"
                  onClick={() => onChange(values.filter((item) => item !== value))}
                  disabled={disabled}
                  aria-label={t('actionInputFixedPicker.removeValue', {
                    defaultValue: 'Remove {{label}}',
                    label: labelByValue.get(value) ?? value,
                  })}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <SearchableSelect
          id={`${idPrefix}-literal-picker`}
          options={remainingOptions}
          value=""
          onChange={(next) => {
            if (next && !values.includes(next)) onChange([...values, next]);
          }}
          placeholder={isLoading ? t('actionInputFixedPicker.loadingOptions', { defaultValue: 'Loading options...' }) : placeholder}
          searchPlaceholder={getWorkflowPickerSearchPlaceholder(t, field)}
          emptyMessage={t('actionInputFixedPicker.noMatchingOptions', { defaultValue: 'No matching options' })}
          dropdownMode="overlay"
          disabled={disabled || isLoading || Boolean(disabledExplanation) || Boolean(loadError) || remainingOptions.length === 0}
        />
        {(disabledExplanation || loadError) && (
          <p className="text-[11px] text-gray-500">
            {disabledExplanation ?? loadError}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-help">
      <MultiUserAndTeamPicker
        id={`${idPrefix}-literal-picker`}
        label={field.name.replace(/_/g, ' ')}
        values={values}
        onValuesChange={onChange}
        users={data.users}
        getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
        loading={isLoading}
        error={loadError}
        disabled={disabled || Boolean(disabledExplanation) || Boolean(loadError)}
        placeholder={field.editor?.fixedValueHint?.trim() ?? field.picker?.fixedValueHint?.trim() ?? t('actionInputFixedPicker.placeholders.users', {
          defaultValue: 'Select users',
        })}
      />
      {(disabledExplanation || loadError) && (
        <p className="text-[11px] text-gray-500">
          {disabledExplanation ?? loadError}
        </p>
      )}
    </div>
  );
};

export const WorkflowActionInputFixedPicker: React.FC<{
  field: WorkflowActionInputPickerField;
  value: string | null;
  onChange: (value: string | null, meta?: WorkflowPickerChangeMeta) => void;
  idPrefix: string;
  rootInputMapping: InputMapping;
  disabled?: boolean;
  /** Hide the picker's own visible label when the caller already renders one for the field. */
  hideLabel?: boolean;
  /**
   * Ticket-status lists only: for a name that exists on several boards, offer "<name> (any board)"
   * first. Its value is `toAnyBoardStatusValue(name)`, which the caller must translate.
   */
  includeAnyBoardStatus?: boolean;
}> = ({
  field,
  value,
  onChange,
  idPrefix,
  rootInputMapping,
  disabled,
  hideLabel,
  includeAnyBoardStatus = false,
}) => {
  const { t } = useTranslation('msp/workflows');
  const [data, setData] = useState<WorkflowPickerData>(EMPTY_PICKER_DATA);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadedDependencySignature, setLoadedDependencySignature] = useState<string | null>(null);
  // A client-scoped list (contracts) can be widened to every client; the narrowing is always shown.
  const [showAllClients, setShowAllClients] = useState(false);
  const optionDetailLabels = useWorkflowPickerOptionDetailLabels();

  const pickerKind = field.editor?.picker?.resource ?? field.picker?.kind;
  const dependencyResolutions = useDependencyResolutions(
    field.editor?.dependencies ?? field.picker?.dependencies,
    rootInputMapping
  );
  const disabledExplanation = useMemo(
    () => (pickerKind ? buildDisabledExplanation(t, pickerKind, dependencyResolutions) : undefined),
    [dependencyResolutions, pickerKind, t]
  );
  const dependencySignature = useMemo(
    () => JSON.stringify(dependencyResolutions),
    [dependencyResolutions]
  );
  const baseOptions = useMemo(() => {
    if (!pickerKind) return [];
    return mapWorkflowPickerOptions(pickerKind, data, optionDetailLabels, { includeAnyBoardStatus });
  }, [data, includeAnyBoardStatus, optionDetailLabels, pickerKind]);
  const clientScope = getWorkflowPickerClientScope(pickerKind, dependencyResolutions);
  const filteredOptions = useMemo(() => {
    if (!pickerKind) return [];
    if (clientScope && showAllClients) return dedupeWorkflowPickerOptions(baseOptions);
    return filterWorkflowPickerOptions(pickerKind, baseOptions, dependencyResolutions, data);
  }, [baseOptions, clientScope, dependencyResolutions, pickerKind, showAllClients]);
  const clientScopeName = clientScope
    ? baseOptions.find((option) => option.clientId === clientScope && option.clientName)?.clientName ?? null
    : null;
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

    loadWorkflowPickerData(pickerKind, dependencyResolutions)
      .then((nextData) => {
        if (!active) return;
        setData(nextData);
        setLoadedDependencySignature(dependencySignature);
      })
      .catch((error) => {
        if (!active) return;
        console.error('Failed to load workflow picker options:', error);
        setData(EMPTY_PICKER_DATA);
        setLoadError(error instanceof Error ? error.message : t('actionInputFixedPicker.errors.loadOptions', { defaultValue: 'Failed to load options' }));
      })
      .finally(() => {
        if (active) {
          setIsLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [dependencyResolutions, dependencySignature, disabledExplanation, pickerKind, t]);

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

  const shouldRenderFallback =
    disabled ||
    isLoading ||
    Boolean(disabledExplanation) ||
    Boolean(loadError) ||
    !hasDedicatedPicker;

  return (
    <div className="space-y-2">
      {shouldRenderFallback ? (
        <SearchableSelect
          id={`${idPrefix}-literal-picker`}
          options={pickerOptions}
          value={value ?? ''}
          onChange={(nextValue) => {
            const picked = pickerOptions.find((option) => option.value === nextValue);
            const meta: WorkflowPickerChangeMeta = {};
            if (picked?.assigneeType) meta.assigneeType = picked.assigneeType;
            if (picked?.anyBoardStatusIds) meta.anyBoardStatusIds = picked.anyBoardStatusIds;
            onChange(nextValue || null, Object.keys(meta).length > 0 ? meta : undefined);
          }}
          placeholder={getWorkflowPickerPlaceholder(t, field, isLoading, disabledExplanation)}
          searchPlaceholder={getWorkflowPickerSearchPlaceholder(t, field)}
          emptyMessage={t('actionInputFixedPicker.noMatchingOptions', { defaultValue: 'No matching options' })}
          dropdownMode="overlay"
          disabled={disabled || isLoading || Boolean(disabledExplanation) || Boolean(loadError)}
        />
      ) : (
        renderDedicatedPicker({
          t,
          field,
          pickerKind,
          data,
          dependencyResolutions,
          value,
          onChange,
          idPrefix,
          disabled,
          hideLabel,
        })
      )}
      {clientScope && !isLoading && !disabledExplanation && !loadError && (
        <div id={`${idPrefix}-client-scope`} className="flex flex-wrap items-center gap-1.5 text-[11px] text-[rgb(var(--color-text-500))]">
          <span className="inline-flex items-center rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] px-2 py-0.5 text-[rgb(var(--color-text-700))]">
            {showAllClients
              ? t('actionInputFixedPicker.clientScope.showingAll', { defaultValue: 'Showing every client' })
              : clientScopeName
                ? t('actionInputFixedPicker.clientScope.filteredTo', { defaultValue: 'Filtered to {{client}}', client: clientScopeName })
                : t('actionInputFixedPicker.clientScope.filteredToChosen', { defaultValue: 'Filtered to the chosen client' })}
          </span>
          <button
            id={`${idPrefix}-client-scope-toggle`}
            type="button"
            className="font-medium text-[rgb(var(--color-primary-600))] hover:underline disabled:opacity-50"
            onClick={() => setShowAllClients((current) => !current)}
            disabled={disabled}
          >
            {showAllClients
              ? t('actionInputFixedPicker.clientScope.filterAgain', { defaultValue: 'Only this client' })
              : t('actionInputFixedPicker.clientScope.showAll', { defaultValue: 'Show all clients' })}
          </button>
        </div>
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
