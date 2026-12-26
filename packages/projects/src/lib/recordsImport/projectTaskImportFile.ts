import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { RECORDS_IMPORT_MAX_ROW_BYTES } from '@alga-psa/shared/lib/recordsImport/types';
import type { IAgentResolution, IImportReferenceData, IStatusResolution, ITaskImportRow } from '@alga-psa/types';
import {
  DEFAULT_UNSPECIFIED_STATUS_NAME,
  PROJECT_TASK_RECORDS_IMPORT_FIELDS,
  distinctProjectTaskImportNames,
  projectTaskImportNameKey,
  type ProjectTaskImportFileRow,
} from './fields';
import { groupRowsIntoPhases } from './projectTaskImportRows';

export type ProjectTaskImportLookups = Pick<
  IImportReferenceData, 'userLookup' | 'priorityLookup' | 'serviceLookup' | 'statusLookup' | 'statusLookupByPhase' | 'phases'
>;

export interface ProjectTaskImportFile {
  rows: ProjectTaskImportFileRow[];
  /** Numbered as in the user's file, where row 1 holds the headers. */
  rowNumbers: number[];
  create: { phases: string[]; statuses: string[] };
  /** Tasks with an assignee, and how many different people those are. */
  assignedTaskCount: number;
  assigneeCount: number;
}

const statusKey = (phaseName: string, statusName: string) =>
  `${projectTaskImportNameKey(phaseName)}\0${projectTaskImportNameKey(statusName)}`;

/** The import file for the valid rows of the user's file, with every name the user mapped replaced by its id. */
export function buildProjectTaskImportFile(
  validRows: readonly ITaskImportRow[],
  lookups: ProjectTaskImportLookups,
  agentResolutions: IAgentResolution[],
  statusResolutions: readonly IStatusResolution[],
  defaultPhaseName: string,
): ProjectTaskImportFile {
  const sourceRows = validRows.map((row, index) => ({ ...row, csvRowNumber: row.csvRowNumber ?? index + 2 }));
  const typed = new Map(sourceRows.map((row) => [row.csvRowNumber, row]));
  const resolutions = new Map(statusResolutions.map((resolution) => [statusKey(resolution.phaseName, resolution.originalStatusName), resolution]));

  const status = (phase: string, name: string): Pick<ProjectTaskImportFileRow, 'status_mapping_id' | 'new_status'> => {
    const resolution = resolutions.get(statusKey(phase, name));
    if (resolution?.action === 'map_to_existing' && resolution.mappedStatusId) return { status_mapping_id: resolution.mappedStatusId };
    return { new_status: resolution?.action === 'create' ? name : DEFAULT_UNSPECIFIED_STATUS_NAME };
  };

  const tasks = groupRowsIntoPhases(
    sourceRows, lookups.userLookup, lookups.priorityLookup, lookups.serviceLookup, lookups.statusLookup, lookups.statusLookupByPhase,
    agentResolutions, defaultPhaseName,
  ).flatMap((phase) => phase.tasks.map((task) => ({ phase: phase.phase_name, task, rowNumber: task.csvRowNumber! })))
    .sort((a, b) => a.rowNumber - b.rowNumber);

  const rows = tasks.map(({ phase, task, rowNumber }): ProjectTaskImportFileRow => {
    const source = typed.get(rowNumber);
    const additional = task.assigned_to ? [...new Set(task.additional_agent_ids)] : [];
    return {
      task_name: task.task_name,
      description: task.description ?? undefined,
      phase,
      ...(task.status_mapping_id ? { status_mapping_id: task.status_mapping_id } : task.status_name ? status(phase, task.status_name) : {}),
      assigned_to: task.assigned_to ?? undefined,
      additional_agent_ids: additional.length > 0 ? additional : undefined,
      estimated_hours: source?.estimated_hours?.trim() || undefined,
      start_date: source?.start_date?.trim() || undefined,
      due_date: source?.due_date?.trim() || undefined,
      priority_id: task.priority_id ?? undefined,
      service_id: task.service_id ?? undefined,
      task_type: source?.task_type?.trim() || undefined,
      tags: task.tags.length > 0 ? task.tags : undefined,
    };
  });

  const known = new Set(lookups.phases.map((phase) => projectTaskImportNameKey(phase.phase_name)));
  const assignees = rows.flatMap((row) => row.assigned_to ?? []);
  return {
    rows,
    rowNumbers: tasks.map(({ rowNumber }) => rowNumber),
    create: {
      phases: distinctProjectTaskImportNames(rows.flatMap((row) => row.phase ?? [])).filter((name) => !known.has(projectTaskImportNameKey(name))),
      statuses: distinctProjectTaskImportNames(rows.flatMap((row) => row.new_status ?? [])),
    },
    assignedTaskCount: assignees.length,
    assigneeCount: new Set(assignees).size,
  };
}

/** Room for what replaces the row's names: ids and the row number. */
const RESOLVED_VALUES_LENGTH = 1024;
/** An id with its quotes, doubled in the file, and a comma. */
const AGENT_ID_LENGTH = 41;

/** One row over the engine's limit refuses the whole file, so the preview has to find it first. */
export function isProjectTaskImportRowTooLarge({ csvRowNumber: _, ...row }: ITaskImportRow): boolean {
  const typed = Object.values(row).reduce((length: number, value?: string) => length + (value?.length ?? 0), 0);
  const agents = (row.assigned_to?.split(',').length ?? 0) * AGENT_ID_LENGTH;
  if (typed + agents < RECORDS_IMPORT_MAX_ROW_BYTES / 8) return false; // far from the limit, however much is quoted
  const text = serializeRecordsImportFile(PROJECT_TASK_RECORDS_IMPORT_FIELDS, [{
    task_name: row.task_name, description: row.task_description, phase: row.phase_name, new_status: row.status,
    estimated_hours: row.estimated_hours, start_date: row.start_date, due_date: row.due_date, task_type: row.task_type,
    tags: row.tags?.split(',').map((tag) => tag.trim()).filter(Boolean),
  } satisfies ProjectTaskImportFileRow]);
  // The reader allows two characters for each byte, because quotes are doubled in the file.
  return text.length + agents + RESOLVED_VALUES_LENGTH > RECORDS_IMPORT_MAX_ROW_BYTES * 2;
}
