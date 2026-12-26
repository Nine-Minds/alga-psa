import {
  DEFAULT_PHASE_NAME,
  type IAgentResolution,
  type IGroupedPhaseData,
  type IImportReferenceData,
  type IPhaseTaskValidationResponse,
  type IProjectStatusMapping,
  type ITaskImportRow,
  type ITaskImportValidationResult,
} from '@alga-psa/types';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import { readCsvDecimal, readDayFirstDate } from '@alga-psa/core/csvValues';

/** Reading, checking and grouping the rows of the user's file. Free of server imports: the dialog and the importer share it. */

/**
 * Task dates as they will be stored. A start date after the due date cannot
 * be drawn or scheduled, so it is dropped rather than failing the row.
 */
export function resolveImportTaskDates(row: Pick<ITaskImportRow, 'start_date' | 'due_date'>): { start_date: Date | null; due_date: Date | null } {
  const due_date = parseImportDate(row.due_date);
  const parsedStart = parseImportDate(row.start_date);
  const start_date = parsedStart && due_date && parsedStart > due_date ? null : parsedStart;
  return { start_date, due_date };
}

/**
 * Parse a date string to Date object
 * Supports: YYYY-MM-DD, MM/DD/YYYY, DD/MM/YYYY, DD.MM.YYYY
 */
export function parseImportDate(dateStr: string | undefined): Date | null {
  if (!dateStr?.trim()) return null;

  const trimmed = dateStr.trim();

  // Try YYYY-MM-DD format
  const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const date = new Date(trimmed);
    return isNaN(date.getTime()) ? null : date;
  }

  // Try MM/DD/YYYY or DD/MM/YYYY format
  const slashMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slashMatch) {
    // Assume MM/DD/YYYY (US format)
    const month = parseInt(slashMatch[1], 10);
    const day = parseInt(slashMatch[2], 10);
    const year = parseInt(slashMatch[3], 10);

    // Basic validation
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const date = new Date(year, month - 1, day);
      return isNaN(date.getTime()) ? null : date;
    }
  }

  // Try DD.MM.YYYY; the generic parser would read 03.04.2026 as 4 March
  const dayFirstDate = readDayFirstDate(trimmed);
  if (dayFirstDate !== undefined) return dayFirstDate ? new Date(dayFirstDate) : null;

  // Try parsing as generic date string
  const parsed = new Date(trimmed);
  return isNaN(parsed.getTime()) ? null : parsed;
}

/** Parse a number string to number. The whole text must be the number: `1,5` is not 1. */
export function parseImportNumber(numStr: string | undefined): number | null {
  if (!numStr?.trim()) return null;

  const trimmed = numStr.trim();
  return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed) ? parseFloat(trimmed) : null;
}

/** 03/04/2026 is in March or in April. A day after the 12th, or the same number twice, leaves no doubt. */
function hasTwoReadings(date: string): boolean {
  const parts = /^(\d{1,2})([/-])(\d{1,2})\2(?:\d{4}|\d{2})(?!\d)/.exec(date.trim());
  if (!parts) return false;
  const [first, second] = [Number(parts[1]), Number(parts[3])];
  return first !== second && first <= 12 && second <= 12;
}

export interface AmbiguousImportValue {
  field: 'estimated_hours' | 'start_date' | 'due_date';
  kind: 'number' | 'date';
  value: string;
}

/**
 * The row with its hours written with a decimal point, and without the values that can mean two things in a file of
 * this format. Files with commas or tabs keep reading 03/04/2026 as month/day/year.
 */
export function readImportRowValues(
  row: ITaskImportRow,
  { delimiter, decimalMark }: Pick<CsvFormat, 'delimiter' | 'decimalMark'>,
): { row: ITaskImportRow; ambiguous: AmbiguousImportValue[] } {
  const read = { ...row };
  const ambiguous: AmbiguousImportValue[] = [];
  const leaveOut = (field: AmbiguousImportValue['field'], kind: AmbiguousImportValue['kind']) => {
    ambiguous.push({ field, kind, value: row[field]! });
    delete read[field];
  };
  if (row.estimated_hours?.trim()) {
    const hours = readCsvDecimal(row.estimated_hours, decimalMark);
    if (hours.ok) read.estimated_hours = hours.canonical;
    else if (hours.reason === 'ambiguous') leaveOut('estimated_hours', 'number');
  }
  if (delimiter === ';') {
    for (const field of ['start_date', 'due_date'] as const) {
      if (row[field] && hasTwoReadings(row[field])) leaveOut(field, 'date');
    }
  }
  return { row: read, ambiguous };
}

/**
 * Parse a CSV hours value into the whole minutes stored in
 * project_tasks.estimated_hours (BIGINT minutes, same convention as TaskForm).
 * Returns null for the values the validator already flags as "will be skipped".
 */
export function parseImportHoursToMinutes(hoursStr: string | undefined): number | null {
  const hours = parseImportNumber(hoursStr);
  if (hours === null || hours < 0) return null;
  return Math.round(hours * 60);
}

export type ImportStatusMappingRow = IProjectStatusMapping & {
  phase_id?: string | null;
  status_name?: string;
  name?: string;
};

export function buildStatusLookupFromMappings(
  statusMappings: ImportStatusMappingRow[]
): Record<string, string> {
  const statusLookup: Record<string, string> = {};

  statusMappings.forEach((mapping) => {
    const statusName = mapping.custom_name || mapping.status_name || mapping.name;
    if (statusName) {
      statusLookup[statusName.toLowerCase().trim()] = mapping.project_status_mapping_id;
    }
  });

  return statusLookup;
}

/**
 * Validate phase/task import data using pre-fetched reference data.
 * This is a pure validation function that doesn't fetch any data.
 */
export function validatePhaseTaskImportDataWithReferenceData(
  rows: ITaskImportRow[],
  referenceData: IImportReferenceData
): IPhaseTaskValidationResponse {
  const {
    userLookup,
    priorityLookup,
    serviceLookup,
    statusLookup,
    statusLookupByPhase = {},
  } = referenceData;

  // Collect unique (phase, status) pairs from CSV. We preserve original casing for display
  // while using a normalized key for de-duplication and lookup.
  const csvStatusPairs = new Map<string, { phaseName: string; statusName: string }>();
  rows.forEach(row => {
    const statusName = row.status?.trim();
    if (statusName) {
      const phaseName = row.phase_name?.trim() || DEFAULT_PHASE_NAME;
      const key = `${phaseName.toLowerCase()}::${statusName.toLowerCase()}`;
      if (!csvStatusPairs.has(key)) {
        csvStatusPairs.set(key, { phaseName, statusName });
      }
    }
  });

  const unmatchedStatuses: Array<{ phaseName: string; statusName: string }> = [];
  csvStatusPairs.forEach(({ phaseName, statusName }) => {
    const lookup = statusLookupByPhase[phaseName.toLowerCase()] || statusLookup;
    if (!lookup[statusName.toLowerCase()]) {
      unmatchedStatuses.push({ phaseName, statusName });
    }
  });

  // Collect unique agent names from CSV that don't match existing users
  const unmatchedAgents: string[] = [];
  const csvAgentNames = new Set<string>();
  rows.forEach(row => {
    if (row.assigned_to?.trim()) {
      const agentNames = row.assigned_to.split(',').map(name => name.trim()).filter(name => name);
      agentNames.forEach(agentName => {
        csvAgentNames.add(agentName);
      });
    }
  });

  csvAgentNames.forEach(agentName => {
    const normalizedName = agentName.toLowerCase();
    if (!userLookup[normalizedName]) {
      unmatchedAgents.push(agentName);
    }
  });

  // Validate each row
  const validationResults: ITaskImportValidationResult[] = rows.map((row, index) => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const rowNumber = row.csvRowNumber ?? index + 2; // +2 for 1-based indexing and header row

    // Required field validation
    if (!row.task_name?.trim()) {
      errors.push('Task name is required');
    }

    // Name matching validation - supports comma-separated agents
    if (row.assigned_to?.trim()) {
      const agentNames = row.assigned_to.split(',').map(name => name.trim()).filter(name => name);
      const notFoundAgents: string[] = [];

      agentNames.forEach(agentName => {
        const normalizedName = agentName.toLowerCase();
        if (!userLookup[normalizedName]) {
          notFoundAgents.push(agentName);
        }
      });

      if (notFoundAgents.length > 0) {
        if (notFoundAgents.length === agentNames.length) {
          warnings.push(`User(s) "${notFoundAgents.join(', ')}" not found - task will be unassigned`);
        } else {
          warnings.push(`User(s) "${notFoundAgents.join(', ')}" not found - will be skipped`);
        }
      }
    }

    if (row.priority?.trim()) {
      const normalizedPriority = row.priority.toLowerCase().trim();
      if (!priorityLookup[normalizedPriority]) {
        warnings.push(`Priority "${row.priority}" not found - will be skipped`);
      }
    }

    if (row.service?.trim()) {
      const normalizedService = row.service.toLowerCase().trim();
      if (!serviceLookup[normalizedService]) {
        warnings.push(`Service "${row.service}" not found - will be skipped`);
      }
    }

    // Date validation
    if (row.start_date?.trim() && !parseImportDate(row.start_date)) {
      warnings.push(`Invalid date format for start_date: "${row.start_date}" - will be skipped`);
    }
    if (row.due_date?.trim()) {
      const parsedDate = parseImportDate(row.due_date);
      if (!parsedDate) {
        warnings.push(`Invalid date format for due_date: "${row.due_date}" - will be skipped`);
      }
    }
    if (!resolveImportTaskDates(row).start_date && parseImportDate(row.start_date) && parseImportDate(row.due_date)) {
      warnings.push(`start_date "${row.start_date}" is after due_date "${row.due_date}" - start date will be skipped`);
    }

    // Number validation
    if (row.estimated_hours?.trim()) {
      const parsed = parseImportNumber(row.estimated_hours);
      if (parsed === null || parsed < 0) {
        warnings.push(`Invalid estimated_hours: "${row.estimated_hours}" - will be skipped`);
      }
    }

    if (row.actual_hours?.trim()) {
      warnings.push('Actual Hours is derived from linked time entries and will be ignored');
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
      rowNumber,
      data: row,
    };
  });

  return {
    validationResults,
    userLookup,
    priorityLookup,
    serviceLookup,
    statusLookup,
    statusLookupByPhase,
    unmatchedStatuses,
    unmatchedAgents,
  };
}

/**
 * Group CSV rows into phases and tasks structure
 */
export function groupRowsIntoPhases(
  rows: ITaskImportRow[],
  userLookup: Record<string, string>,
  priorityLookup: Record<string, string>,
  serviceLookup: Record<string, string>,
  statusLookup: Record<string, string> = {},
  statusLookupByPhase: Record<string, Record<string, string>> = {},
  agentResolutions: IAgentResolution[] = [],
  defaultPhaseName: string = DEFAULT_PHASE_NAME
): IGroupedPhaseData[] {
  const phaseMap = new Map<string, IGroupedPhaseData>();

  // Build a map of agent resolutions for quick lookup
  const agentResolutionMap = new Map<string, IAgentResolution>();
  agentResolutions.forEach(resolution => {
    agentResolutionMap.set(resolution.originalAgentName.toLowerCase().trim(), resolution);
  });

  const fallbackPhaseName = defaultPhaseName?.trim() || DEFAULT_PHASE_NAME;

  for (const row of rows) {
    if (!row.task_name?.trim()) continue;

    const phaseName = row.phase_name?.trim() || fallbackPhaseName;

    if (!phaseMap.has(phaseName)) {
      phaseMap.set(phaseName, {
        phase_name: phaseName,
        description: null,
        tasks: [],
      });
    }

    // Parse comma-separated agents: first = primary assigned_to, rest = additional agents
    const agentNames = row.assigned_to
      ? row.assigned_to.split(',').map(name => name.trim()).filter(name => name)
      : [];

    // Resolve agent IDs using userLookup and agentResolutions
    const resolveAgentId = (agentName: string): string | null => {
      const normalizedName = agentName.toLowerCase().trim();

      // First check if there's a direct match in userLookup
      if (userLookup[normalizedName]) {
        return userLookup[normalizedName];
      }

      // Check if there's a resolution for this agent
      const resolution = agentResolutionMap.get(normalizedName);
      if (resolution) {
        if (resolution.action === 'map_to_existing' && resolution.mappedUserId) {
          return resolution.mappedUserId;
        }
        // If action is 'skip', return null
        return null;
      }

      // No match found
      return null;
    };

    const primaryAgentId = agentNames.length > 0 ? resolveAgentId(agentNames[0]) : null;
    // Filter out additional agents that match the primary agent to avoid constraint violations
    const additionalAgentIds = agentNames.slice(1)
      .map(name => resolveAgentId(name))
      .filter((id): id is string => id !== null && id !== primaryAgentId);

    const priorityName = row.priority?.toLowerCase().trim() || '';
    const serviceName = row.service?.toLowerCase().trim() || '';
    const statusName = row.status?.trim() || '';
    const statusNameLower = statusName.toLowerCase();
    const phaseStatusLookup = statusLookupByPhase[phaseName.toLowerCase().trim()] || statusLookup;

    phaseMap.get(phaseName)!.tasks.push({
      task_name: row.task_name.trim(),
      description: row.task_description?.trim() || null,
      assigned_to: primaryAgentId,
      additional_agent_ids: additionalAgentIds,
      estimated_hours: parseImportHoursToMinutes(row.estimated_hours),
      actual_hours: null,
      ...resolveImportTaskDates(row),
      priority_id: priorityLookup[priorityName] || null,
      service_id: serviceLookup[serviceName] || null,
      task_type_key: row.task_type?.trim() || 'task',
      status_name: statusName || null,
      status_mapping_id: phaseStatusLookup[statusNameLower] || null,
      tags: row.tags ? row.tags.split(',').map(t => t.trim()).filter(t => t) : [],
      csvRowNumber: row.csvRowNumber,
    });
  }

  // Sort phases: named phases in order of appearance, then the fallback phase last
  const phases = Array.from(phaseMap.values());
  phases.sort((a, b) => {
    if (a.phase_name === fallbackPhaseName) return 1;
    if (b.phase_name === fallbackPhaseName) return -1;
    return 0;
  });

  return phases;
}
