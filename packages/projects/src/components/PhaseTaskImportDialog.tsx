'use client';

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import Link from 'next/link';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Switch } from '@alga-psa/ui/components/Switch';
import type { ColumnDefinition } from '@alga-psa/types';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import type { IUser } from '@alga-psa/types';
import { Upload, AlertTriangle, Check, ChevronDown, ChevronRight } from 'lucide-react';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import { mapGermanColumns } from '@alga-psa/core/germanColumnNames';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { PreviousRecordsImportButton, RecordsImportFooter, RecordsImportProgress } from '@alga-psa/ui/components/recordsImport/RecordsImportProgress';
import { useRecordsImport } from '@alga-psa/ui/components/recordsImport/useRecordsImport';
import { CsvFileFormatControls, CsvUnevenRowsNotice } from '@alga-psa/ui/components/csvFile/CsvFileFormatControls';
import { useCsvFile } from '@alga-psa/ui/components/csvFile/useCsvFile';
import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { generatePhaseTaskCSVTemplate, getImportReferenceData } from '../actions/phaseTaskImportActions';
import {
  MAX_PROJECT_TASK_IMPORT_CREATED_PHASES,
  MAX_PROJECT_TASK_IMPORT_CREATED_STATUSES,
  MAX_PROJECT_TASK_IMPORT_ROWS,
  PROJECT_TASK_IMPORT_NOTIFY_DEFAULT,
  PROJECT_TASK_RECORDS_IMPORT_FIELDS,
  projectTaskImportNameKey,
} from '../lib/recordsImport/fields';
import { buildProjectTaskImportFile, isProjectTaskImportRowTooLarge } from '../lib/recordsImport/projectTaskImportFile';
import { groupRowsIntoPhases, readImportRowValues, validatePhaseTaskImportDataWithReferenceData } from '../lib/recordsImport/projectTaskImportRows';
import {
  MappableTaskField,
  ICSVTaskColumnMapping,
  ITaskImportRow,
  ITaskImportValidationResult,
  IImportReferenceData,
  IStatusResolution,
  IUnmatchedStatusInfo,
  StatusResolutionAction,
  IAgentResolution,
  IUnmatchedAgentInfo,
  AgentResolutionAction,
  TASK_IMPORT_FIELDS,
  DEFAULT_PHASE_NAME,
  isRecordsImportActive,
} from '@alga-psa/types';
import type { IProjectStatusMapping } from '@alga-psa/types';
import { useTranslation } from 'react-i18next';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';

interface PhaseTaskImportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  /** A background import into this project ended; the project behind the dialog is out of date. */
  onImportFinished: () => void;
}

type ImportStep = 'upload' | 'mapping' | 'preview' | 'agent_resolution' | 'status_resolution';

interface ImportOptions {
  skipInvalidRows: boolean;
}

// Threshold for showing confirmation before import
const LARGE_IMPORT_THRESHOLD = 100;

// The structure preview lists tasks to recognise the file by, not all of a large one.
const MAX_LISTED_TASKS_PER_PHASE = 100;
const MAX_TASKS_EXPANDED_AT_FIRST = 1000;

type ShownImportOptions = { projectId?: string; notifyAssignees?: boolean };

const statusPairKey = (phaseName: string, statusName: string) => `${projectTaskImportNameKey(phaseName)}::${projectTaskImportNameKey(statusName)}`;
const statusMappingLabel = (mapping: IProjectStatusMapping, fallback: string) =>
  mapping.custom_name || mapping.status_name || mapping.name || fallback;

/**
 * Recompute the set of unmatched (phase, status) pairs given the current fallback phase.
 *
 * The fallback phase determines the effective phase for rows whose phase_name is blank,
 * which in turn determines which phase-scoped status set their statuses are looked up in.
 */
function computeUnmatchedStatusState(
  validationResults: ITaskImportValidationResult[],
  defaultPhaseName: string,
  statusLookup: Record<string, string>,
  statusLookupByPhase: Record<string, Record<string, string>>
): {
  unmatchedStatuses: Array<{ phaseName: string; statusName: string }>;
  unmatchedStatusInfo: IUnmatchedStatusInfo[];
} {
  const fallbackPhase = defaultPhaseName?.trim() || DEFAULT_PHASE_NAME;
  const pairs = new Map<string, { phaseName: string; statusName: string }>();
  const infoMap = new Map<string, IUnmatchedStatusInfo>();

  for (const result of validationResults) {
    const statusName = result.data.status?.trim();
    if (!statusName) continue;
    const phaseName = result.data.phase_name?.trim() || fallbackPhase;
    const lookup = statusLookupByPhase[phaseName.toLowerCase()] || statusLookup;
    if (lookup[statusName.toLowerCase()]) continue;

    const key = `${phaseName.toLowerCase()}::${statusName.toLowerCase()}`;
    if (!pairs.has(key)) {
      pairs.set(key, { phaseName, statusName });
      infoMap.set(key, {
        statusName,
        phaseName,
        taskCount: 0,
        taskNames: [],
      });
    }
    const info = infoMap.get(key)!;
    info.taskCount++;
    if (info.taskNames.length < 3) {
      info.taskNames.push(result.data.task_name || 'Unnamed task');
    }
  }

  return {
    unmatchedStatuses: Array.from(pairs.values()),
    unmatchedStatusInfo: Array.from(infoMap.values()),
  };
}

// Without "Aufgabentyp" and "Typ": the importer stores that cell as the key of a type, and "Fehler" is no key.
const GERMAN_COLUMNS = {
  subject: 'task_name',
  description: 'task_description',
  priority: 'priority',
  assigned_to: 'assigned_to',
  due_at: 'due_date',
  start_at: 'start_date',
  phase: 'phase_name',
  task: 'task_name',
  service: 'service',
  estimated_hours: 'estimated_hours',
  actual_hours: 'actual_hours',
  tags: 'tags',
} as const;

/** Maps columns by their header names, English first. */
function autoMapColumns(headers: string[]): ICSVTaskColumnMapping[] {
  const fields = mapGermanColumns<MappableTaskField>(headers, GERMAN_COLUMNS, (header) => {
    const headerLower = header.toLowerCase().replace(/[_\s-]/g, '');
    if (headerLower === 'typ') return null;
    let taskField: MappableTaskField | null = null;

    // Try to match header to field
    Object.entries(TASK_IMPORT_FIELDS).forEach(([field, { label }]) => {
      const fieldLower = field.toLowerCase().replace(/[_\s-]/g, '');
      const labelLower = label.toLowerCase().replace(/[_\s-*]/g, '');
      // A part of a field name counts from the start of a word: "Start" and "Desc", but not the "art" (German: type) in "start date".
      const words = field.split('_');
      const startsWord = words.some((_, index) => words.slice(index).join('').startsWith(headerLower));

      if (headerLower === fieldLower || headerLower === labelLower ||
          headerLower.includes(fieldLower) || startsWord) {
        taskField = field as MappableTaskField;
      }
    });

    return taskField;
  });
  return headers.map((csvHeader, index) => ({ csvHeader, taskField: fields[index] }));
}

const PhaseTaskImportDialog: React.FC<PhaseTaskImportDialogProps> = ({
  isOpen,
  onClose,
  projectId,
  onImportFinished,
}) => {
  const { t } = useTranslation(['features/projects', 'common']);
  // Row counts followed the browser's grouping separators, not the app's.
  const { formatNumber } = useFormatters();
  const importT = useCallback((key: string, fallback: string, options?: Record<string, unknown>) =>
    t(`import.${key}`, { defaultValue: fallback, ...(options ?? {}) }), [t]);
  const importFieldLabel = useCallback((fieldKey: string, fallback: string) =>
    importT(`fields.${fieldKey}`, fallback), [importT]);
  // Reported below, where the import's project is known.
  const run = useRecordsImport('project_tasks', { isOpen, onFinished: () => undefined });
  const [step, setStep] = useState<ImportStep>('upload');
  const [file, setFile] = useState<File | null>(null);
  // LEVERAGE: Adopt decodeSpreadsheetBytes from @alga-psa/core/csvFile for automatic encoding detection.
  const csv = useCsvFile();
  const { contents, clear: clearCsv } = csv;
  // LEVERAGE: pattern spreadsheet-column-mapping — hand-rolled header-to-field mapping step; see SpreadsheetColumnMappingStep (packages/ui), used first by the price book import.
  const [columnMappings, setColumnMappings] = useState<ICSVTaskColumnMapping[]>([]);
  const [validationResults, setValidationResults] = useState<ITaskImportValidationResult[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [importOptions, setImportOptions] = useState<ImportOptions>({
    skipInvalidRows: false,
  });
  const [isProcessing, setIsProcessing] = useState(false);
  const [toggledPhases, setToggledPhases] = useState<Set<string>>(new Set());

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [referenceData, setReferenceData] = useState<IImportReferenceData | null>(null);

  // Default fallback selections (apply when CSV row has no phase/status)
  const [defaultPhaseName, setDefaultPhaseName] = useState<string>(DEFAULT_PHASE_NAME);
  const [defaultStatusMappingId, setDefaultStatusMappingId] = useState<string>('');

  // Preview filter for the validation results table
  const [previewRowFilter, setPreviewRowFilter] = useState<'all' | 'imported' | 'skipped'>('all');

  // What the user chose for an unmatched status, by phase and status. Without a choice it is "use default".
  const [statusChoices, setStatusChoices] = useState<Record<string, Pick<IStatusResolution, 'action' | 'mappedStatusId'>>>({});

  // Agent resolution state
  const [unmatchedAgents, setUnmatchedAgents] = useState<string[]>([]);
  const [unmatchedAgentInfo, setUnmatchedAgentInfo] = useState<IUnmatchedAgentInfo[]>([]);
  const [agentResolutions, setAgentResolutions] = useState<IAgentResolution[]>([]);

  // Track if rows were truncated due to limit
  const rowsTruncated = contents && contents.rows.length > MAX_PROJECT_TASK_IMPORT_ROWS
    ? { original: contents.rows.length + contents.unevenRows.length, kept: MAX_PROJECT_TASK_IMPORT_ROWS }
    : null;

  // Confirmation state for large imports
  const [importConfirmed, setImportConfirmed] = useState(false);
  const [repeatConfirmed, setRepeatConfirmed] = useState(false);

  const [notifyAssignees, setNotifyAssignees] = useState(PROJECT_TASK_IMPORT_NOTIFY_DEFAULT);
  /** What the last import was started with, until the first poll brings its options. */
  const [startedOptions, setStartedOptions] = useState<ShownImportOptions | null>(null);

  // Handle page size change - reset to page 1
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  const resetSteps = useCallback(() => {
    setStep('upload');
    setFile(null);
    clearCsv();
    setColumnMappings([]);
    setValidationResults([]);
    setErrors([]);
    setImportOptions({ skipInvalidRows: false });
    setIsProcessing(false);
    setToggledPhases(new Set());
    setCurrentPage(1);
    setPageSize(10);
    setReferenceData(null);
    setStatusChoices({});
    setUnmatchedAgents([]);
    setUnmatchedAgentInfo([]);
    setAgentResolutions([]);
    setDefaultPhaseName(DEFAULT_PHASE_NAME);
    setDefaultStatusMappingId('');
    setPreviewRowFilter('all');
    setImportConfirmed(false);
    setRepeatConfirmed(false);
    setNotifyAssignees(PROJECT_TASK_IMPORT_NOTIFY_DEFAULT);
  }, [clearCsv]);

  // Reset state when dialog opens
  useEffect(() => {
    if (isOpen) resetSteps();
  }, [isOpen, resetSteps]);

  const handleFileUpload = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const uploadedFile = event.target.files?.[0];
    if (!uploadedFile) return;

    setFile(uploadedFile);
    setErrors([]);
    setImportConfirmed(false);
    setRepeatConfirmed(false);
    setNotifyAssignees(PROJECT_TASK_IMPORT_NOTIFY_DEFAULT);
    setIsProcessing(true);

    try {
      const { headers } = await csv.open(uploadedFile);
      setColumnMappings(autoMapColumns(headers));
      setStep('mapping');
    } catch (error) {
      setFile(null);
      setErrors([csv.errorText(error) ?? (error instanceof Error ? error.message : importT('readCsvError', 'Error reading CSV file'))]);
    } finally {
      setIsProcessing(false);
    }
  }, [csv, importT]);

  const handleFormatChange = useCallback((change: Partial<CsvFormat>) => {
    try {
      const { headers } = csv.change(change);
      setErrors([]);
      // The user's own choices stay unless the columns changed.
      setColumnMappings(prev => prev.length === headers.length && prev.every((mapping, index) => mapping.csvHeader === headers[index])
        ? prev
        : autoMapColumns(headers));
      return null;
    } catch (error) {
      return csv.errorText(error) ?? importT('readCsvError', 'Error reading CSV file');
    }
  }, [csv, importT]);

  const handleMapColumn = useCallback((csvHeader: string, fieldKey: string) => {
    setColumnMappings(prev =>
      prev.map((mapping): ICSVTaskColumnMapping =>
        mapping.csvHeader === csvHeader
          ? { ...mapping, taskField: fieldKey === 'unassigned' ? null : fieldKey as MappableTaskField }
          : mapping
      )
    );
  }, []);

  const validateMappings = useCallback(() => {
    const errors: string[] = [];
    const requiredFields: MappableTaskField[] = ['task_name'];

    for (const requiredField of requiredFields) {
      if (!columnMappings.some(mapping => mapping.taskField === requiredField)) {
        errors.push(importT('requiredFieldNotMapped', 'Required field "{{fieldLabel}}" is not mapped', {
          fieldLabel: importFieldLabel(requiredField, TASK_IMPORT_FIELDS[requiredField].label),
        }));
      }
    }

    return errors;
  }, [columnMappings, importFieldLabel, importT]);

  const handlePreview = useCallback(async () => {
    const mappingErrors = validateMappings();
    if (mappingErrors.length > 0) {
      setErrors(mappingErrors);
      return;
    }

    if (!contents) return;

    setIsProcessing(true);
    setErrors([]);

    try {
      // Map CSV data to ITaskImportRow objects, numbered as in the user's file
      const readRows = contents.rows.slice(0, MAX_PROJECT_TASK_IMPORT_ROWS).map((row, rowIndex) => {
        const mappedData: ITaskImportRow = { csvRowNumber: contents.rowNumbers[rowIndex] };
        columnMappings.forEach((mapping, index) => {
          if (mapping.taskField) {
            (mappedData as Record<string, string>)[mapping.taskField] = row[index] || '';
          }
        });
        return readImportRowValues(mappedData, contents.format);
      });

      // Fetch all reference data in a single transaction
      const reference = await getImportReferenceData(projectId);

      // Validate the data using the pre-fetched reference data (pure function)
      const validationResponse = validatePhaseTaskImportDataWithReferenceData(readRows.map(({ row }) => row), reference);
      validationResponse.validationResults.forEach((result, index) => {
        result.warnings.push(...readRows[index].ambiguous.map(({ kind, field, value }) =>
          csv.ambiguousText(kind, importFieldLabel(field, TASK_IMPORT_FIELDS[field].label), value)));
      });
      for (const result of validationResponse.validationResults) {
        if (!isProjectTaskImportRowTooLarge(result.data)) continue;
        result.isValid = false;
        result.errors.push(importT('rowTooLarge', 'This row is too long to import. Shorten its description.'));
      }

      setReferenceData(reference);
      setValidationResults([
        ...validationResponse.validationResults,
        ...contents.unevenRows.map((row): ITaskImportValidationResult => ({
          isValid: false,
          errors: [csv.unevenRowText(row)],
          warnings: [],
          rowNumber: row.row,
          data: { csvRowNumber: row.row },
        })),
      ].sort((a, b) => a.rowNumber - b.rowNumber));
      setUnmatchedAgents(validationResponse.unmatchedAgents);
      setStatusChoices({});

      // Initialize the default fallback status to the first project-level mapping (preserving previous behavior).
      // Prefer mappings without a phase_id (project-wide).
      const projectMappings = reference.statusMappings;
      setDefaultStatusMappingId(
        (projectMappings.find((m) => !m.phase_id) ?? projectMappings[0])?.project_status_mapping_id || ''
      );

      // Compute unmatched agent info (which tasks have each unmatched agent)
      const agentInfoMap = new Map<string, IUnmatchedAgentInfo>();
      const unmatchedNames = new Set(validationResponse.unmatchedAgents);
      validationResponse.validationResults.forEach(result => {
        if (result.data.assigned_to?.trim()) {
          const agentNames = result.data.assigned_to.split(',').map(name => name.trim()).filter(name => name);
          agentNames.forEach((agentName, index) => {
            if (unmatchedNames.has(agentName)) {
              if (!agentInfoMap.has(agentName)) {
                agentInfoMap.set(agentName, {
                  agentName,
                  taskCount: 0,
                  taskNames: [],
                  isPrimaryAgent: false,
                });
              }
              const info = agentInfoMap.get(agentName)!;
              info.taskCount++;
              if (info.taskNames.length < 3) {
                info.taskNames.push(result.data.task_name || 'Unnamed task');
              }
              // Mark as primary if this agent is first in the list
              if (index === 0) {
                info.isPrimaryAgent = true;
              }
            }
          });
        }
      });
      setUnmatchedAgentInfo(Array.from(agentInfoMap.values()));

      // Initialize agent resolutions with default action (skip)
      setAgentResolutions(
        validationResponse.unmatchedAgents.map(agentName => ({
          originalAgentName: agentName,
          action: 'skip' as AgentResolutionAction,
        }))
      );

      setToggledPhases(new Set());
      setStep('preview');
    } catch (error) {
      setErrors([error instanceof Error ? error.message : importT('processCsvError', 'Error processing CSV data')]);
    } finally {
      setIsProcessing(false);
    }
  }, [contents, csv, columnMappings, validateMappings, projectId, importT, importFieldLabel]);

  // Handle status resolution changes — keyed by (phase, status)
  const handleStatusResolutionChange = useCallback((
    phaseName: string,
    statusName: string,
    action: StatusResolutionAction,
    mappedStatusId?: string
  ) => {
    setStatusChoices(prev => ({ ...prev, [statusPairKey(phaseName, statusName)]: { action, mappedStatusId } }));
  }, []);

  // Handle agent resolution changes
  const handleAgentResolutionChange = useCallback((
    agentName: string,
    action: AgentResolutionAction,
    mappedUserId?: string
  ) => {
    setAgentResolutions(prev =>
      prev.map(resolution =>
        resolution.originalAgentName === agentName
          ? { ...resolution, action, mappedUserId }
          : resolution
      )
    );
  }, []);

  const togglePhaseExpanded = (phaseName: string) => {
    setToggledPhases(prev => {
      const newSet = new Set(prev);
      if (!newSet.delete(phaseName)) newSet.add(phaseName);
      return newSet;
    });
  };

  const validRows = useMemo(() => validationResults.filter(r => r.isValid).map(r => r.data), [validationResults]);

  const groupedPhases = useMemo(() => (referenceData
    ? groupRowsIntoPhases(validRows, {}, {}, {}, {}, {}, [], defaultPhaseName)
    : []), [validRows, referenceData, defaultPhaseName]);

  const { unmatchedStatuses, unmatchedStatusInfo } = useMemo(() => computeUnmatchedStatusState(
    validationResults, defaultPhaseName, referenceData?.statusLookup ?? {}, referenceData?.statusLookupByPhase ?? {}
  ), [validationResults, defaultPhaseName, referenceData]);

  const statusResolutions = useMemo(() => unmatchedStatuses.map(({ phaseName, statusName }): IStatusResolution => ({
    originalStatusName: statusName,
    phaseName,
    ...(statusChoices[statusPairKey(phaseName, statusName)] ?? { action: 'use_default' }),
  })), [unmatchedStatuses, statusChoices]);

  const importFile = useMemo(() => (referenceData
    ? buildProjectTaskImportFile(validRows, referenceData, agentResolutions, statusResolutions, defaultPhaseName)
    : null), [validRows, referenceData, agentResolutions, statusResolutions, defaultPhaseName]);

  /** The status columns a phase shows: its own if it has any, otherwise the project's. */
  const statusOptionsForPhase = useMemo(() => {
    const mappings = (referenceData?.statusMappings ?? []) as Array<IProjectStatusMapping & { phase_id?: string | null }>;
    const projectWide = mappings.filter((m) => !m.phase_id);
    const byPhase = new Map((referenceData?.phases ?? []).map((phase) => {
      const own = mappings.filter((m) => m.phase_id === phase.phase_id);
      return [projectTaskImportNameKey(phase.phase_name), own.length > 0 ? own : projectWide];
    }));
    return (phaseName: string): IProjectStatusMapping[] => byPhase.get(projectTaskImportNameKey(phaseName)) ?? projectWide;
  }, [referenceData]);

  // Calculate summary stats using useMemo to avoid recalculation on every render
  const { validCount, invalidCount, totalTasks } = useMemo(() => ({
    validCount: validationResults.filter(r => r.isValid).length,
    invalidCount: validationResults.filter(r => !r.isValid).length,
    totalTasks: groupedPhases.reduce((sum, phase) => sum + phase.tasks.length, 0),
  }), [validationResults, groupedPhases]);

  // Counts of valid rows with no phase / status — used to gate fallback pickers
  const { unphasedRowCount, unstatusedRowCount } = useMemo(() => {
    const valid = validationResults.filter(r => r.isValid);
    return {
      unphasedRowCount: valid.filter(r => !r.data.phase_name?.trim()).length,
      unstatusedRowCount: valid.filter(r => !r.data.status?.trim()).length,
    };
  }, [validationResults]);

  // Status mappings scoped to the chosen default phase.
  // If the chosen phase has phase-specific statuses, only those are valid; otherwise project-wide ones apply.
  const fallbackStatusOptions = useMemo(() => statusOptionsForPhase(defaultPhaseName), [statusOptionsForPhase, defaultPhaseName]);

  // Keep the selected default status valid when the phase changes
  useEffect(() => {
    if (fallbackStatusOptions.length === 0) return;
    const stillValid = fallbackStatusOptions.some(
      (m) => m.project_status_mapping_id === defaultStatusMappingId
    );
    if (!stillValid) {
      setDefaultStatusMappingId(fallbackStatusOptions[0].project_status_mapping_id);
    }
  }, [fallbackStatusOptions, defaultStatusMappingId]);

  // Resolve the status that will actually be applied to a row, taking phase-specific status sets into account.
  const resolveDisplayStatus = useCallback((row: ITaskImportRow): {
    name: string;
    isUnmatched: boolean;
    isFallback: boolean;
  } => {
    const effectivePhase = projectTaskImportNameKey(row.phase_name?.trim() || defaultPhaseName);
    const effectiveMappings = statusOptionsForPhase(effectivePhase);
    const labelOf = (id: string) => {
      const m = effectiveMappings.find((x) => x.project_status_mapping_id === id);
      return m ? statusMappingLabel(m, '—') : '—';
    };

    const csvStatus = row.status?.trim();
    if (csvStatus) {
      const lookup = referenceData?.statusLookupByPhase?.[effectivePhase] || referenceData?.statusLookup || {};
      const id = lookup[csvStatus.toLowerCase()];
      if (id) return { name: labelOf(id), isUnmatched: false, isFallback: false };
      return { name: csvStatus, isUnmatched: true, isFallback: false };
    }

    // Empty CSV status → fallback. Honor user's explicit pick when the row's phase is the chosen default phase.
    if (
      effectivePhase === defaultPhaseName.toLowerCase().trim() &&
      defaultStatusMappingId &&
      effectiveMappings.some((m) => m.project_status_mapping_id === defaultStatusMappingId)
    ) {
      return { name: labelOf(defaultStatusMappingId), isUnmatched: false, isFallback: true };
    }
    const first = effectiveMappings[0];
    if (first) {
      return { name: labelOf(first.project_status_mapping_id), isUnmatched: false, isFallback: true };
    }
    return { name: '—', isUnmatched: false, isFallback: true };
  }, [referenceData, statusOptionsForPhase, defaultPhaseName, defaultStatusMappingId]);

  const previewRows = useMemo(() => validationResults
    .filter((result) => {
      if (previewRowFilter === 'all') return true;
      // When skipInvalidRows is off, every row is "to be imported" or blocks the import — no rows are skipped.
      const willBeSkipped = importOptions.skipInvalidRows ? !result.isValid : false;
      return previewRowFilter === 'skipped' ? willBeSkipped : !willBeSkipped;
    })
    .map((result) => ({
      status: result.isValid,
      rowNumber: result.rowNumber,
      phase_name: result.data.phase_name || defaultPhaseName,
      task_name: result.data.task_name,
      assigned_to: result.data.assigned_to,
      estimated_hours: result.data.estimated_hours,
      resolvedStatus: resolveDisplayStatus(result.data),
      errors: result.errors,
      warnings: result.warnings,
    })), [validationResults, previewRowFilter, importOptions.skipInvalidRows, defaultPhaseName, resolveDisplayStatus]);

  // Check if all map_to_existing resolutions have a valid selection
  const hasIncompleteStatusMappings = useMemo(() => {
    return statusResolutions.some(
      r => r.action === 'map_to_existing' && !r.mappedStatusId
    );
  }, [statusResolutions]);

  const hasIncompleteAgentMappings = useMemo(() => {
    return agentResolutions.some(
      r => r.action === 'map_to_existing' && !r.mappedUserId
    );
  }, [agentResolutions]);

  // Check if this is a large import requiring confirmation
  const requiresConfirmation = totalTasks >= LARGE_IMPORT_THRESHOLD;

  // Tasks have nothing to recognise a repeated one by, so the import creates them again. Ask first when this looks
  // like the file the user imported last.
  const previousOptions = run.previous?.options as ShownImportOptions | undefined;
  const looksRepeated = Boolean(run.previous && run.previous.created > 0 && run.previous.total === totalTasks
    && previousOptions?.projectId === projectId
    && file && run.previous.fileName.replace(/\.csv$/i, '') === file.name.replace(/\.csv$/i, ''));

  const importBlocker = useMemo(() => {
    if (!importFile) return null;
    if (groupedPhases.some((phase) => statusOptionsForPhase(phase.phase_name).length === 0)) {
      return importT('rows.noStatuses', 'The project has no task statuses. Add one to the project first.');
    }
    if (importFile.create.phases.length > MAX_PROJECT_TASK_IMPORT_CREATED_PHASES) {
      return importT('tooManyNewPhases', 'This file would create {{phases}} new phases. One import can create at most {{max}}. Check the column mapping, or split the file.', {
        phases: formatNumber(importFile.create.phases.length), max: formatNumber(MAX_PROJECT_TASK_IMPORT_CREATED_PHASES),
      });
    }
    if (importFile.create.statuses.length > MAX_PROJECT_TASK_IMPORT_CREATED_STATUSES) {
      return importT('tooManyNewStatuses', 'This file would create {{statuses}} new statuses. One import can create at most {{max}}. Map some of them to existing statuses.', {
        statuses: formatNumber(importFile.create.statuses.length), max: formatNumber(MAX_PROJECT_TASK_IMPORT_CREATED_STATUSES),
      });
    }
    return null;
  }, [importFile, groupedPhases, statusOptionsForPhase, importT, formatNumber]);

  const canProceedWithImport = (!requiresConfirmation || importConfirmed) && (!looksRepeated || repeatConfirmed)
    && !importBlocker && totalTasks > 0;

  /** The step whose button starts the import. */
  const lastStep: ImportStep = unmatchedStatuses.length > 0 ? 'status_resolution' : unmatchedAgents.length > 0 ? 'agent_resolution' : 'preview';
  const importsNow = !run.shown && step === lastStep && validationResults.length > 0;

  const handleImport = async () => {
    if (isProcessing || !file || !importFile || !canProceedWithImport) return;

    setIsProcessing(true);
    setErrors([]);
    try {
      const options = {
        projectId, defaultPhaseName, defaultStatusMappingId: defaultStatusMappingId || undefined, create: importFile.create, notifyAssignees,
      };
      setStartedOptions(options);
      const started = await run.start(
        serializeRecordsImportFile(PROJECT_TASK_RECORDS_IMPORT_FIELDS, importFile.rows, importFile.rowNumbers), file.name, 'skip', options
      );
      // The import has its file now; "Import another file" must not offer this one again.
      if (started) resetSteps();
    } finally {
      setIsProcessing(false);
    }
  };

  const handleProceedFromPreview = () => {
    if (unmatchedAgents.length > 0) setStep('agent_resolution');
    else if (unmatchedStatuses.length > 0) setStep('status_resolution');
    else void handleImport();
  };

  const handleProceedFromAgentResolution = () => {
    if (unmatchedStatuses.length > 0) setStep('status_resolution');
    else void handleImport();
  };

  const handleClose = () => {
    if (!isProcessing && !run.upload) onClose();
  };

  // One import of project tasks runs at a time for a person, so the one found here may belong to another project.
  const shownOptions = (run.status?.options ?? startedOptions) as ShownImportOptions | null;
  const otherProjectId = run.status && shownOptions?.projectId && shownOptions.projectId !== projectId ? shownOptions.projectId : null;
  const isActive = Boolean(run.status && isRecordsImportActive(run.status.state));

  /** Imports this dialog started or saw running, and the one whose end the host knows about. */
  const watched = useRef<string | null>(null);
  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (!run.status) return;
    const { migrationJobId, dismissed } = run.status;
    if (isActive) {
      watched.current = migrationJobId;
    } else if (watched.current === migrationJobId) {
      if (otherProjectId || reported.current === migrationJobId) return;
      reported.current = migrationJobId;
      onImportFinished();
    } else if (otherProjectId && !dismissed) {
      // It ended unseen. Its results stay available as the last import, out of the way of a file for this project.
      run.dismiss();
    }
  }, [run, isActive, otherProjectId, onImportFinished]);

  const notifyChoice = importsNow && importFile && importFile.assignedTaskCount > 0 && (
    <div className="text-left">
      <Checkbox
        id="phase-task-import-notify-assignees"
        label={importT('notifyAssignees', 'Notify assignees about their new tasks')}
        checked={notifyAssignees}
        onChange={(event) => setNotifyAssignees(event.target.checked)}
        disabled={isProcessing}
        containerClassName="mb-0"
      />
      <p id="phase-task-import-notify-help" className="mt-help text-sm text-[rgb(var(--color-text-500))]">
        {notifyAssignees
          ? importT('notifyAssigneesOnHelp', 'People who will get an email and a notification for each of their tasks: {{people}}. Tasks: {{tasks}}.', {
            people: formatNumber(importFile.assigneeCount), tasks: formatNumber(importFile.assignedTaskCount),
          })
          : importT('notifyAssigneesOffHelp', 'No emails or notifications are sent. Automations and webhooks for task assignment do not run.')}
      </p>
    </div>
  );

  let footer: React.ReactNode = undefined;
  if (run.shown) {
    footer = <RecordsImportFooter idPrefix="project-tasks" run={run} onClose={handleClose} />;
  } else if (step === 'mapping' && contents) {
    footer = (
      <div className="flex justify-end gap-toolbar">
        <Button
          id="mapping-back-btn"
          variant="outline"
          onClick={() => setStep('upload')}
          disabled={isProcessing}
        >
          {t('common:actions.back', 'Back')}
        </Button>
        <Button id="mapping-preview-btn" onClick={handlePreview} disabled={isProcessing || contents.rows.length === 0}>
          {isProcessing ? importT('processingPreview', 'Processing...') : importT('preview', 'Preview')}
        </Button>
      </div>
    );
  } else if (step === 'preview' && validationResults.length > 0) {
    footer = (
      <div className="flex justify-end gap-toolbar">
        <Button
          id="preview-back-btn"
          variant="outline"
          onClick={() => setStep('mapping')}
          disabled={isProcessing}
        >
          {t('common:actions.back', 'Back')}
        </Button>
        <Button
          id="preview-import-btn"
          onClick={handleProceedFromPreview}
          disabled={
            groupedPhases.length === 0 ||
            isProcessing ||
            (invalidCount > 0 && !importOptions.skipInvalidRows) ||
            (importsNow && !canProceedWithImport)
          }
        >
          {isProcessing
            ? importT('processingPreview', 'Processing...')
            : unmatchedAgents.length > 0
              ? importT('nextMapAgents', 'Next: Map agents')
              : unmatchedStatuses.length > 0
                ? importT('nextResolveStatuses', 'Next: Resolve statuses')
                : importT('importTasksButton', 'Import {{tasks}} tasks', { tasks: totalTasks })}
        </Button>
      </div>
    );
  } else if (step === 'agent_resolution' && unmatchedAgentInfo.length > 0) {
    footer = (
      <div className="flex justify-end gap-toolbar">
        <Button
          id="agent-resolution-back-btn"
          variant="outline"
          onClick={() => setStep('preview')}
          disabled={isProcessing}
        >
          {t('common:actions.back', 'Back')}
        </Button>
        <Button
          id="agent-resolution-next-btn"
          onClick={handleProceedFromAgentResolution}
          disabled={isProcessing || hasIncompleteAgentMappings || (importsNow && !canProceedWithImport)}
        >
          {isProcessing
            ? importT('processingPreview', 'Processing...')
            : unmatchedStatuses.length > 0
              ? importT('nextResolveStatuses', 'Next: Resolve statuses')
              : importT('importTasksButton', 'Import {{tasks}} tasks', { tasks: totalTasks })}
        </Button>
      </div>
    );
  } else if (step === 'status_resolution' && unmatchedStatusInfo.length > 0) {
    footer = (
      <div className="flex justify-end gap-toolbar">
        <Button
          id="status-resolution-back-btn"
          variant="outline"
          onClick={() => setStep(unmatchedAgents.length > 0 ? 'agent_resolution' : 'preview')}
          disabled={isProcessing}
        >
          {t('common:actions.back', 'Back')}
        </Button>
        <Button
          id="status-resolution-import-btn"
          onClick={() => void handleImport()}
          disabled={isProcessing || hasIncompleteStatusMappings || !canProceedWithImport}
        >
          {isProcessing
            ? importT('processingPreview', 'Processing...')
            : importT('importTasksButton', 'Import {{tasks}} tasks', { tasks: totalTasks })}
        </Button>
      </div>
    );
  }

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={importT('title', 'Import phases & tasks')}
      className="max-w-5xl"
      footer={notifyChoice ? <div className="space-y-block">{notifyChoice}{footer}</div> : footer}
    >
      <DialogContent>
        {(run.error || errors.length > 0) && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription>
              <ul className="list-none">
                {[...(run.error ? [run.error] : []), ...errors].map((error, index) => (
                  <li key={index}>{error}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        {run.shown && (
          <>
            {otherProjectId && (
              <Alert id="phase-task-import-other-project" variant="info" className="mb-block">
                <AlertDescription>
                  {isActive
                    ? importT('otherProjectRunning', 'This import adds tasks to another project. You can start one here when it has ended.')
                    : importT('otherProjectEnded', 'This import added tasks to another project.')}{' '}
                  <Link href={`/msp/projects/${otherProjectId}`} className="underline">
                    {importT('openOtherProject', 'Open that project')}
                  </Link>
                </AlertDescription>
              </Alert>
            )}
            {typeof shownOptions?.notifyAssignees === 'boolean' && (
              <p id="phase-task-import-notify-status" className="text-sm text-[rgb(var(--color-text-500))]">
                {shownOptions.notifyAssignees
                  ? importT('assigneesNotified', 'Assignees are notified as their tasks are created')
                  : importT('assigneesNotNotified', 'Assignees were not notified')}
              </p>
            )}
            <RecordsImportProgress
              idPrefix="project-tasks"
              run={run}
              name={{ label: importT('table.task', 'Task'), field: 'task_name' }}
              detail={{ label: importT('table.phase', 'Phase'), field: 'phase' }}
            />
          </>
        )}

        {/* Step 1: Upload */}
        {!run.shown && step === 'upload' && (
          <div className="text-center p-empty border-2 border-dashed border-[rgb(var(--color-border-300))] rounded-lg">
            <Upload className="mx-auto h-12 w-12 text-[rgb(var(--color-text-400))]" />
            <p className="mt-2 text-sm text-[rgb(var(--color-text-600))]">{importT('uploadIntro', 'Upload a CSV file with phase and task data')}</p>
            <p className="mt-fact text-xs text-[rgb(var(--color-text-500))]">
              <strong>{importT('requiredFields', 'Required:')}</strong> {importT('requiredFieldsList', 'task_name')}<br />
              <strong>{importT('optionalFields', 'Optional:')}</strong> {importT('optionalFieldsList', 'phase_name, task_description, assigned_to, estimated_hours, start_date, due_date, priority, service, task_type, status, tags')}<br />
              <strong>{importT('noteLabel', 'Note:')}</strong> {importT('defaultPhaseNote', 'Tasks without a phase_name will be grouped into "{{phaseName}}"', { phaseName: DEFAULT_PHASE_NAME })}
            </p>
            <div className="mt-block space-y-field">
              <Input
                id="phase-task-csv-upload"
                type="file"
                accept=".csv"
                onChange={handleFileUpload}
                disabled={isProcessing || !run.ready}
              />
              <Button
                id="download-template-btn"
                variant="outline"
                onClick={async () => {
                  const template = await generatePhaseTaskCSVTemplate();
                  const blob = new Blob([template], { type: 'text/csv;charset=utf-8;' });
                  const link = document.createElement('a');
                  const url = URL.createObjectURL(blob);
                  link.setAttribute('href', url);
                  link.setAttribute('download', 'phase_task_import_template.csv');
                  link.style.visibility = 'hidden';
                  document.body.appendChild(link);
                  link.click();
                  document.body.removeChild(link);
                }}
                className="w-full"
              >
                {importT('downloadTemplate', 'Download CSV template')}
              </Button>
              <PreviousRecordsImportButton idPrefix="project-tasks" run={run} />
            </div>
          </div>
        )}

        {/* Step 2: Mapping */}
        {!run.shown && step === 'mapping' && contents && (
          <div>
            <h3 className="text-lg font-medium mb-title">{importT('mapFieldsTitle', 'Map task fields to CSV columns')}</h3>
            <p className="text-sm text-[rgb(var(--color-text-600))] mb-block">
              {importT('fieldInstructions', 'Select which CSV column contains the data for each field. Fields marked with * are required.')}
            </p>
            <CsvFileFormatControls
              id="project-tasks-import"
              format={contents.format}
              detected={contents.detected}
              onChange={handleFormatChange}
              showDecimalMark
              sampleRows={contents.rows}
              disabled={isProcessing}
            />
            <CsvUnevenRowsNotice
              id="project-tasks-import"
              rows={contents.unevenRows}
              hasUsableRows={contents.rows.length > 0}
              textOf={csv.unevenRowText}
            />
            <div className="max-h-[60vh] overflow-y-auto pr-2">
              <div className="mb-head flex items-center gap-block text-sm font-semibold text-[rgb(var(--color-text-700))]">
                <span className="w-1/3">{importT('fieldColumn', 'Field')}</span>
                <span className="w-2/3">{importT('selectCsvColumn', 'Select CSV column')}</span>
              </div>
              <div className="border-t pt-field space-y-block">
                {Object.entries(TASK_IMPORT_FIELDS).map(([fieldKey, { label }]) => {
                  const currentMapping = columnMappings.find(m => m.taskField === fieldKey);
                  const csvHeader = currentMapping?.csvHeader || 'unassigned';

                  // Get already mapped CSV headers (excluding current field's mapping)
                  const mappedHeaders = columnMappings
                    .filter(m => m.taskField && m.taskField !== fieldKey)
                    .map(m => m.csvHeader);

                  return (
                    <div key={fieldKey} className="flex items-center gap-block">
                      <span className="w-1/3 text-sm font-medium">{importFieldLabel(fieldKey, label)}</span>
                      <span className="text-[rgb(var(--color-text-400))]">←</span>
                      <CustomSelect
                        options={[
                          { value: 'unassigned', label: importT('notMapped', 'Not mapped') },
                          ...contents.headers
                            .filter(header => !mappedHeaders.includes(header))
                            .map(header => ({
                              value: header,
                              label: header,
                            })),
                        ]}
                        value={csvHeader}
                        onValueChange={(value) => {
                          // Handle all mapping updates in a single state update
                          setColumnMappings(prev =>
                            prev.map((m): ICSVTaskColumnMapping => {
                              // Clear the existing mapping for this field (if any)
                              if (currentMapping && m.csvHeader === currentMapping.csvHeader) {
                                return { ...m, taskField: null };
                              }
                              // Set the new column to this field (if not unassigned)
                              if (value !== 'unassigned' && m.csvHeader === value) {
                                return { ...m, taskField: fieldKey as MappableTaskField };
                              }
                              return m;
                            })
                          );
                        }}
                        className="w-2/3"
                      />
                    </div>
                  );
                })}
              </div>
            </div>
            {rowsTruncated && (
              <Alert variant="destructive" className="mt-block">
                <AlertDescription>
                  <strong>{importT('rowLimitExceeded', 'Row limit exceeded:')}</strong>{' '}
                  {importT('rowLimitDescription', 'Your CSV has {{original}} rows, but only the first {{kept}} rows will be imported. Please split your file into smaller batches for the remaining rows.', {
                    original: formatNumber(rowsTruncated.original),
                    kept: formatNumber(rowsTruncated.kept),
                  })}
                </AlertDescription>
              </Alert>
            )}
            {contents.rows.length > 100 && !rowsTruncated && (
              <Alert variant="info" className="mt-block">
                <AlertDescription>
                  {importT('largeImportHelp', 'You are importing {{tasks}} tasks. Processing may take a moment.', {
                    tasks: contents.rows.length,
                  })}
                </AlertDescription>
              </Alert>
            )}
          </div>
        )}

        {/* Step 3: Preview */}
        {!run.shown && step === 'preview' && validationResults.length > 0 && (
          <div>
            <h3 className="text-lg font-medium mb-head">{importT('previewTitle', 'Preview import')}</h3>
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                <strong>{importT('totalRows', 'Total rows:')}</strong> {validationResults.length} |
                <strong className="ml-2">{importT('validRows', 'Valid:')}</strong> {validCount} |
                <strong className="ml-2">{importT('invalidRows', 'Invalid:')}</strong> {invalidCount} |
                <strong className="ml-2">{importT('phasesCount', 'Phases:')}</strong> {groupedPhases.length} |
                <strong className="ml-2">{importT('tasksCount', 'Tasks:')}</strong> {totalTasks}
              </AlertDescription>
            </Alert>

            {/* Import Options */}
            <div className="mb-block">
              <div className="flex items-center justify-between py-list-row border-b">
                <div>
                  <div className="text-[rgb(var(--color-text-900))] font-medium">{importT('skipInvalidRows', 'Skip invalid rows')}</div>
                  <div className="text-sm text-[rgb(var(--color-text-500))]">{importT('skipInvalidRowsHelp', 'Continue import even if some rows have validation errors')}</div>
                </div>
                <div className="flex items-center gap-toolbar">
                  <span className="text-sm text-[rgb(var(--color-text-700))]">
                    {importOptions.skipInvalidRows ? importT('yes', 'Yes') : importT('no', 'No')}
                  </span>
                  <Switch
                    checked={importOptions.skipInvalidRows}
                    onCheckedChange={(checked) =>
                      setImportOptions(prev => ({ ...prev, skipInvalidRows: checked }))
                    }
                    className="data-[state=checked]:bg-primary-500"
                  />
                </div>
              </div>

              {/* Fallback phase picker — only shown when at least one valid row has no phase */}
              {unphasedRowCount > 0 && (
                <div className="flex items-center justify-between py-list-row border-b">
                  <div>
                    <div className="text-[rgb(var(--color-text-900))] font-medium">
                      {importT('fallbackPhaseLabel', 'Default phase for tasks without phase_name')}
                    </div>
                    <div className="text-sm text-[rgb(var(--color-text-500))]">
                      {importT('fallbackPhaseHelp', '{{count}} row(s) have no phase. Pick an existing phase or keep the default to create one.', {
                        count: unphasedRowCount,
                      })}
                    </div>
                  </div>
                  <CustomSelect
                    options={[
                      {
                        value: DEFAULT_PHASE_NAME,
                        label: importT('fallbackPhaseCreateDefault', 'Create new phase: "{{name}}"', { name: DEFAULT_PHASE_NAME }),
                      },
                      ...(referenceData?.phases ?? []).map(p => ({
                        value: p.phase_name,
                        label: p.phase_name,
                      })),
                    ]}
                    value={defaultPhaseName}
                    onValueChange={(value) => setDefaultPhaseName(value)}
                    className="w-64"
                  />
                </div>
              )}

              {/* Fallback status picker — scoped to the statuses available for the selected default phase */}
              {unstatusedRowCount > 0 && fallbackStatusOptions.length > 0 && (
                <div className="flex items-center justify-between py-list-row border-b">
                  <div>
                    <div className="text-[rgb(var(--color-text-900))] font-medium">
                      {importT('fallbackStatusLabel', 'Default status for tasks without status')}
                    </div>
                    <div className="text-sm text-[rgb(var(--color-text-500))]">
                      {importT('fallbackStatusHelp', '{{count}} row(s) have no status. The selected status will be assigned to those tasks.', {
                        count: unstatusedRowCount,
                      })}
                    </div>
                  </div>
                  <CustomSelect
                    options={fallbackStatusOptions.map(mapping => ({
                      value: mapping.project_status_mapping_id,
                      label: statusMappingLabel(mapping, t('import.unnamedStatus', 'Unnamed')),
                    }))}
                    value={defaultStatusMappingId}
                    onValueChange={(value) => setDefaultStatusMappingId(value)}
                    className="w-64"
                  />
                </div>
              )}
            </div>

            {/* Grouped Preview */}
            <div className="mb-block">
              <h4 className="text-sm font-medium text-[rgb(var(--color-text-700))] mb-head">{importT('structureTitle', 'Import structure')}</h4>
              <div className="border rounded-lg max-h-64 overflow-y-auto">
                {groupedPhases.map((phase) => {
                  const isExpanded = (totalTasks <= MAX_TASKS_EXPANDED_AT_FIRST) !== toggledPhases.has(phase.phase_name);
                  const unlisted = phase.tasks.length - MAX_LISTED_TASKS_PER_PHASE;
                  return (
                  <div key={phase.phase_name} className="border-b last:border-b-0">
                    <button
                      type="button"
                      onClick={() => togglePhaseExpanded(phase.phase_name)}
                      className="w-full flex items-center gap-toolbar px-3 py-2 hover:bg-[rgb(var(--color-border-50))] text-left"
                    >
                      {isExpanded ? (
                        <ChevronDown className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                      ) : (
                        <ChevronRight className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                      )}
                      <span className="font-medium">{phase.phase_name}</span>
                      <span className="text-sm text-[rgb(var(--color-text-500))]">{importT('phaseTaskCount', '({{count}} tasks)', { count: phase.tasks.length })}</span>
                    </button>
                    {isExpanded && (
                      <div className="pl-9 pb-2">
                        {phase.tasks.slice(0, MAX_LISTED_TASKS_PER_PHASE).map((task, index) => (
                          <div key={`${phase.phase_name}-${index}`} className="flex items-center gap-toolbar py-1 text-sm">
                            <span className="text-[rgb(var(--color-text-400))]">•</span>
                            <span>{task.task_name}</span>
                            {task.estimated_hours ? (
                              // Grouped rows carry minutes (project_tasks.estimated_hours); the preview shows hours.
                              <span className="text-[rgb(var(--color-text-500))]">{importT('estimatedHoursSummary', '({{hours}}h)', { hours: Number((task.estimated_hours / 60).toFixed(2)) })}</span>
                            ) : null}
                          </div>
                        ))}
                        {unlisted > 0 && (
                          <div className="py-1 text-sm text-[rgb(var(--color-text-500))]">{importT('andMore', ' and {{count}} more...', { count: unlisted })}</div>
                        )}
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>
            </div>

            {/* Row filter — lets users focus on rows that will be skipped vs. imported */}
            <div className="mb-head flex items-center justify-between">
              <h4 className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                {importT('rowResultsTitle', 'Row results')}
              </h4>
              <div className="flex items-center gap-toolbar">
                <span className="text-sm text-[rgb(var(--color-text-500))]">{importT('rowFilterLabel', 'Show:')}</span>
                <CustomSelect
                  options={[
                    {
                      value: 'all',
                      label: importT('rowFilterAll', 'All rows ({{count}})', { count: validationResults.length }),
                    },
                    {
                      value: 'imported',
                      label: importT('rowFilterImported', 'Will be imported ({{count}})', {
                        count: importOptions.skipInvalidRows ? validCount : validationResults.length,
                      }),
                    },
                    {
                      value: 'skipped',
                      label: importT('rowFilterSkipped', 'Will be skipped ({{count}})', {
                        count: importOptions.skipInvalidRows ? invalidCount : 0,
                      }),
                    },
                  ]}
                  value={previewRowFilter}
                  onValueChange={(value) => {
                    setPreviewRowFilter(value as 'all' | 'imported' | 'skipped');
                    setCurrentPage(1);
                  }}
                  className="w-56"
                />
              </div>
            </div>

            {/* Validation Results Table */}
            <div className="max-h-64 overflow-x-auto overflow-y-auto">
              <DataTable
                key={`${currentPage}-${pageSize}-${previewRowFilter}`}
                id="phase-task-import-preview-table"
                pagination={true}
                currentPage={currentPage}
                onPageChange={setCurrentPage}
                pageSize={pageSize}
                onItemsPerPageChange={handlePageSizeChange}
                data={previewRows}
                columns={[
                  {
                    title: importT('table.valid', 'Valid'),
                    dataIndex: 'status',
                    kind: 'status',
                    keep: 1,
                    render: (value: boolean) =>
                      value ? (
                        <div className="flex justify-center">
                          <Tooltip content={importT('validReadyTooltip', 'Valid - Ready to import')}>
                            <Check className="h-5 w-5 text-green-600 cursor-help" />
                          </Tooltip>
                        </div>
                      ) : (
                        <div className="flex justify-center">
                          <Tooltip content={importT('invalidReadyTooltip', 'Invalid - Has errors')}>
                            <AlertTriangle className="h-5 w-5 text-destructive cursor-help" />
                          </Tooltip>
                        </div>
                      ),
                  },
                  {
                    title: importT('table.row', 'Row'),
                    dataIndex: 'rowNumber',
                    kind: 'number',
                    keep: 5,
                  },
                  {
                    title: importT('table.phase', 'Phase'),
                    dataIndex: 'phase_name',
                    kind: 'text',
                    keep: 3,
                  },
                  {
                    title: importT('table.task', 'Task'),
                    dataIndex: 'task_name',
                    kind: 'name',
                    keep: 'always',
                  },
                  {
                    title: importT('table.status', 'Status'),
                    dataIndex: 'resolvedStatus',
                    kind: 'status',
                    keep: 4,
                    render: (value: unknown) => {
                      const v = value as { name: string; isUnmatched: boolean; isFallback: boolean };
                      if (v.isUnmatched) {
                        return (
                          <Tooltip content={importT('statusUnmatchedTooltip', 'Status does not match any existing status for this phase. Resolve in the mapping steps before import.')}>
                            <div className="flex flex-col items-start gap-fact cursor-help min-w-0">
                              <span className="text-sm break-words whitespace-normal">{v.name}</span>
                              <Badge variant="warning" size="sm">{importT('statusUnmatchedSuffix', 'Unmatched')}</Badge>
                            </div>
                          </Tooltip>
                        );
                      }
                      if (v.isFallback) {
                        return (
                          <Tooltip content={importT('statusFallbackTooltip', 'Using the default fallback status for this phase.')}>
                            <div className="flex flex-col items-start gap-fact cursor-help min-w-0">
                              <span className="text-sm break-words whitespace-normal">{v.name}</span>
                              <Badge variant="default-muted" size="sm">{importT('statusFallbackSuffix', 'Default')}</Badge>
                            </div>
                          </Tooltip>
                        );
                      }
                      return <span className="text-sm break-words whitespace-normal">{v.name}</span>;
                    },
                  },
                  {
                    title: importT('table.issues', 'Issues'),
                    dataIndex: 'issues',
                    kind: 'longText',
                    keep: 2,
                    render: (value: unknown, record: Record<string, unknown>) => {
                      const recordErrors = (record.errors || []) as string[];
                      const recordWarnings = (record.warnings || []) as string[];

                      if (recordErrors.length === 0 && recordWarnings.length === 0) {
                        return <span className="text-[rgb(var(--color-text-400))]">{importT('noIssues', '-')}</span>;
                      }

                      return (
                        <div className="whitespace-normal break-words text-sm space-y-1 min-w-0">
                          {recordErrors.length > 0 && (
                            <div className="text-destructive">
                              {recordErrors.map((error: string, i: number) => (
                                <div key={`error-${i}`} className="break-words">
                                  • {error}
                                </div>
                              ))}
                            </div>
                          )}
                          {recordWarnings.length > 0 && (
                            <div className="text-[rgb(var(--color-text-500))]">
                              {recordWarnings.map((warning: string, i: number) => (
                                <div key={`warning-${i}`} className="break-words">
                                  • {warning}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    },
                  },
                ] as ColumnDefinition<Record<string, unknown>>[]}
              />
            </div>
            {/* Show warning if there are unmatched agents */}
            {unmatchedAgents.length > 0 && (
              <Alert variant="info" className="mt-block">
                <AlertDescription>
                  <strong>{importT('unmatchedAgentsCount', '{{count}} agent(s)', { count: unmatchedAgents.length })}</strong>{' '}
                  {importT('unmatchedAgentsWarning', "from your CSV don't match existing users. You'll be asked to map these in the next step.")}
                </AlertDescription>
              </Alert>
            )}

            {/* Show warning if there are unmatched statuses */}
            {unmatchedStatuses.length > 0 && (
              <Alert variant="info" className="mt-block">
                <AlertDescription>
                  <strong>{importT('unmatchedStatusesCount', '{{count}} status(es)', { count: unmatchedStatuses.length })}</strong>{' '}
                  {importT('unmatchedStatusesWarning', "from your CSV don't match existing project statuses. You'll be asked to resolve these {{timing}}.", {
                    timing: unmatchedAgents.length > 0
                      ? importT('afterMappingAgents', 'after mapping agents')
                      : importT('inTheNextStep', 'in the next step'),
                  })}
                </AlertDescription>
              </Alert>
            )}

            {/* Show error if there are invalid rows and skip is disabled */}
            {invalidCount > 0 && !importOptions.skipInvalidRows && (
              <Alert variant="destructive" className="mt-block">
                <AlertDescription>
                  <strong>{importT('invalidRowsCount', '{{count}} row(s)', { count: invalidCount })}</strong>{' '}
                  {importT('invalidRowsBlockingError', 'have validation errors. Enable "Skip invalid rows" to proceed with only the valid rows, or go back and fix your CSV.')}
                </AlertDescription>
              </Alert>
            )}

            {/* Show notice when skip is enabled so users see how many rows are being dropped */}
            {invalidCount > 0 && importOptions.skipInvalidRows && (
              <Alert variant="warning" className="mt-block">
                <AlertDescription>
                  <strong>{importT('rowsToBeSkippedCount', '{{count}} row(s) will be skipped', { count: invalidCount })}</strong>{' '}
                  {importT('rowsToBeSkippedHelp', 'because they failed validation. Use the filter above to review them.')}
                </AlertDescription>
              </Alert>
            )}

          </div>
        )}

        {/* Step 4: Agent Resolution */}
        {!run.shown && step === 'agent_resolution' && unmatchedAgentInfo.length > 0 && (
          <div>
            <h3 className="text-lg font-medium mb-head">{importT('mapUnmatchedAgentsTitle', 'Map unmatched agents')}</h3>
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                {importT('agentResolutionIntro', "The following agent names from your CSV don't match any existing users. Choose how to handle each one. The first agent in a comma-separated list becomes the primary assignee, and additional agents become task resources.")}
              </AlertDescription>
            </Alert>

            <div className="space-y-block max-h-96 overflow-y-auto">
              {unmatchedAgentInfo.map((agentInfo) => {
                const resolution = agentResolutions.find(
                  r => r.originalAgentName === agentInfo.agentName
                );

                return (
                  <div
                    key={agentInfo.agentName}
                    className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-tile"
                  >
                    <div className="flex items-start justify-between mb-head">
                      <div>
                        <span className="font-medium text-[rgb(var(--color-text-900))]">&quot;{agentInfo.agentName}&quot;</span>
                        <span className="ml-2 text-sm text-[rgb(var(--color-text-500))]">
                          {importT('taskCountLabel', '({{count}} tasks)', {
                            count: agentInfo.taskCount,
                          })}
                        </span>
                        {agentInfo.isPrimaryAgent && (
                          <span className="chip-primary ml-2 text-xs px-2 py-0.5 rounded">
                            {importT('primaryAgent', 'Primary agent')}
                          </span>
                        )}
                        <div className="mt-fact text-sm text-[rgb(var(--color-text-500))]">
                          {importT('tasksList', 'Tasks: {{tasks}}', { tasks: agentInfo.taskNames.join(', ') })}
                          {agentInfo.taskCount > 3 && importT('andMore', ' and {{count}} more...', { count: agentInfo.taskCount - 3 })}
                        </div>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div>
                        <label className="flex items-center gap-toolbar cursor-pointer">
                          <input
                            type="radio"
                            name={`agent-${agentInfo.agentName}`}
                            checked={resolution?.action === 'skip'}
                            onChange={() => handleAgentResolutionChange(agentInfo.agentName, 'skip')}
                            className="text-primary-500"
                          />
                          <span className="text-sm">
                            {importT('skipAgent', 'Skip this agent')}
                          </span>
                        </label>
                        {resolution?.action === 'skip' && (
                          <p className="ml-6 text-xs text-[rgb(var(--color-text-500))] mt-help">
                            {agentInfo.isPrimaryAgent
                              ? importT('skipPrimaryAgentHelp', 'Tasks where this is the primary agent will be imported without an assignee.')
                              : importT('skipAdditionalAgentHelp', 'This additional agent will not be added to the affected tasks.')}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-toolbar">
                        <label className="flex items-center gap-toolbar cursor-pointer">
                          <input
                            type="radio"
                            name={`agent-${agentInfo.agentName}`}
                            checked={resolution?.action === 'map_to_existing'}
                            onChange={() => {
                              const firstUser = referenceData?.users[0]?.user_id;
                              handleAgentResolutionChange(agentInfo.agentName, 'map_to_existing', firstUser);
                            }}
                            className="text-primary-500"
                          />
                          <span className="text-sm">{importT('mapToExistingUser', 'Map to existing user:')}</span>
                        </label>
                        <UserPicker
                          id={`agent-mapping-${agentInfo.agentName}`}
                          users={(referenceData?.users ?? []) as IUser[]}
                          value={resolution?.mappedUserId || ''}
                          onValueChange={(value) =>
                            handleAgentResolutionChange(agentInfo.agentName, 'map_to_existing', value)
                          }
                          getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                          disabled={resolution?.action !== 'map_to_existing'}
                          placeholder={importT('selectUserPlaceholder', 'Select user...')}
                          labelStyle="none"
                          buttonWidth="fit"
                          size="sm"
                          className="min-w-[200px]"
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {hasIncompleteAgentMappings && (
              <Alert variant="destructive" className="mt-block">
                <AlertDescription>
                  {importT('mapAgentRequiredError', 'Please select a target user for all "Map to existing user" resolutions before proceeding.')}
                </AlertDescription>
              </Alert>
            )}

          </div>
        )}

        {/* Step 5: Status Resolution */}
        {!run.shown && step === 'status_resolution' && unmatchedStatusInfo.length > 0 && (
          <div>
            <h3 className="text-lg font-medium mb-head">{importT('resolveStatusesTitle', 'Resolve unmatched statuses')}</h3>
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                {importT('statusResolutionIntro', "The following statuses from your CSV don't match any existing project statuses. Choose how to handle each one:")}
              </AlertDescription>
            </Alert>

            <div className="space-y-block max-h-96 overflow-y-auto">
              {unmatchedStatusInfo.map((statusInfo) => {
                const resolution = statusResolutions.find(
                  r => r.originalStatusName === statusInfo.statusName && r.phaseName === statusInfo.phaseName
                );

                // Determine the status options available for this phase.
                // If the phase exists and has phase-specific mappings, show those; otherwise show project-wide mappings.
                const mapOptions = statusOptionsForPhase(statusInfo.phaseName);
                const radioName = `status-${statusInfo.phaseName}-${statusInfo.statusName}`;
                const cardKey = `${statusInfo.phaseName}::${statusInfo.statusName}`;

                return (
                  <div
                    key={cardKey}
                    className="border rounded-lg p-tile bg-[rgb(var(--color-border-50))]"
                  >
                    <div className="flex items-start justify-between mb-head">
                      <div>
                        <span className="font-medium text-[rgb(var(--color-text-900))]">&quot;{statusInfo.statusName}&quot;</span>
                        <Badge variant="default-muted" size="sm" className="ml-2">
                          {importT('inPhaseBadge', 'in {{phase}}', { phase: statusInfo.phaseName })}
                        </Badge>
                        <span className="ml-2 text-sm text-[rgb(var(--color-text-500))]">
                          {importT('taskCountLabel', '({{count}} tasks)', {
                            count: statusInfo.taskCount,
                          })}
                        </span>
                        <div className="text-sm text-[rgb(var(--color-text-500))] mt-fact">
                          {importT('tasksList', 'Tasks: {{tasks}}', { tasks: statusInfo.taskNames.join(', ') })}
                          {statusInfo.taskCount > 3 && importT('andMore', ' and {{count}} more...', { count: statusInfo.taskCount - 3 })}
                        </div>
                      </div>
                    </div>

                    <div className="space-y-field">
                      <label className="flex items-center gap-toolbar cursor-pointer">
                        <input
                          type="radio"
                          name={radioName}
                          checked={resolution?.action === 'create'}
                          onChange={() => handleStatusResolutionChange(statusInfo.phaseName, statusInfo.statusName, 'create')}
                          className="text-primary-500"
                        />
                        <span className="text-sm">
                          {importT('createNewStatus', 'Create new status column "{{statusName}}"', { statusName: statusInfo.statusName })}
                        </span>
                      </label>

                      <label className="flex items-center gap-toolbar cursor-pointer">
                        <input
                          type="radio"
                          name={radioName}
                          checked={resolution?.action === 'use_default'}
                          onChange={() => handleStatusResolutionChange(statusInfo.phaseName, statusInfo.statusName, 'use_default')}
                          className="text-primary-500"
                        />
                        <span className="text-sm">
                          {importT('noStatusSpecified', 'Use "No Status Specified" column (will be created if needed)')}
                        </span>
                      </label>

                      <div className="flex items-center gap-toolbar">
                        <label className="flex items-center gap-toolbar cursor-pointer">
                          <input
                            type="radio"
                            name={radioName}
                            checked={resolution?.action === 'map_to_existing'}
                            onChange={() => {
                              const firstStatus = mapOptions[0]?.project_status_mapping_id;
                              handleStatusResolutionChange(statusInfo.phaseName, statusInfo.statusName, 'map_to_existing', firstStatus);
                            }}
                            className="text-primary-500"
                          />
                          <span className="text-sm">{importT('mapToExistingStatus', 'Map to existing:')}</span>
                        </label>
                        <CustomSelect
                          options={mapOptions.map(mapping => ({
                            value: mapping.project_status_mapping_id,
                            label: statusMappingLabel(mapping, t('import.unnamedStatus', 'Unnamed')),
                          }))}
                          value={resolution?.mappedStatusId || ''}
                          onValueChange={(value) =>
                            handleStatusResolutionChange(statusInfo.phaseName, statusInfo.statusName, 'map_to_existing', value)
                          }
                          disabled={resolution?.action !== 'map_to_existing'}
                          className="w-48"
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {hasIncompleteStatusMappings && (
              <Alert variant="destructive" className="mt-block">
                <AlertDescription>
                  {importT('mapStatusRequiredError', 'Please select a target status for all "Map to existing" resolutions before importing.')}
                </AlertDescription>
              </Alert>
            )}

          </div>
        )}

        {/* What stands between the last step and the import */}
        {importsNow && importBlocker && (
          <Alert id="phase-task-import-blocked" variant="destructive" className="mt-block">
            <AlertDescription>{importBlocker}</AlertDescription>
          </Alert>
        )}
        {importsNow && looksRepeated && (
          <Alert variant="warning" className="mt-block">
            <AlertDescription>
              <label className="flex items-start gap-toolbar cursor-pointer">
                <input
                  id="phase-task-import-repeat-confirm"
                  type="checkbox"
                  checked={repeatConfirmed}
                  onChange={(e) => setRepeatConfirmed(e.target.checked)}
                  className="mt-1 text-primary-500"
                />
                <div>
                  <span className="font-medium">
                    {importT('repeatedFile.title', 'This looks like the file you imported last')}
                  </span>
                  <p className="text-sm mt-fact">
                    {importT('repeatedFile.help', 'It has the same name and the same number of tasks. I understand that every task will be created again.')}
                  </p>
                </div>
              </label>
            </AlertDescription>
          </Alert>
        )}
        {importsNow && requiresConfirmation && (
          <Alert variant="warning" className="mt-block">
            <AlertDescription>
              <label className="flex items-start gap-toolbar cursor-pointer">
                <input
                  id="phase-task-import-large-confirm"
                  type="checkbox"
                  checked={importConfirmed}
                  onChange={(e) => setImportConfirmed(e.target.checked)}
                  className="mt-1 text-primary-500"
                />
                <div>
                  <span className="font-medium">
                    {importT('largeImportConfirm', 'Confirm large import ({{tasks}} tasks)', { tasks: totalTasks })}
                  </span>
                  <p className="text-sm mt-fact">
                    {importT('largeImportConfirmHelp', 'I understand this will create {{phases}} phase(s) and {{tasks}} task(s). This action may take a while to complete.', {
                      phases: groupedPhases.length,
                      tasks: totalTasks,
                    })}
                  </p>
                </div>
              </label>
            </AlertDescription>
          </Alert>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default PhaseTaskImportDialog;
