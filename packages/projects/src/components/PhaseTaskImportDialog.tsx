'use client';

import React, { useState, useCallback, useEffect, useMemo } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Switch } from '@alga-psa/ui/components/Switch';
import type { ColumnDefinition } from '@alga-psa/types';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import type { IUser } from '@alga-psa/types';
import { Upload, AlertTriangle, Check, ChevronDown, ChevronRight } from 'lucide-react';
import { parseCSV } from '@alga-psa/core';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import {
  generatePhaseTaskCSVTemplate,
  getImportReferenceData,
  validatePhaseTaskImportDataWithReferenceData,
  importPhasesAndTasks,
  groupRowsIntoPhases,
} from '../actions/phaseTaskImportActions';
import {
  MappableTaskField,
  ICSVTaskColumnMapping,
  ICSVTaskPreviewData,
  ITaskImportRow,
  ITaskImportValidationResult,
  IGroupedPhaseData,
  IPhaseTaskImportResult,
  IImportReferenceData,
  IStatusResolution,
  IUnmatchedStatusInfo,
  StatusResolutionAction,
  IAgentResolution,
  IUnmatchedAgentInfo,
  AgentResolutionAction,
  TASK_IMPORT_FIELDS,
  DEFAULT_PHASE_NAME,
} from '@alga-psa/types';
import type { IProjectStatusMapping } from '@alga-psa/types';
import { useTranslation } from 'react-i18next';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';

interface PhaseTaskImportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  onImportComplete: (result: IPhaseTaskImportResult) => void;
}

type ImportStep = 'upload' | 'mapping' | 'preview' | 'agent_resolution' | 'status_resolution' | 'importing' | 'complete';

interface ImportOptions {
  skipInvalidRows: boolean;
}

// Maximum number of rows to import at once to prevent memory issues
const MAX_IMPORT_ROWS = 5000;

// Threshold for showing confirmation before import
const LARGE_IMPORT_THRESHOLD = 100;

/**
 * Recompute the set of unmatched (phase, status) pairs given the current fallback phase.
 *
 * The fallback phase determines the effective phase for rows whose phase_name is blank,
 * which in turn determines which phase-scoped status set their statuses are looked up in.
 * Mirrors the server-side logic in validatePhaseTaskImportDataWithReferenceData so that
 * the preview stays consistent if the user changes the fallback phase.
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

const PhaseTaskImportDialog: React.FC<PhaseTaskImportDialogProps> = ({
  isOpen,
  onClose,
  projectId,
  onImportComplete,
}) => {
  const { t } = useTranslation(['features/projects', 'common']);
  // Row counts followed the browser's grouping separators, not the app's.
  const { formatNumber } = useFormatters();
  const importT = useCallback((key: string, fallback: string, options?: Record<string, unknown>) =>
    t(`import.${key}`, { defaultValue: fallback, ...(options ?? {}) }), [t]);
  const importFieldLabel = useCallback((fieldKey: string, fallback: string) =>
    importT(`fields.${fieldKey}`, fallback), [importT]);
  const [step, setStep] = useState<ImportStep>('upload');
  const [file, setFile] = useState<File | null>(null);
  const [previewData, setPreviewData] = useState<ICSVTaskPreviewData | null>(null);
  const [fullCSVData, setFullCSVData] = useState<string[][] | null>(null);
  // LEVERAGE: pattern spreadsheet-column-mapping — hand-rolled header-to-field mapping step; see SpreadsheetColumnMappingStep (packages/ui), used first by the price book import.
  const [columnMappings, setColumnMappings] = useState<ICSVTaskColumnMapping[]>([]);
  const [validationResults, setValidationResults] = useState<ITaskImportValidationResult[]>([]);
  const [groupedPhases, setGroupedPhases] = useState<IGroupedPhaseData[]>([]);
  const [importResult, setImportResult] = useState<IPhaseTaskImportResult | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [importOptions, setImportOptions] = useState<ImportOptions>({
    skipInvalidRows: false,
  });
  const [isProcessing, setIsProcessing] = useState(false);
  const [expandedPhases, setExpandedPhases] = useState<Set<string>>(new Set());

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Lookup maps from validation
  const [userLookup, setUserLookup] = useState<Record<string, string>>({});
  const [priorityLookup, setPriorityLookup] = useState<Record<string, string>>({});
  const [serviceLookup, setServiceLookup] = useState<Record<string, string>>({});
  const [statusLookup, setStatusLookup] = useState<Record<string, string>>({});
  const [statusLookupByPhase, setStatusLookupByPhase] = useState<Record<string, Record<string, string>>>({});

  // Existing project phases (for the fallback phase picker)
  const [availablePhases, setAvailablePhases] = useState<IImportReferenceData['phases']>([]);

  // Default fallback selections (apply when CSV row has no phase/status)
  const [defaultPhaseName, setDefaultPhaseName] = useState<string>(DEFAULT_PHASE_NAME);
  const [defaultStatusMappingId, setDefaultStatusMappingId] = useState<string>('');

  // Preview filter for the validation results table
  const [previewRowFilter, setPreviewRowFilter] = useState<'all' | 'imported' | 'skipped'>('all');

  // Status resolution state — phase-scoped pairs
  const [unmatchedStatuses, setUnmatchedStatuses] = useState<Array<{ phaseName: string; statusName: string }>>([]);
  const [unmatchedStatusInfo, setUnmatchedStatusInfo] = useState<IUnmatchedStatusInfo[]>([]);
  const [statusResolutions, setStatusResolutions] = useState<IStatusResolution[]>([]);
  const [projectStatusMappings, setProjectStatusMappings] = useState<IProjectStatusMapping[]>([]);

  // Agent resolution state
  const [unmatchedAgents, setUnmatchedAgents] = useState<string[]>([]);
  const [unmatchedAgentInfo, setUnmatchedAgentInfo] = useState<IUnmatchedAgentInfo[]>([]);
  const [agentResolutions, setAgentResolutions] = useState<IAgentResolution[]>([]);
  const [availableUsers, setAvailableUsers] = useState<IImportReferenceData['users']>([]);

  // Track if rows were truncated due to limit
  const [rowsTruncated, setRowsTruncated] = useState<{ original: number; kept: number } | null>(null);

  // Confirmation state for large imports
  const [importConfirmed, setImportConfirmed] = useState(false);

  // Handle page size change - reset to page 1
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  // Reset state when dialog opens
  useEffect(() => {
    if (isOpen) {
      setStep('upload');
      setFile(null);
      setPreviewData(null);
      setFullCSVData(null);
      setColumnMappings([]);
      setValidationResults([]);
      setGroupedPhases([]);
      setImportResult(null);
      setErrors([]);
      setImportOptions({ skipInvalidRows: false });
      setIsProcessing(false);
      setExpandedPhases(new Set());
      setCurrentPage(1);
      setPageSize(10);
      setUserLookup({});
      setPriorityLookup({});
      setServiceLookup({});
      setStatusLookup({});
      setUnmatchedStatuses([]);
      setUnmatchedStatusInfo([]);
      setStatusResolutions([]);
      setProjectStatusMappings([]);
      setUnmatchedAgents([]);
      setUnmatchedAgentInfo([]);
      setAgentResolutions([]);
      setAvailableUsers([]);
      setAvailablePhases([]);
      setDefaultPhaseName(DEFAULT_PHASE_NAME);
      setDefaultStatusMappingId('');
      setPreviewRowFilter('all');
      setRowsTruncated(null);
      setImportConfirmed(false);
    }
  }, [isOpen]);

  const handleFileUpload = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const uploadedFile = event.target.files?.[0];
    if (!uploadedFile) return;

    setFile(uploadedFile);
    setErrors([]);
    setIsProcessing(true);

    try {
      const text = await uploadedFile.text();
      const rows = parseCSV(text) as string[][];

      if (rows.length < 2) {
        throw new Error(importT('emptyCsvError', 'CSV file is empty or has no data rows'));
      }

      const headers = rows[0];
      let dataRows = rows.slice(1);

      // Check if we need to truncate for memory safety
      if (dataRows.length > MAX_IMPORT_ROWS) {
        setRowsTruncated({ original: dataRows.length, kept: MAX_IMPORT_ROWS });
        dataRows = dataRows.slice(0, MAX_IMPORT_ROWS);
      } else {
        setRowsTruncated(null);
      }

      setFullCSVData(dataRows);
      setPreviewData({
        headers,
        rows: dataRows.slice(0, 5),
      });

      // Auto-map columns based on header names
      const autoMappings: ICSVTaskColumnMapping[] = headers.map((header): ICSVTaskColumnMapping => {
        const headerLower = header.toLowerCase().replace(/[_\s-]/g, '');
        let taskField: MappableTaskField | null = null;

        // Try to match header to field
        Object.entries(TASK_IMPORT_FIELDS).forEach(([field, { label }]) => {
          const fieldLower = field.toLowerCase().replace(/[_\s-]/g, '');
          const labelLower = label.toLowerCase().replace(/[_\s-*]/g, '');

          if (headerLower === fieldLower || headerLower === labelLower ||
              headerLower.includes(fieldLower) || fieldLower.includes(headerLower)) {
            taskField = field as MappableTaskField;
          }
        });

        return {
          csvHeader: header,
          taskField,
        };
      });

      setColumnMappings(autoMappings);
      setStep('mapping');
    } catch (error) {
      setFile(null);
      setErrors([error instanceof Error ? error.message : importT('readCsvError', 'Error reading CSV file')]);
    } finally {
      setIsProcessing(false);
    }
  }, [importT]);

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

    if (!fullCSVData) return;

    setIsProcessing(true);
    setErrors([]);

    try {
      // Map CSV data to ITaskImportRow objects (header is row 1, first data row is row 2)
      const mappedRows: ITaskImportRow[] = fullCSVData.map((row, rowIndex) => {
        const mappedData: ITaskImportRow = { csvRowNumber: rowIndex + 2 };
        columnMappings.forEach((mapping, index) => {
          if (mapping.taskField) {
            (mappedData as Record<string, string>)[mapping.taskField] = row[index] || '';
          }
        });
        return mappedData;
      });

      // Fetch all reference data in a single transaction
      const referenceData = await getImportReferenceData(projectId);

      // Validate the data using the pre-fetched reference data (pure function)
      const validationResponse = await validatePhaseTaskImportDataWithReferenceData(mappedRows, referenceData);

      setValidationResults(validationResponse.validationResults);
      setUserLookup(validationResponse.userLookup);
      setPriorityLookup(validationResponse.priorityLookup);
      setServiceLookup(validationResponse.serviceLookup);
      setStatusLookup(validationResponse.statusLookup);
      setStatusLookupByPhase(validationResponse.statusLookupByPhase || {});
      setUnmatchedAgents(validationResponse.unmatchedAgents);

      // Use reference data for dropdowns (no additional fetches needed)
      const projectMappings = referenceData.statusMappings as IProjectStatusMapping[];
      setProjectStatusMappings(projectMappings);
      setAvailableUsers(referenceData.users);
      setAvailablePhases(referenceData.phases || []);

      // Initialize the default fallback status to the first project-level mapping (preserving previous behavior).
      // Prefer mappings without a phase_id (project-wide).
      const defaultMappings = projectMappings.filter((m) => !m.phase_id);
      const initialDefaultStatusId =
        defaultMappings[0]?.project_status_mapping_id ||
        projectMappings[0]?.project_status_mapping_id ||
        '';
      setDefaultStatusMappingId(initialDefaultStatusId);

      // Initial unmatched-status computation uses the dialog's current defaultPhaseName.
      // The effect at the end of this file keeps these in sync if the user picks a different fallback phase.
      const initial = computeUnmatchedStatusState(
        validationResponse.validationResults,
        defaultPhaseName,
        validationResponse.statusLookup,
        validationResponse.statusLookupByPhase || {}
      );
      setUnmatchedStatuses(initial.unmatchedStatuses);
      setUnmatchedStatusInfo(initial.unmatchedStatusInfo);
      setStatusResolutions(
        initial.unmatchedStatuses.map(({ phaseName, statusName }) => ({
          originalStatusName: statusName,
          phaseName,
          action: 'use_default' as StatusResolutionAction,
        }))
      );

      // Compute unmatched agent info (which tasks have each unmatched agent)
      const agentInfoMap = new Map<string, IUnmatchedAgentInfo>();
      validationResponse.validationResults.forEach(result => {
        if (result.data.assigned_to?.trim()) {
          const agentNames = result.data.assigned_to.split(',').map(name => name.trim()).filter(name => name);
          agentNames.forEach((agentName, index) => {
            if (validationResponse.unmatchedAgents.includes(agentName)) {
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

      // Group valid rows into phases
      const validRows = validationResponse.validationResults
        .filter(r => r.isValid)
        .map(r => r.data);

      const grouped = await groupRowsIntoPhases(
        validRows,
        validationResponse.userLookup,
        validationResponse.priorityLookup,
        validationResponse.serviceLookup,
        validationResponse.statusLookup,
        validationResponse.statusLookupByPhase || {},
        [],
        defaultPhaseName
      );
      setGroupedPhases(grouped);

      // Expand all phases by default
      setExpandedPhases(new Set(grouped.map(p => p.phase_name)));

      setStep('preview');
    } catch (error) {
      setErrors([error instanceof Error ? error.message : importT('processCsvError', 'Error processing CSV data')]);
    } finally {
      setIsProcessing(false);
    }
  }, [fullCSVData, columnMappings, validateMappings, projectId, importT, defaultPhaseName]);

  // `phasesOverride` lets callers that just computed a grouping import it directly:
  // a state setter does not update the value this closure already captured.
  // The Array.isArray guard keeps a click event passed as the first argument harmless.
  const handleImport = useCallback(async (phasesOverride?: IGroupedPhaseData[]) => {
    const phases = Array.isArray(phasesOverride) ? phasesOverride : groupedPhases;
    if (isProcessing || phases.length === 0) return;

    setIsProcessing(true);
    setStep('importing');
    setErrors([]);

    try {
      const result = await importPhasesAndTasks(
        projectId,
        phases,
        statusResolutions,
        defaultStatusMappingId || undefined,
        defaultPhaseName || undefined
      );
      setImportResult(result);
      onImportComplete(result);
      setStep('complete');
    } catch (error) {
      setErrors([error instanceof Error ? error.message : importT('importDataError', 'Error importing data')]);
      setStep('preview');
    } finally {
      setIsProcessing(false);
    }
  }, [isProcessing, groupedPhases, projectId, onImportComplete, statusResolutions, importT, defaultStatusMappingId, defaultPhaseName]);

  // Handle status resolution changes — keyed by (phase, status)
  const handleStatusResolutionChange = useCallback((
    phaseName: string,
    statusName: string,
    action: StatusResolutionAction,
    mappedStatusId?: string
  ) => {
    setStatusResolutions(prev =>
      prev.map(resolution =>
        resolution.originalStatusName === statusName && resolution.phaseName === phaseName
          ? { ...resolution, action, mappedStatusId }
          : resolution
      )
    );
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

  // Proceed from preview to next step (agent resolution -> status resolution -> import)
  const handleProceedFromPreview = useCallback(() => {
    if (unmatchedAgents.length > 0) {
      setStep('agent_resolution');
    } else if (unmatchedStatuses.length > 0) {
      setStep('status_resolution');
    } else {
      handleImport();
    }
  }, [unmatchedAgents, unmatchedStatuses, handleImport]);

  // Proceed from agent resolution to next step (status resolution if needed, or import)
  const handleProceedFromAgentResolution = useCallback(async () => {
    // Re-group phases with agent resolutions applied
    const validRows = validationResults
      .filter(r => r.isValid)
      .map(r => r.data);

    const grouped = await groupRowsIntoPhases(
      validRows,
      userLookup,
      priorityLookup,
      serviceLookup,
      statusLookup,
      statusLookupByPhase,
      agentResolutions,
      defaultPhaseName
    );
    setGroupedPhases(grouped);

    if (unmatchedStatuses.length > 0) {
      setStep('status_resolution');
    } else {
      // Pass the fresh grouping — setGroupedPhases above cannot reach handleImport's closure.
      handleImport(grouped);
    }
  }, [validationResults, userLookup, priorityLookup, serviceLookup, statusLookup, statusLookupByPhase, agentResolutions, unmatchedStatuses, handleImport, defaultPhaseName]);

  const handleClose = useCallback(() => {
    if (!isProcessing) {
      setStep('upload');
      setFile(null);
      setPreviewData(null);
      setFullCSVData(null);
      setColumnMappings([]);
      setValidationResults([]);
      setGroupedPhases([]);
      setImportResult(null);
      setErrors([]);
      setStatusLookup({});
      setUnmatchedStatuses([]);
      setUnmatchedStatusInfo([]);
      setStatusResolutions([]);
      setProjectStatusMappings([]);
      setUnmatchedAgents([]);
      setUnmatchedAgentInfo([]);
      setAgentResolutions([]);
      setAvailableUsers([]);
      onClose();
    }
  }, [isProcessing, onClose]);

  const togglePhaseExpanded = (phaseName: string) => {
    setExpandedPhases(prev => {
      const newSet = new Set(prev);
      if (newSet.has(phaseName)) {
        newSet.delete(phaseName);
      } else {
        newSet.add(phaseName);
      }
      return newSet;
    });
  };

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
  const fallbackStatusOptions = useMemo(() => {
    const matchedPhase = availablePhases.find(
      (p) => p.phase_name.toLowerCase().trim() === defaultPhaseName.toLowerCase().trim()
    );
    if (matchedPhase) {
      const phaseScoped = projectStatusMappings.filter((m) => m.phase_id === matchedPhase.phase_id);
      if (phaseScoped.length > 0) return phaseScoped;
    }
    return projectStatusMappings.filter((m) => !m.phase_id);
  }, [availablePhases, defaultPhaseName, projectStatusMappings]);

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
    const effectivePhase = (row.phase_name?.trim() || defaultPhaseName).toLowerCase().trim();
    const phaseMatch = availablePhases.find(
      (p) => p.phase_name.toLowerCase().trim() === effectivePhase
    );
    const phaseSpecific = phaseMatch
      ? projectStatusMappings.filter((m) => m.phase_id === phaseMatch.phase_id)
      : [];
    const projectWide = projectStatusMappings.filter((m) => !m.phase_id);
    const effectiveMappings = phaseSpecific.length > 0 ? phaseSpecific : projectWide;

    const labelOf = (id: string) => {
      const m = projectStatusMappings.find((x) => x.project_status_mapping_id === id);
      return m?.custom_name || m?.status_name || m?.name || '—';
    };

    const csvStatus = row.status?.trim();
    if (csvStatus) {
      const lookup = statusLookupByPhase[effectivePhase] || statusLookup;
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
  }, [availablePhases, projectStatusMappings, statusLookupByPhase, statusLookup, defaultPhaseName, defaultStatusMappingId]);

  // Regroup tasks when the user picks a different fallback phase in preview.
  // Skip the initial render — handlePreview already produces the first grouping.
  const previewInitializedRef = React.useRef(false);
  useEffect(() => {
    if (step !== 'preview') {
      previewInitializedRef.current = false;
      return;
    }
    if (!previewInitializedRef.current) {
      previewInitializedRef.current = true;
      return;
    }
    let cancelled = false;
    (async () => {
      const validRows = validationResults.filter(r => r.isValid).map(r => r.data);
      const grouped = await groupRowsIntoPhases(
        validRows,
        userLookup,
        priorityLookup,
        serviceLookup,
        statusLookup,
        statusLookupByPhase,
        agentResolutions,
        defaultPhaseName
      );
      if (cancelled) return;
      setGroupedPhases(grouped);
      setExpandedPhases(new Set(grouped.map(p => p.phase_name)));

      // Recompute unmatched statuses against the new effective phase. A status that was
      // matched under the previous fallback phase may no longer be valid (and vice versa),
      // so we must regenerate the resolution UI's source of truth — otherwise the import
      // silently picks a global match or default for newly-invalid statuses.
      const recomputed = computeUnmatchedStatusState(
        validationResults,
        defaultPhaseName,
        statusLookup,
        statusLookupByPhase
      );
      setUnmatchedStatuses(recomputed.unmatchedStatuses);
      setUnmatchedStatusInfo(recomputed.unmatchedStatusInfo);
      // Preserve any resolutions the user has already configured for pairs that still exist;
      // drop pairs that are now matched, and add new pairs with the default action.
      setStatusResolutions(prev => {
        const prevByKey = new Map(
          prev.map(r => [`${r.phaseName.toLowerCase()}::${r.originalStatusName.toLowerCase()}`, r])
        );
        return recomputed.unmatchedStatuses.map(({ phaseName, statusName }) => {
          const key = `${phaseName.toLowerCase()}::${statusName.toLowerCase()}`;
          return (
            prevByKey.get(key) ?? {
              originalStatusName: statusName,
              phaseName,
              action: 'use_default' as StatusResolutionAction,
            }
          );
        });
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [defaultPhaseName, step, validationResults, userLookup, priorityLookup, serviceLookup, statusLookup, statusLookupByPhase, agentResolutions]);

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
  const canProceedWithImport = !requiresConfirmation || importConfirmed;

  let footer: React.ReactNode = undefined;
  if (step === 'mapping' && previewData) {
    footer = (
      <div className="flex justify-end gap-2">
        <Button
          id="mapping-back-btn"
          variant="outline"
          onClick={() => setStep('upload')}
          disabled={isProcessing}
        >
          {t('common:actions.back', 'Back')}
        </Button>
        <Button id="mapping-preview-btn" onClick={handlePreview} disabled={isProcessing}>
          {isProcessing ? importT('processingPreview', 'Processing...') : importT('preview', 'Preview')}
        </Button>
      </div>
    );
  } else if (step === 'preview' && validationResults.length > 0) {
    footer = (
      <div className="flex justify-end gap-2">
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
            (unmatchedAgents.length === 0 && unmatchedStatuses.length === 0 && !canProceedWithImport)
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
      <div className="flex justify-end gap-2">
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
          disabled={isProcessing || hasIncompleteAgentMappings || (unmatchedStatuses.length === 0 && !canProceedWithImport)}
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
      <div className="flex justify-end gap-2">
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
          onClick={() => handleImport()}
          disabled={isProcessing || hasIncompleteStatusMappings || !canProceedWithImport}
        >
          {isProcessing
            ? importT('importingButton', 'Importing...')
            : importT('importTasksButton', 'Import {{tasks}} tasks', { tasks: totalTasks })}
        </Button>
      </div>
    );
  } else if (step === 'complete' && importResult) {
    footer = (
      <div className="flex justify-end">
        <Button id="complete-close-btn" onClick={handleClose}>
          {t('common:actions.close', 'Close')}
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
      footer={footer}
    >
      <DialogContent>
        {errors.length > 0 && (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>
              <ul className="list-none">
                {errors.map((error, index) => (
                  <li key={index}>{error}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        {/* Step 1: Upload */}
        {step === 'upload' && (
          <div className="text-center p-8 border-2 border-dashed border-[rgb(var(--color-border-300))] rounded-lg">
            <Upload className="mx-auto h-12 w-12 text-[rgb(var(--color-text-400))]" />
            <p className="mt-2 text-sm text-[rgb(var(--color-text-600))]">{importT('uploadIntro', 'Upload a CSV file with phase and task data')}</p>
            <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
              <strong>{importT('requiredFields', 'Required:')}</strong> {importT('requiredFieldsList', 'task_name')}<br />
              <strong>{importT('optionalFields', 'Optional:')}</strong> {importT('optionalFieldsList', 'phase_name, task_description, assigned_to, estimated_hours, start_date, due_date, priority, service, task_type, status, tags')}<br />
              <strong>{importT('noteLabel', 'Note:')}</strong> {importT('defaultPhaseNote', 'Tasks without a phase_name will be grouped into "{{phaseName}}"', { phaseName: DEFAULT_PHASE_NAME })}
            </p>
            <div className="mt-4 space-y-3">
              <Input
                id="phase-task-csv-upload"
                type="file"
                accept=".csv"
                onChange={handleFileUpload}
                disabled={isProcessing}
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
            </div>
          </div>
        )}

        {/* Step 2: Mapping */}
        {step === 'mapping' && previewData && (
          <div>
            <h3 className="text-lg font-medium mb-4">{importT('mapFieldsTitle', 'Map task fields to CSV columns')}</h3>
            <p className="text-sm text-[rgb(var(--color-text-600))] mb-4">
              {importT('fieldInstructions', 'Select which CSV column contains the data for each field. Fields marked with * are required.')}
            </p>
            <div className="max-h-[60vh] overflow-y-auto pr-2">
              <div className="mb-2 flex items-center gap-4 text-sm font-semibold text-[rgb(var(--color-text-700))]">
                <span className="w-1/3">{importT('fieldColumn', 'Field')}</span>
                <span className="w-2/3">{importT('selectCsvColumn', 'Select CSV column')}</span>
              </div>
              <div className="border-t pt-4 space-y-3">
                {Object.entries(TASK_IMPORT_FIELDS).map(([fieldKey, { label }]) => {
                  const currentMapping = columnMappings.find(m => m.taskField === fieldKey);
                  const csvHeader = currentMapping?.csvHeader || 'unassigned';

                  // Get already mapped CSV headers (excluding current field's mapping)
                  const mappedHeaders = columnMappings
                    .filter(m => m.taskField && m.taskField !== fieldKey)
                    .map(m => m.csvHeader);

                  return (
                    <div key={fieldKey} className="flex items-center gap-4">
                      <span className="w-1/3 text-sm font-medium">{importFieldLabel(fieldKey, label)}</span>
                      <span className="text-[rgb(var(--color-text-400))]">←</span>
                      <CustomSelect
                        options={[
                          { value: 'unassigned', label: importT('notMapped', 'Not mapped') },
                          ...previewData.headers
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
              <Alert variant="destructive" className="mt-4">
                <AlertDescription>
                  <strong>{importT('rowLimitExceeded', 'Row limit exceeded:')}</strong>{' '}
                  {importT('rowLimitDescription', 'Your CSV has {{original}} rows, but only the first {{kept}} rows will be imported. Please split your file into smaller batches for the remaining rows.', {
                    original: formatNumber(rowsTruncated.original),
                    kept: formatNumber(rowsTruncated.kept),
                  })}
                </AlertDescription>
              </Alert>
            )}
            {fullCSVData && fullCSVData.length > 100 && !rowsTruncated && (
              <Alert variant="info" className="mt-4">
                <AlertDescription>
                  {importT('largeImportHelp', 'You are importing {{tasks}} tasks. Processing may take a moment.', {
                    tasks: fullCSVData.length,
                  })}
                </AlertDescription>
              </Alert>
            )}
          </div>
        )}

        {/* Step 3: Preview */}
        {step === 'preview' && validationResults.length > 0 && (
          <div>
            <h3 className="text-lg font-medium mb-4">{importT('previewTitle', 'Preview import')}</h3>
            <Alert variant="info" className="mb-4">
              <AlertDescription>
                <strong>{importT('totalRows', 'Total rows:')}</strong> {validationResults.length} |
                <strong className="ml-2">{importT('validRows', 'Valid:')}</strong> {validCount} |
                <strong className="ml-2">{importT('invalidRows', 'Invalid:')}</strong> {invalidCount} |
                <strong className="ml-2">{importT('phasesCount', 'Phases:')}</strong> {groupedPhases.length} |
                <strong className="ml-2">{importT('tasksCount', 'Tasks:')}</strong> {totalTasks}
              </AlertDescription>
            </Alert>

            {/* Import Options */}
            <div className="mb-4">
              <div className="flex items-center justify-between py-3 border-b">
                <div>
                  <div className="text-[rgb(var(--color-text-900))] font-medium">{importT('skipInvalidRows', 'Skip invalid rows')}</div>
                  <div className="text-sm text-[rgb(var(--color-text-500))]">{importT('skipInvalidRowsHelp', 'Continue import even if some rows have validation errors')}</div>
                </div>
                <div className="flex items-center gap-2">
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
                <div className="flex items-center justify-between py-3 border-b">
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
                      ...availablePhases.map(p => ({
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
                <div className="flex items-center justify-between py-3 border-b">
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
                      label: mapping.custom_name || mapping.status_name || mapping.name || t('import.unnamedStatus', 'Unnamed'),
                    }))}
                    value={defaultStatusMappingId}
                    onValueChange={(value) => setDefaultStatusMappingId(value)}
                    className="w-64"
                  />
                </div>
              )}
            </div>

            {/* Grouped Preview */}
            <div className="mb-4">
              <h4 className="text-sm font-medium text-[rgb(var(--color-text-700))] mb-2">{importT('structureTitle', 'Import structure')}</h4>
              <div className="border rounded-lg max-h-64 overflow-y-auto">
                {groupedPhases.map((phase) => (
                  <div key={phase.phase_name} className="border-b last:border-b-0">
                    <button
                      type="button"
                      onClick={() => togglePhaseExpanded(phase.phase_name)}
                      className="w-full flex items-center gap-2 px-3 py-2 hover:bg-[rgb(var(--color-border-50))] text-left"
                    >
                      {expandedPhases.has(phase.phase_name) ? (
                        <ChevronDown className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                      ) : (
                        <ChevronRight className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                      )}
                      <span className="font-medium">{phase.phase_name}</span>
                      <span className="text-sm text-[rgb(var(--color-text-500))]">{importT('phaseTaskCount', '({{count}} tasks)', { count: phase.tasks.length })}</span>
                    </button>
                    {expandedPhases.has(phase.phase_name) && (
                      <div className="pl-9 pb-2">
                        {phase.tasks.map((task, index) => (
                          <div key={`${phase.phase_name}-${index}`} className="flex items-center gap-2 py-1 text-sm">
                            <span className="text-[rgb(var(--color-text-400))]">•</span>
                            <span>{task.task_name}</span>
                            {task.estimated_hours ? (
                              // Grouped rows carry minutes (project_tasks.estimated_hours); the preview shows hours.
                              <span className="text-[rgb(var(--color-text-500))]">{importT('estimatedHoursSummary', '({{hours}}h)', { hours: Number((task.estimated_hours / 60).toFixed(2)) })}</span>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* Row filter — lets users focus on rows that will be skipped vs. imported */}
            <div className="mb-2 flex items-center justify-between">
              <h4 className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                {importT('rowResultsTitle', 'Row results')}
              </h4>
              <div className="flex items-center gap-2">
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
                data={validationResults
                  .filter((result) => {
                    if (previewRowFilter === 'all') return true;
                    // When skipInvalidRows is off, every row is "to be imported" or blocks the import — no rows are skipped.
                    const willBeSkipped = importOptions.skipInvalidRows ? !result.isValid : false;
                    if (previewRowFilter === 'skipped') return willBeSkipped;
                    return !willBeSkipped;
                  })
                  .map((result) => {
                    const resolvedStatus = resolveDisplayStatus(result.data);
                    return {
                      status: result.isValid,
                      rowNumber: result.rowNumber,
                      phase_name: result.data.phase_name || defaultPhaseName,
                      task_name: result.data.task_name,
                      assigned_to: result.data.assigned_to,
                      estimated_hours: result.data.estimated_hours,
                      resolvedStatus,
                      errors: result.errors,
                      warnings: result.warnings,
                    };
                  })}
                columns={[
                  {
                    title: importT('table.valid', 'Valid'),
                    dataIndex: 'status',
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
                  },
                  {
                    title: importT('table.phase', 'Phase'),
                    dataIndex: 'phase_name',
                  },
                  {
                    title: importT('table.task', 'Task'),
                    dataIndex: 'task_name',
                  },
                  {
                    title: importT('table.status', 'Status'),
                    dataIndex: 'resolvedStatus',
                    render: (value: unknown) => {
                      const v = value as { name: string; isUnmatched: boolean; isFallback: boolean };
                      if (v.isUnmatched) {
                        return (
                          <Tooltip content={importT('statusUnmatchedTooltip', 'Status does not match any existing status for this phase. Resolve in the mapping steps before import.')}>
                            <div className="flex flex-col items-start gap-1 cursor-help min-w-0">
                              <span className="text-sm break-words whitespace-normal">{v.name}</span>
                              <Badge variant="warning" size="sm">{importT('statusUnmatchedSuffix', 'Unmatched')}</Badge>
                            </div>
                          </Tooltip>
                        );
                      }
                      if (v.isFallback) {
                        return (
                          <Tooltip content={importT('statusFallbackTooltip', 'Using the default fallback status for this phase.')}>
                            <div className="flex flex-col items-start gap-1 cursor-help min-w-0">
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
                    width: '30%',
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
              <Alert variant="info" className="mt-4">
                <AlertDescription>
                  <strong>{importT('unmatchedAgentsCount', '{{count}} agent(s)', { count: unmatchedAgents.length })}</strong>{' '}
                  {importT('unmatchedAgentsWarning', "from your CSV don't match existing users. You'll be asked to map these in the next step.")}
                </AlertDescription>
              </Alert>
            )}

            {/* Show warning if there are unmatched statuses */}
            {unmatchedStatuses.length > 0 && (
              <Alert variant="info" className="mt-4">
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
              <Alert variant="destructive" className="mt-4">
                <AlertDescription>
                  <strong>{importT('invalidRowsCount', '{{count}} row(s)', { count: invalidCount })}</strong>{' '}
                  {importT('invalidRowsBlockingError', 'have validation errors. Enable "Skip invalid rows" to proceed with only the valid rows, or go back and fix your CSV.')}
                </AlertDescription>
              </Alert>
            )}

            {/* Show notice when skip is enabled so users see how many rows are being dropped */}
            {invalidCount > 0 && importOptions.skipInvalidRows && (
              <Alert variant="warning" className="mt-4">
                <AlertDescription>
                  <strong>{importT('rowsToBeSkippedCount', '{{count}} row(s) will be skipped', { count: invalidCount })}</strong>{' '}
                  {importT('rowsToBeSkippedHelp', 'because they failed validation. Use the filter above to review them.')}
                </AlertDescription>
              </Alert>
            )}

            {/* Show confirmation for large imports when going directly to import (no agent or status resolution) */}
            {unmatchedAgents.length === 0 && unmatchedStatuses.length === 0 && requiresConfirmation && (
              <Alert variant="warning" className="mt-4">
                <AlertDescription>
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={importConfirmed}
                      onChange={(e) => setImportConfirmed(e.target.checked)}
                      className="mt-1 text-primary-500"
                    />
                    <div>
                      <span className="font-medium">
                        {importT('largeImportConfirm', 'Confirm large import ({{tasks}} tasks)', { tasks: totalTasks })}
                      </span>
                      <p className="text-sm mt-1">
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

          </div>
        )}

        {/* Step 4: Agent Resolution */}
        {step === 'agent_resolution' && unmatchedAgentInfo.length > 0 && (
          <div>
            <h3 className="text-lg font-medium mb-4">{importT('mapUnmatchedAgentsTitle', 'Map unmatched agents')}</h3>
            <Alert variant="info" className="mb-4">
              <AlertDescription>
                {importT('agentResolutionIntro', "The following agent names from your CSV don't match any existing users. Choose how to handle each one. The first agent in a comma-separated list becomes the primary assignee, and additional agents become task resources.")}
              </AlertDescription>
            </Alert>

            <div className="space-y-4 max-h-96 overflow-y-auto">
              {unmatchedAgentInfo.map((agentInfo) => {
                const resolution = agentResolutions.find(
                  r => r.originalAgentName === agentInfo.agentName
                );

                return (
                  <div
                    key={agentInfo.agentName}
                    className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-4"
                  >
                    <div className="flex items-start justify-between mb-3">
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
                        <div className="mt-1 text-sm text-[rgb(var(--color-text-500))]">
                          {importT('tasksList', 'Tasks: {{tasks}}', { tasks: agentInfo.taskNames.join(', ') })}
                          {agentInfo.taskCount > 3 && importT('andMore', ' and {{count}} more...', { count: agentInfo.taskCount - 3 })}
                        </div>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div>
                        <label className="flex items-center gap-2 cursor-pointer">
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
                          <p className="ml-6 text-xs text-[rgb(var(--color-text-500))] mt-1">
                            {agentInfo.isPrimaryAgent
                              ? importT('skipPrimaryAgentHelp', 'Tasks where this is the primary agent will be imported without an assignee.')
                              : importT('skipAdditionalAgentHelp', 'This additional agent will not be added to the affected tasks.')}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="radio"
                            name={`agent-${agentInfo.agentName}`}
                            checked={resolution?.action === 'map_to_existing'}
                            onChange={() => {
                              const firstUser = availableUsers[0]?.user_id;
                              handleAgentResolutionChange(agentInfo.agentName, 'map_to_existing', firstUser);
                            }}
                            className="text-primary-500"
                          />
                          <span className="text-sm">{importT('mapToExistingUser', 'Map to existing user:')}</span>
                        </label>
                        <UserPicker
                          id={`agent-mapping-${agentInfo.agentName}`}
                          users={availableUsers as IUser[]}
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
              <Alert variant="destructive" className="mt-4">
                <AlertDescription>
                  {importT('mapAgentRequiredError', 'Please select a target user for all "Map to existing user" resolutions before proceeding.')}
                </AlertDescription>
              </Alert>
            )}

            {/* Show confirmation for large imports when going directly to import (no status resolution) */}
            {unmatchedStatuses.length === 0 && requiresConfirmation && (
              <Alert variant="warning" className="mt-4">
                <AlertDescription>
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={importConfirmed}
                      onChange={(e) => setImportConfirmed(e.target.checked)}
                      className="mt-1 text-primary-500"
                    />
                    <div>
                      <span className="font-medium">
                        {importT('largeImportConfirm', 'Confirm large import ({{tasks}} tasks)', { tasks: totalTasks })}
                      </span>
                      <p className="text-sm mt-1">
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

          </div>
        )}

        {/* Step 5: Status Resolution */}
        {step === 'status_resolution' && unmatchedStatusInfo.length > 0 && (
          <div>
            <h3 className="text-lg font-medium mb-4">{importT('resolveStatusesTitle', 'Resolve unmatched statuses')}</h3>
            <Alert variant="info" className="mb-4">
              <AlertDescription>
                {importT('statusResolutionIntro', "The following statuses from your CSV don't match any existing project statuses. Choose how to handle each one:")}
              </AlertDescription>
            </Alert>

            <div className="space-y-4 max-h-96 overflow-y-auto">
              {unmatchedStatusInfo.map((statusInfo) => {
                const resolution = statusResolutions.find(
                  r => r.originalStatusName === statusInfo.statusName && r.phaseName === statusInfo.phaseName
                );

                // Determine the status options available for this phase.
                // If the phase exists and has phase-specific mappings, show those; otherwise show project-wide mappings.
                const phaseMatch = availablePhases.find(
                  (p) => p.phase_name.toLowerCase().trim() === statusInfo.phaseName.toLowerCase().trim()
                );
                const phaseSpecific = phaseMatch
                  ? projectStatusMappings.filter((m) => m.phase_id === phaseMatch.phase_id)
                  : [];
                const projectWideMappings = projectStatusMappings.filter((m) => !m.phase_id);
                const mapOptions = phaseSpecific.length > 0 ? phaseSpecific : projectWideMappings;
                const radioName = `status-${statusInfo.phaseName}-${statusInfo.statusName}`;
                const cardKey = `${statusInfo.phaseName}::${statusInfo.statusName}`;

                return (
                  <div
                    key={cardKey}
                    className="border rounded-lg p-4 bg-[rgb(var(--color-border-50))]"
                  >
                    <div className="flex items-start justify-between mb-3">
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
                        <div className="text-sm text-[rgb(var(--color-text-500))] mt-1">
                          {importT('tasksList', 'Tasks: {{tasks}}', { tasks: statusInfo.taskNames.join(', ') })}
                          {statusInfo.taskCount > 3 && importT('andMore', ' and {{count}} more...', { count: statusInfo.taskCount - 3 })}
                        </div>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <label className="flex items-center gap-2 cursor-pointer">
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

                      <label className="flex items-center gap-2 cursor-pointer">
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

                      <div className="flex items-center gap-2">
                        <label className="flex items-center gap-2 cursor-pointer">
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
                            label: mapping.custom_name || mapping.status_name || mapping.name || t('import.unnamedStatus', 'Unnamed'),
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
              <Alert variant="destructive" className="mt-4">
                <AlertDescription>
                  {importT('mapStatusRequiredError', 'Please select a target status for all "Map to existing" resolutions before importing.')}
                </AlertDescription>
              </Alert>
            )}

            {requiresConfirmation && (
              <Alert variant="warning" className="mt-4">
                <AlertDescription>
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={importConfirmed}
                      onChange={(e) => setImportConfirmed(e.target.checked)}
                      className="mt-1 text-primary-500"
                    />
                    <div>
                      <span className="font-medium">
                        {importT('largeImportConfirm', 'Confirm large import ({{tasks}} tasks)', { tasks: totalTasks })}
                      </span>
                      <p className="text-sm mt-1">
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

          </div>
        )}

        {/* Step 6: Importing (spinner) */}
        {step === 'importing' && (
          <div className="text-center py-12">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-500 mx-auto mb-4"></div>
            <p className="text-[rgb(var(--color-text-600))]">{importT('processing', 'Importing phases and tasks...')}</p>
          </div>
        )}

        {/* Step 7: Complete */}
        {step === 'complete' && importResult && (
          <div className="text-center">
            {importResult.success ? (
              <>
                <Check className="h-12 w-12 text-green-600 mx-auto mb-4" />
                <h3 className="text-lg font-medium mb-2">{importT('completeTitle', 'Import complete')}</h3>
                <p className="text-[rgb(var(--color-text-600))] mb-4">
                  {importT('successSummary', 'Successfully created {{phases}} phases and {{tasks}} tasks', {
                    phases: importResult.phasesCreated,
                    tasks: importResult.tasksCreated,
                  })}
                </p>
              </>
            ) : (
              <>
                <AlertTriangle className="h-12 w-12 text-primary-500 mx-auto mb-4" />
                <h3 className="text-lg font-medium mb-2">{importT('completeWithIssuesTitle', 'Import completed with issues')}</h3>
                <p className="text-[rgb(var(--color-text-600))] mb-2">
                  {importT('createdSummary', 'Created {{phases}} phases and {{tasks}} tasks', {
                    phases: importResult.phasesCreated,
                    tasks: importResult.tasksCreated,
                  })}
                </p>
                {importResult.errors.length > 0 && (
                  <Alert variant="destructive" className="text-left mt-4">
                    <AlertDescription>
                      <p className="font-medium mb-2">{importT('errorsLabel', 'Errors:')}</p>
                      <ul className="list-disc list-inside">
                        {importResult.errors.map((error, index) => (
                          <li key={index}>{error}</li>
                        ))}
                      </ul>
                    </AlertDescription>
                  </Alert>
                )}
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default PhaseTaskImportDialog;
