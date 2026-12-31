'use client';

import React, { useState, useCallback, useMemo } from 'react';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Switch } from '@alga-psa/ui/components/Switch';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import type { ColumnDefinition } from '@alga-psa/types';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import type { IUser, IBoard } from '@alga-psa/types';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { searchClientsForPicker } from '../actions/clientLookupActions';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Upload, AlertTriangle, Check, Download, ChevronDown } from 'lucide-react';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import { mapGermanColumns } from '@alga-psa/core/germanColumnNames';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { PreviousRecordsImportButton, RecordsImportFooter, RecordsImportProgress } from '@alga-psa/ui/components/recordsImport/RecordsImportProgress';
import { useRecordsImport } from '@alga-psa/ui/components/recordsImport/useRecordsImport';
import { CsvFileFormatControls, CsvUnevenRowsNotice } from '@alga-psa/ui/components/csvFile/CsvFileFormatControls';
import { useCsvFile } from '@alga-psa/ui/components/csvFile/useCsvFile';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import {
  generateTicketCSVTemplate,
  getTicketImportReferenceData,
} from '../actions/ticketImportActions';
import { MAX_TICKET_IMPORT_CREATED_NAMES, TICKET_RECORDS_IMPORT_FIELDS } from '../lib/recordsImport/fields';
import { buildTicketImportFile, isTicketImportRowTooLarge } from '../lib/recordsImport/ticketImportFile';
import {
  validateTicketImportData,
  processTicketRows,
} from '../lib/ticketImportUtils';
import { filterPrioritiesForBoard } from '../lib/boardDefaultPriority';
import {
  MappableTicketField,
  TICKET_IMPORT_FIELDS,
  TICKET_FIELD_ALIASES,
  ICSVTicketColumnMapping,
  ITicketImportRow,
  ITicketImportValidationResult,
  ITicketImportReferenceData,
  IUnmatchedEntityInfo,
  IUnmatchedContactCandidate,
  IUnmatchedContactInfo,
  IClientResolution,
  ClientResolutionAction,
  ITicketAgentResolution,
  TicketAgentResolutionAction,
  ITicketStatusResolution,
  TicketStatusResolutionAction,
  IPriorityResolution,
  PriorityResolutionAction,
  ICategoryResolution,
  CategoryResolutionAction,
  IContactResolution,
  ContactResolutionAction,
  ITeamResolution,
  TeamResolutionAction,
  IDateFormatGroup,
  IDateFormatResolution,
  DateFormatInterpretation,
  MAX_TICKET_IMPORT_ROWS,
  LARGE_TICKET_IMPORT_THRESHOLD,
} from '@alga-psa/types';

// TICKET_IMPORT_FIELDS carries English display labels, so the mapping step
// rendered them untranslated. Keys mirror TicketExportDialog's EXPORT_FIELDS,
// which also puts the same two date columns under enteredAt/closedAt.
const FIELD_LABELS: Record<MappableTicketField, { labelKey: string; fallback: string }> = {
  title: { labelKey: 'fields.title', fallback: 'Title' },
  description: { labelKey: 'fields.description', fallback: 'Description' },
  status: { labelKey: 'fields.status', fallback: 'Status' },
  priority: { labelKey: 'fields.priority', fallback: 'Priority' },
  board: { labelKey: 'fields.board', fallback: 'Board' },
  category: { labelKey: 'fields.category', fallback: 'Category' },
  subcategory: { labelKey: 'fields.subcategory', fallback: 'Subcategory' },
  client: { labelKey: 'fields.client', fallback: 'Client' },
  contact: { labelKey: 'fields.contact', fallback: 'Contact' },
  assigned_to: { labelKey: 'fields.assignedTo', fallback: 'Assigned to' },
  assigned_team: { labelKey: 'fields.assignedTeam', fallback: 'Assigned team' },
  due_date: { labelKey: 'fields.dueDate', fallback: 'Due date' },
  entered_at: { labelKey: 'fields.enteredAt', fallback: 'Entered at' },
  closed_at: { labelKey: 'fields.closedAt', fallback: 'Closed at' },
  is_closed: { labelKey: 'fields.isClosed', fallback: 'Is closed' },
  tags: { labelKey: 'fields.tags', fallback: 'Tags' },
};

interface TicketImportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  initialBoards: IBoard[];
  initialUsers?: IUser[];
  /** The background import ended; the list behind the dialog is out of date. */
  onImportComplete: () => void;
}

type ImportStep =
  | 'upload'
  | 'board_selection'
  | 'mapping'
  | 'preview'
  | 'resolve_data';

const GERMAN_COLUMNS = {
  company: 'client',
  contact: 'contact',
  subject: 'title',
  description: 'description',
  priority: 'priority',
  category: 'category',
  assigned_to: 'assigned_to',
  assigned_team: 'assigned_team',
  created_at: 'entered_at',
  closed_at: 'closed_at',
  due_at: 'due_date',
  tags: 'tags',
} as const;

/** Maps columns by the alias table, then by their German names. */
function autoMapColumns(headers: string[]): ICSVTicketColumnMapping[] {
  const usedFields = new Set<MappableTicketField>();
  const fields = mapGermanColumns<MappableTicketField>(headers, GERMAN_COLUMNS, (header) => {
    const normalized = header.toLowerCase().replace(/[_\s\-.*]/g, '');
    let ticketField: MappableTicketField | null = null;

    // Look up in alias table (skip 'board' — all tickets go to the selected board)
    const aliasMatch = TICKET_FIELD_ALIASES[normalized];
    if (aliasMatch && aliasMatch !== 'board' && aliasMatch !== 'subcategory' && !usedFields.has(aliasMatch)) {
      ticketField = aliasMatch;
      usedFields.add(aliasMatch);
    }

    // Fallback: try matching against field keys directly
    if (!ticketField) {
      for (const [fieldKey] of Object.entries(TICKET_IMPORT_FIELDS)) {
        if (fieldKey === 'board' || fieldKey === 'subcategory') continue;
        const fieldNorm = fieldKey.toLowerCase().replace(/[_\s\-]/g, '');
        if (!usedFields.has(fieldKey as MappableTicketField) && normalized === fieldNorm) {
          ticketField = fieldKey as MappableTicketField;
          usedFields.add(ticketField);
          break;
        }
      }
    }

    return ticketField;
  });
  return headers.map((csvHeader, index) => ({ csvHeader, ticketField: fields[index] }));
}

const TicketImportDialog: React.FC<TicketImportDialogProps> = ({
  isOpen,
  onClose,
  initialBoards,
  initialUsers,
  onImportComplete,
}) => {
  const { t } = useTranslation('features/tickets');
  // Row counts followed the browser's grouping separators, not the app's.
  const { formatNumber } = useFormatters();
  const run = useRecordsImport('tickets', { isOpen, onFinished: onImportComplete });
  // Core state
  const [step, setStep] = useState<ImportStep>('upload');
  const [file, setFile] = useState<File | null>(null);
  // LEVERAGE: Adopt decodeSpreadsheetBytes from @alga-psa/core/csvFile for automatic encoding detection.
  const csv = useCsvFile();
  const { contents, clear: clearCsv } = csv;
  // LEVERAGE: pattern spreadsheet-column-mapping — hand-rolled header-to-field mapping step; see SpreadsheetColumnMappingStep (packages/ui), used first by the price book import.
  const [columnMappings, setColumnMappings] = useState<ICSVTicketColumnMapping[]>([]);
  const [validationResults, setValidationResults] = useState<ITicketImportValidationResult[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);

  // Board selection
  const [defaultBoardId, setDefaultBoardId] = useState<string>(() => {
    const defaultBoard = initialBoards.find(b => b.is_default);
    if (defaultBoard?.board_id) return defaultBoard.board_id;
    if (initialBoards.length > 0 && initialBoards[0].board_id) return initialBoards[0].board_id;
    return '';
  });
  // Reference data
  const [referenceData, setReferenceData] = useState<ITicketImportReferenceData | null>(null);

  // Mapped rows (built from CSV + column mappings)
  const [mappedRows, setMappedRows] = useState<ITicketImportRow[]>([]);

  // Resolution state — all entity types
  const [unmatchedClients, setUnmatchedClients] = useState<string[]>([]);
  const [unmatchedClientInfo, setUnmatchedClientInfo] = useState<IUnmatchedEntityInfo[]>([]);
  const [clientResolutions, setClientResolutions] = useState<IClientResolution[]>([]);

  const [unmatchedAgents, setUnmatchedAgents] = useState<string[]>([]);
  const [unmatchedAgentInfo, setUnmatchedAgentInfo] = useState<IUnmatchedEntityInfo[]>([]);
  const [agentResolutions, setAgentResolutions] = useState<ITicketAgentResolution[]>([]);

  const [unmatchedStatuses, setUnmatchedStatuses] = useState<string[]>([]);
  const [unmatchedStatusInfo, setUnmatchedStatusInfo] = useState<IUnmatchedEntityInfo[]>([]);
  const [statusResolutions, setStatusResolutions] = useState<ITicketStatusResolution[]>([]);

  const [unmatchedPriorities, setUnmatchedPriorities] = useState<string[]>([]);
  const [unmatchedPriorityInfo, setUnmatchedPriorityInfo] = useState<IUnmatchedEntityInfo[]>([]);
  const [priorityResolutions, setPriorityResolutions] = useState<IPriorityResolution[]>([]);

  const [unmatchedCategories, setUnmatchedCategories] = useState<string[]>([]);
  const [unmatchedCategoryInfo, setUnmatchedCategoryInfo] = useState<IUnmatchedEntityInfo[]>([]);
  const [categoryResolutions, setCategoryResolutions] = useState<ICategoryResolution[]>([]);

  const [unmatchedContacts, setUnmatchedContacts] = useState<IUnmatchedContactCandidate[]>([]);
  const [unmatchedContactInfo, setUnmatchedContactInfo] = useState<IUnmatchedContactInfo[]>([]);
  const [contactResolutions, setContactResolutions] = useState<IContactResolution[]>([]);

  const [unmatchedTeams, setUnmatchedTeams] = useState<string[]>([]);
  const [unmatchedTeamInfo, setUnmatchedTeamInfo] = useState<IUnmatchedEntityInfo[]>([]);
  const [teamResolutions, setTeamResolutions] = useState<ITeamResolution[]>([]);

  const [unparsableDateGroups, setUnparsableDateGroups] = useState<IDateFormatGroup[]>([]);
  const [dateFormatResolutions, setDateFormatResolutions] = useState<IDateFormatResolution[]>([]);

  // Expanded sections in resolve_data step
  const [expandedSections, setExpandedSections] = useState<Set<string>>(new Set());

  // Import options
  const [importOptions, setImportOptions] = useState({ skipInvalidRows: false });
  const [importConfirmed, setImportConfirmed] = useState(false);
  const [repeatConfirmed, setRepeatConfirmed] = useState(false);

  // Pagination
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const rowsTruncated = contents && contents.rows.length > MAX_TICKET_IMPORT_ROWS
    ? { original: contents.rows.length + contents.unevenRows.length, kept: MAX_TICKET_IMPORT_ROWS }
    : null;

  // -------------------------------------------------------------------------
  // Step 1: Upload
  // -------------------------------------------------------------------------

  const handleFileUpload = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const uploadedFile = event.target.files?.[0];
    if (!uploadedFile) return;

    setFile(uploadedFile);
    setErrors([]);
    setRepeatConfirmed(false);
    setIsProcessing(true);

    try {
      const { headers } = await csv.open(uploadedFile);
      setColumnMappings(autoMapColumns(headers));

      setStep('board_selection');
    } catch (error) {
      setFile(null);
      setErrors([csv.errorText(error) ?? (error instanceof Error ? error.message : t('importDialog.errors.readCsv', { defaultValue: 'Error reading CSV file' }))]);
    } finally {
      setIsProcessing(false);
    }
  }, [csv, t]);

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
      return csv.errorText(error) ?? t('importDialog.errors.readCsv', { defaultValue: 'Error reading CSV file' });
    }
  }, [csv, t]);

  // -------------------------------------------------------------------------
  // Step 2: Board Selection
  // -------------------------------------------------------------------------

  const handleBoardNext = useCallback(() => {
    if (!defaultBoardId) {
      setErrors([t('importDialog.errors.selectDefaultBoard', { defaultValue: 'Please select a default board' })]);
      return;
    }
    setErrors([]);
    setStep('mapping');
  }, [defaultBoardId, t]);

  // -------------------------------------------------------------------------
  // Step 3: Column Mapping
  // -------------------------------------------------------------------------

  const validateMappings = useCallback(() => {
    const errors: string[] = [];
    const requiredFields: MappableTicketField[] = ['title', 'client'];
    for (const requiredField of requiredFields) {
      if (!columnMappings.some(mapping => mapping.ticketField === requiredField)) {
        const { labelKey, fallback } = FIELD_LABELS[requiredField];
        errors.push(t('importDialog.errors.requiredFieldNotMapped', { defaultValue: 'Required field "{{field}}" is not mapped', field: t(labelKey, { defaultValue: fallback }) }));
      }
    }
    return errors;
  }, [columnMappings, t]);

  // -------------------------------------------------------------------------
  // Step 4: Preview & Validation
  // -------------------------------------------------------------------------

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
      // Map CSV data to ITicketImportRow objects
      const rows: ITicketImportRow[] = contents.rows.slice(0, MAX_TICKET_IMPORT_ROWS).map((row) => {
        const mapped: ITicketImportRow = {};
        columnMappings.forEach((mapping, index) => {
          if (mapping.ticketField && mapping.ticketField !== 'board' && mapping.ticketField !== 'subcategory') {
            (mapped as Record<string, string>)[mapping.ticketField] = row[index] || '';
          }
        });
        return mapped;
      });
      setMappedRows(rows);

      // Fetch reference data
      const refData = await getTicketImportReferenceData(defaultBoardId);
      setReferenceData(refData);

      // Validate
      const validation = validateTicketImportData(rows, refData, defaultBoardId);
      for (const result of validation.validationResults) {
        if (!isTicketImportRowTooLarge(result.data)) continue;
        result.isValid = false;
        result.errors.push(t('importDialog.errors.rowTooLarge', { defaultValue: 'This row is too long to import. Shorten its description.' }));
      }
      setValidationResults([
        ...validation.validationResults.map((result) => ({ ...result, rowNumber: contents.rowNumbers[result.rowNumber - 2] })),
        ...contents.unevenRows.map((row): ITicketImportValidationResult => ({
          isValid: false,
          errors: [csv.unevenRowText(row)],
          warnings: [],
          rowNumber: row.row,
          data: {},
        })),
      ].sort((a, b) => a.rowNumber - b.rowNumber));

      setUnmatchedClients(validation.unmatchedClients);
      setUnmatchedAgents(validation.unmatchedAgents);
      setUnmatchedStatuses(validation.unmatchedStatuses);

      // Build unmatched entity info for display
      const buildEntityInfo = (
        unmatchedNames: string[],
        fieldExtractor: (row: ITicketImportRow) => string | undefined,
        results: typeof validation.validationResults
      ): IUnmatchedEntityInfo[] => {
        const infoMap = new Map<string, IUnmatchedEntityInfo>();
        const unmatched = new Set(unmatchedNames.map(name => name.toLowerCase()));
        results.forEach(result => {
          const value = fieldExtractor(result.data)?.trim();
          if (value && unmatched.has(value.toLowerCase())) {
            const key = value.toLowerCase();
            if (!infoMap.has(key)) {
              infoMap.set(key, { name: value, ticketCount: 0, ticketTitles: [] });
            }
            const info = infoMap.get(key)!;
            info.ticketCount++;
            if (info.ticketTitles.length < 3) {
              info.ticketTitles.push(result.data.title || 'Untitled');
            }
          }
        });
        return Array.from(infoMap.values());
      };

      const buildContactInfo = (
        unmatchedContactCandidates: IUnmatchedContactCandidate[],
        results: typeof validation.validationResults
      ): IUnmatchedContactInfo[] => {
        const infoMap = new Map<string, IUnmatchedContactInfo>();
        const unmatchedKeySet = new Set(unmatchedContactCandidates.map(candidate => candidate.resolutionKey));

        results.forEach(result => {
          const contactName = result.data.contact?.trim();
          const clientName = result.data.client?.trim();
          if (!contactName || !clientName) return;

          const resolutionKey = `${contactName.toLowerCase()}\0${clientName.toLowerCase()}`;
          if (!unmatchedKeySet.has(resolutionKey)) return;

          if (!infoMap.has(resolutionKey)) {
            infoMap.set(resolutionKey, {
              resolutionKey,
              name: contactName,
              clientName,
              ticketCount: 0,
              ticketTitles: [],
            });
          }

          const info = infoMap.get(resolutionKey)!;
          info.ticketCount++;
          if (info.ticketTitles.length < 3) {
            info.ticketTitles.push(result.data.title || 'Untitled');
          }
        });

        return Array.from(infoMap.values());
      };

      setUnmatchedClientInfo(buildEntityInfo(validation.unmatchedClients, r => r.client, validation.validationResults));
      setUnmatchedAgentInfo(buildEntityInfo(validation.unmatchedAgents, r => r.assigned_to, validation.validationResults));
      setUnmatchedStatusInfo(buildEntityInfo(validation.unmatchedStatuses, r => r.status, validation.validationResults));
      setUnmatchedPriorities(validation.unmatchedPriorities);
      setUnmatchedPriorityInfo(buildEntityInfo(validation.unmatchedPriorities, r => r.priority, validation.validationResults));
      setUnmatchedCategories(validation.unmatchedCategories);
      setUnmatchedCategoryInfo(buildEntityInfo(validation.unmatchedCategories, r => r.category, validation.validationResults));
      setUnmatchedContacts(validation.unmatchedContacts);
      setUnmatchedContactInfo(buildContactInfo(validation.unmatchedContacts, validation.validationResults));
      setUnmatchedTeams(validation.unmatchedTeams);
      setUnmatchedTeamInfo(buildEntityInfo(validation.unmatchedTeams, r => r.assigned_team, validation.validationResults));

      // Initialize resolutions — preserve existing user picks for items still unmatched,
      // only add defaults for newly-discovered unmatched items. "Create new" is the default
      // only for a user who may create that kind of record.
      const { canCreate } = refData;
      setClientResolutions(prev => {
        const existing = new Map(prev.map(r => [r.originalClientName.toLowerCase(), r]));
        const action: ClientResolutionAction = canCreate.clients ? 'create' : 'map_to_existing';
        return validation.unmatchedClients.map(name =>
          existing.get(name.toLowerCase()) || { originalClientName: name, action }
        );
      });
      setAgentResolutions(prev => {
        const existing = new Map(prev.map(r => [r.originalAgentName.toLowerCase(), r]));
        return validation.unmatchedAgents.map(name =>
          existing.get(name.toLowerCase()) || { originalAgentName: name, action: 'skip' as TicketAgentResolutionAction }
        );
      });
      setStatusResolutions(prev => {
        const existing = new Map(prev.map(r => [r.originalStatusName.toLowerCase(), r]));
        const validStatusIds = new Set((refData.statusesByBoard[defaultBoardId] || refData.statusesByBoard['_global'] || []).map(status => status.status_id));
        return validation.unmatchedStatuses.map(name => {
          const prev = existing.get(name.toLowerCase());
          // Always sync boardId to current board — stale boardId from a previous board
          // selection would create statuses on the wrong board
          if (prev) {
            const mappedStatusId = prev.mappedStatusId && validStatusIds.has(prev.mappedStatusId)
              ? prev.mappedStatusId
              : undefined;
            return { ...prev, boardId: defaultBoardId, mappedStatusId };
          }
          const action: TicketStatusResolutionAction = canCreate.ticketSettings ? 'create' : 'use_default';
          return { originalStatusName: name, boardId: defaultBoardId, action };
        });
      });
      setPriorityResolutions(prev => {
        const existing = new Map(prev.map(r => [r.originalPriorityName.toLowerCase(), r]));
        // ITIL boards don't allow creating custom priorities
        const boardInfo = refData.boards.find(b => b.board_id === defaultBoardId);
        const defaultPrioAction: PriorityResolutionAction = !canCreate.priorities || (boardInfo as { priority_type?: string } | undefined)?.priority_type === 'itil' ? 'use_default' : 'create';
        return validation.unmatchedPriorities.map(name => {
          const prev = existing.get(name.toLowerCase());
          if (prev) {
            // If board switched to ITIL, force existing "create" picks to "use_default"
            if (defaultPrioAction === 'use_default' && prev.action === 'create') {
              return { ...prev, action: 'use_default' as PriorityResolutionAction };
            }
            return prev;
          }
          return { originalPriorityName: name, action: defaultPrioAction };
        });
      });
      setCategoryResolutions(prev => {
        const existing = new Map(prev.map(r => [r.originalCategoryName.toLowerCase(), r]));
        const validCategoryIds = new Set((refData.categoriesByBoard[defaultBoardId] || []).map(category => category.category_id));
        // R2: nothing is created on a board that uses the standard ITIL categories.
        const categoryBoardInfo = refData.boards.find(b => b.board_id === defaultBoardId);
        const defaultCategoryAction: CategoryResolutionAction =
          !canCreate.ticketSettings || categoryBoardInfo?.category_type === 'itil' ? 'skip' : 'create';
        return validation.unmatchedCategories.map(name => {
          const prev = existing.get(name.toLowerCase());
          if (prev) {
            const mappedCategoryId = prev.mappedCategoryId && validCategoryIds.has(prev.mappedCategoryId)
              ? prev.mappedCategoryId
              : undefined;
            const action = defaultCategoryAction === 'skip' && prev.action === 'create' ? 'skip' : prev.action;
            return { ...prev, action, boardId: defaultBoardId, mappedCategoryId };
          }
          return { originalCategoryName: name, boardId: defaultBoardId, action: defaultCategoryAction };
        });
      });
      setContactResolutions(prev => {
        const existing = new Map(prev.map(r => [r.resolutionKey, r]));
        return validation.unmatchedContacts.map(contact =>
          existing.get(contact.resolutionKey) || {
            resolutionKey: contact.resolutionKey,
            originalContactName: contact.contactName,
            originalClientName: contact.clientName,
            action: (canCreate.contacts ? 'create' : 'skip') as ContactResolutionAction,
          }
        );
      });
      setTeamResolutions(prev => {
        const existing = new Map(prev.map(r => [r.originalTeamName.toLowerCase(), r]));
        return validation.unmatchedTeams.map(name =>
          existing.get(name.toLowerCase()) || { originalTeamName: name, action: 'skip' as TeamResolutionAction }
        );
      });
      setUnparsableDateGroups(validation.unparsableDateGroups);
      setDateFormatResolutions(prev => {
        const existing = new Map(prev.map(r => [r.patternKey, r]));
        return validation.unparsableDateGroups.map(g =>
          existing.get(g.patternKey) || { patternKey: g.patternKey, selectedFormat: g.possibleFormats[0] || 'skip' }
        );
      });

      // Auto-expand sections that have unmatched items
      const sections = new Set<string>();
      if (validation.unmatchedClients.length > 0) sections.add('clients');
      if (validation.unmatchedPriorities.length > 0) sections.add('priorities');
      if (validation.unmatchedStatuses.length > 0) sections.add('statuses');
      if (validation.unmatchedCategories.length > 0) sections.add('categories');
      if (validation.unmatchedAgents.length > 0) sections.add('agents');
      if (validation.unmatchedTeams.length > 0) sections.add('teams');
      if (validation.unmatchedContacts.length > 0) sections.add('contacts');
      if (validation.unparsableDateGroups.length > 0) sections.add('dates');
      setExpandedSections(sections);

      setStep('preview');
    } catch (error) {
      setErrors([error instanceof Error ? error.message : t('importDialog.errors.processCsv', { defaultValue: 'Error processing CSV data' })]);
    } finally {
      setIsProcessing(false);
    }
  }, [contents, csv, columnMappings, validateMappings, defaultBoardId, t]);

  // -------------------------------------------------------------------------
  // Resolution handlers
  // -------------------------------------------------------------------------

  const handleClientResolutionChange = useCallback((clientName: string, action: ClientResolutionAction, mappedClientId?: string, clientType?: 'company' | 'individual') => {
    setClientResolutions(prev => prev.map(r => r.originalClientName === clientName ? { ...r, action, mappedClientId, clientType } : r));
  }, []);

  const handleAgentResolutionChange = useCallback((agentName: string, action: TicketAgentResolutionAction, mappedUserId?: string) => {
    setAgentResolutions(prev => prev.map(r => r.originalAgentName === agentName ? { ...r, action, mappedUserId } : r));
  }, []);

  const handleStatusResolutionChange = useCallback((statusName: string, action: TicketStatusResolutionAction, mappedStatusId?: string) => {
    setStatusResolutions(prev => prev.map(r => r.originalStatusName === statusName ? { ...r, action, mappedStatusId } : r));
  }, []);

  const handlePriorityResolutionChange = useCallback((prioName: string, action: PriorityResolutionAction, mappedPriorityId?: string) => {
    setPriorityResolutions(prev => prev.map(r => r.originalPriorityName === prioName ? { ...r, action, mappedPriorityId } : r));
  }, []);

  const handleCategoryResolutionChange = useCallback((catName: string, action: CategoryResolutionAction, mappedCategoryId?: string) => {
    setCategoryResolutions(prev => prev.map(r => r.originalCategoryName === catName ? { ...r, action, mappedCategoryId } : r));
  }, []);

  const handleContactResolutionChange = useCallback((resolutionKey: string, action: ContactResolutionAction, mappedContactId?: string) => {
    setContactResolutions(prev => prev.map(r => r.resolutionKey === resolutionKey ? { ...r, action, mappedContactId } : r));
  }, []);

  const handleTeamResolutionChange = useCallback((teamName: string, action: TeamResolutionAction, mappedTeamId?: string) => {
    setTeamResolutions(prev => prev.map(r => r.originalTeamName === teamName ? { ...r, action, mappedTeamId } : r));
  }, []);

  const handleDateFormatChange = useCallback((patternKey: string, selectedFormat: DateFormatInterpretation) => {
    setDateFormatResolutions(prev => prev.map(r => r.patternKey === patternKey ? { ...r, selectedFormat } : r));
  }, []);

  const toggleSection = useCallback((section: string) => {
    setExpandedSections(prev => {
      const next = new Set(prev);
      if (next.has(section)) next.delete(section); else next.add(section);
      return next;
    });
  }, []);

  // -------------------------------------------------------------------------
  // Import
  // -------------------------------------------------------------------------

  const resetSteps = useCallback(() => {
    setStep('upload');
    setFile(null);
    clearCsv();
    setColumnMappings([]);
    setValidationResults([]);
    setMappedRows([]);
    setReferenceData(null);
    setClientResolutions([]);
    setAgentResolutions([]);
    setStatusResolutions([]);
    setPriorityResolutions([]);
    setCategoryResolutions([]);
    setContactResolutions([]);
    setTeamResolutions([]);
    setDateFormatResolutions([]);
    setErrors([]);
    setImportOptions({ skipInvalidRows: false });
    setImportConfirmed(false);
    setRepeatConfirmed(false);
    setCurrentPage(1);
  }, [clearCsv]);

  const handleImport = useCallback(async () => {
    if (isProcessing || !file || !contents || !referenceData || mappedRows.length === 0) return;

    setIsProcessing(true);
    setErrors([]);

    try {
      const { tickets } = processTicketRows(
        mappedRows,
        referenceData,
        defaultBoardId,
        clientResolutions,
        agentResolutions,
        statusResolutions,
        priorityResolutions,
        categoryResolutions,
        contactResolutions,
        teamResolutions,
        dateFormatResolutions,
        importOptions.skipInvalidRows
      );
      const invalidRows = new Set(validationResults.filter(r => !r.isValid).map(r => r.rowNumber));
      // `mappedRows` holds only the usable rows, so its own numbering differs from the user's file.
      const fileRow = (rowNumber: number) => contents.rowNumbers[rowNumber - 2];
      const { rows, rowNumbers, create } = buildTicketImportFile(
        tickets.filter(ticket => !invalidRows.has(fileRow(ticket.rowNumber))), mappedRows, clientResolutions
      );
      const started = await run.start(
        serializeRecordsImportFile(TICKET_RECORDS_IMPORT_FIELDS, rows, rowNumbers.map(fileRow)), file.name, 'skip', { boardId: defaultBoardId, create }
      );
      // The import has its file now; "Import another file" must not offer this one again.
      if (started) resetSteps();
    } finally {
      setIsProcessing(false);
    }
  }, [isProcessing, file, contents, referenceData, mappedRows, defaultBoardId, clientResolutions, agentResolutions, statusResolutions, priorityResolutions, categoryResolutions, contactResolutions, teamResolutions, dateFormatResolutions, importOptions.skipInvalidRows, validationResults, run, resetSteps]);

  // -------------------------------------------------------------------------
  // Close
  // -------------------------------------------------------------------------

  const handleClose = useCallback(() => {
    if (!isProcessing && !run.upload) onClose();
  }, [isProcessing, run.upload, onClose]);

  // -------------------------------------------------------------------------
  // Computed values
  // -------------------------------------------------------------------------

  const { validCount, invalidCount } = useMemo(() => ({
    validCount: validationResults.filter(r => r.isValid).length,
    invalidCount: validationResults.filter(r => !r.isValid).length,
  }), [validationResults]);

  const totalTickets = importOptions.skipInvalidRows ? validCount : validationResults.length;
  const requiresConfirmation = totalTickets >= LARGE_TICKET_IMPORT_THRESHOLD;

  // (individual hasIncomplete* removed — consolidated into hasIncompleteMappings below)

  // Count how many tickets will be skipped due to client skip resolutions, and how many are left to import
  const { skippedDueToClients, ticketsToSend } = useMemo(() => {
    const skippedClientNames = new Set(
      clientResolutions.filter(r => r.action === 'skip').map(r => r.originalClientName.toLowerCase())
    );
    const isSkipped = (r: ITicketImportValidationResult) =>
      skippedClientNames.has(r.data.client?.trim().toLowerCase() ?? '');
    return {
      skippedDueToClients: validationResults.filter(isSkipped).length,
      ticketsToSend: validationResults.filter(r => r.isValid && !isSkipped(r)).length,
    };
  }, [clientResolutions, validationResults]);

  // Tickets have nothing to recognise a repeated one by, so the import creates them again. Ask first when this looks
  // like the file the user imported last.
  const looksRepeated = Boolean(run.previous && run.previous.created > 0 && run.previous.total === ticketsToSend
    && file && run.previous.fileName.replace(/\.csv$/i, '') === file.name.replace(/\.csv$/i, ''));

  // The import accepts a limited number of new names of each kind, so a wrongly mapped column cannot flood the settings.
  const hasTooManyNewNames = [statusResolutions, priorityResolutions, categoryResolutions].some(resolutions =>
    (resolutions as Array<{ action: string }>).filter(r => r.action === 'create').length > MAX_TICKET_IMPORT_CREATED_NAMES);

  const canProceedWithImport = (!requiresConfirmation || importConfirmed) && (!looksRepeated || repeatConfirmed)
    && !hasTooManyNewNames && ticketsToSend > 0 && !isProcessing;

  // Check if the selected board uses ITIL priorities (disables "Create new" for priorities)
  const isItilBoard = useMemo(() => {
    const board = initialBoards.find(b => b.board_id === defaultBoardId);
    return (board as { priority_type?: string } | undefined)?.priority_type === 'itil';
  }, [initialBoards, defaultBoardId]);

  /**
   * R3/F099: every row of one import goes to the board chosen in step 2 — the dialog drops a
   * `board` column on purpose — so the priority mapping is offered for that board's family, and
   * "Create new" is refused on a board with ITIL priorities (only ITIL seeding may add one).
   * A row that does name its own board is honoured by `validateTicketImportData` and
   * `processTicketRows`, which the API and data-migration paths use; the per-row rule is covered
   * there.
   */
  const importBoardPriorityKind: 'custom' | 'itil' = isItilBoard ? 'itil' : 'custom';
  const mappablePriorities = useMemo(
    () => filterPrioritiesForBoard(referenceData?.priorities ?? [], importBoardPriorityKind),
    [referenceData?.priorities, importBoardPriorityKind]
  );

  // R2: a board with the standard ITIL categories owns exactly its copy of the standard set, so
  // an unmatched category there is mapped or skipped, never created.
  const isItilCategoryBoard = useMemo(() => {
    const board = referenceData?.boards.find(b => b.board_id === defaultBoardId)
      ?? initialBoards.find(b => b.board_id === defaultBoardId);
    return (board as { category_type?: string | null } | undefined)?.category_type === 'itil';
  }, [referenceData?.boards, initialBoards, defaultBoardId]);

  // Board categories for category resolution. A category with no board belongs to no board (R2).
  const boardCategories = useMemo(() => {
    if (!referenceData || !defaultBoardId) return [];
    return referenceData.categoriesByBoard[defaultBoardId] || [];
  }, [referenceData, defaultBoardId]);

  // Board options for dropdown
  const boardOptions = useMemo(() => {
    return initialBoards
      .filter(b => !b.is_inactive && b.board_id)
      .map(b => ({
        value: b.board_id!,
        label: b.is_default
          ? t('importDialog.boardOptionDefault', { defaultValue: '{{board}} (default)', board: b.board_name || t('importDialog.unnamedBoard', { defaultValue: 'Unnamed board' }) })
          : (b.board_name || t('importDialog.unnamedBoard', { defaultValue: 'Unnamed board' })),
      }));
  }, [initialBoards, t]);

  // Available statuses for the selected default board (for status resolution)
  const boardStatuses = useMemo(() => {
    if (!referenceData || !defaultBoardId) return [];
    return referenceData.statusesByBoard[defaultBoardId] || referenceData.statusesByBoard['_global'] || [];
  }, [referenceData, defaultBoardId]);

  // client_id → client_name lookup for annotating contact dropdown
  const clientNameMap = useMemo(() => {
    const map = new Map<string, string>();
    if (referenceData) {
      for (const c of referenceData.clients) map.set(c.client_id, c.client_name);
    }
    return map;
  }, [referenceData]);

  const resolveClientForContact = useCallback((clientName: string): { id: string | null; isCreating: boolean; displayLabel: string } => {
    if (!referenceData) return { id: null, isCreating: false, displayLabel: clientName };
    const directId = referenceData.clientLookup[clientName.toLowerCase().trim()];
    if (directId) return { id: directId, isCreating: false, displayLabel: clientName };

    const resolution = clientResolutions.find(
      r => r.originalClientName.toLowerCase() === clientName.toLowerCase()
    );
    if (resolution?.action === 'map_to_existing' && resolution.mappedClientId) {
      const targetName = clientNameMap.get(resolution.mappedClientId);
      return {
        id: resolution.mappedClientId,
        isCreating: false,
        displayLabel: targetName && targetName.toLowerCase() !== clientName.toLowerCase()
          ? `${clientName} \u2192 ${targetName}`
          : clientName,
      };
    }
    if (resolution?.action === 'create') {
      return { id: null, isCreating: true, displayLabel: `${clientName} (new)` };
    }
    return { id: null, isCreating: false, displayLabel: clientName };
  }, [clientNameMap, clientResolutions, referenceData]);

  // For each unmatched contact/client pair: which client it resolves to and whether that
  // client is being newly created.
  const contactClientContext = useMemo(() => {
    const result = new Map<string, {
      contactKey: string;
      clientDisplayLabel: string;
      resolvedClientId: string | null;
      isCreatingClient: boolean;
    }>();
    unmatchedContacts.forEach(contact => {
      const { id, isCreating, displayLabel } = resolveClientForContact(contact.clientName);
      result.set(contact.resolutionKey, {
        contactKey: contact.contactName.toLowerCase(),
        clientDisplayLabel: displayLabel,
        resolvedClientId: id,
        isCreatingClient: isCreating,
      });
    });
    return result;
  }, [resolveClientForContact, unmatchedContacts]);

  // After client resolutions change, some "unmatched" contacts may now be matched
  // (e.g. user maps unmatched client → existing client that already has the contact).
  // Filter those out so the user isn't asked to resolve already-matched contacts.
  const effectiveUnmatchedContacts = useMemo(() => {
    if (!referenceData || !contactClientContext.size) return unmatchedContacts;
    return unmatchedContacts.filter(contact => {
      const ctx = contactClientContext.get(contact.resolutionKey);
      if (!ctx || !ctx.resolvedClientId) return true;
      if (ctx.isCreatingClient) return true;
      return !referenceData.contactLookupByClient[ctx.resolvedClientId]?.[ctx.contactKey] &&
        !referenceData.contactLookupByClient['_unassigned']?.[ctx.contactKey];
    });
  }, [unmatchedContacts, contactClientContext, referenceData]);

  const effectiveUnmatchedContactInfo = useMemo(() => {
    const effectiveSet = new Set(effectiveUnmatchedContacts.map(contact => contact.resolutionKey));
    return unmatchedContactInfo.filter(info => effectiveSet.has(info.resolutionKey));
  }, [effectiveUnmatchedContacts, unmatchedContactInfo]);

  // -------------------------------------------------------------------------
  // Step navigation
  // -------------------------------------------------------------------------

  const hasAnyUnmatched = useMemo(() => {
    return unmatchedClients.length > 0 || unmatchedPriorities.length > 0 ||
      unmatchedStatuses.length > 0 || unmatchedCategories.length > 0 ||
      unmatchedAgents.length > 0 || unmatchedTeams.length > 0 || effectiveUnmatchedContacts.length > 0 ||
      unparsableDateGroups.length > 0;
  }, [unmatchedClients, unmatchedPriorities, unmatchedStatuses, unmatchedCategories, unmatchedAgents, unmatchedTeams, effectiveUnmatchedContacts, unparsableDateGroups]);

  const handleProceedFromPreview = useCallback(() => {
    if (hasAnyUnmatched) {
      setStep('resolve_data');
    } else {
      handleImport();
    }
  }, [hasAnyUnmatched, handleImport]);

  // Next step label for preview
  const nextStepLabel = useMemo(() => {
    if (hasAnyUnmatched) return t('importDialog.resolveUnmatchedData', { defaultValue: 'Resolve unmatched data' });
    return t('importDialog.importTickets', { defaultValue: 'Import {{count}} tickets', count: totalTickets });
  }, [hasAnyUnmatched, totalTickets, t]);

  // Check for incomplete mappings across all resolution types
  const hasIncompleteMappings = useMemo(() => {
    const effectiveContactKeys = new Set(effectiveUnmatchedContacts.map(contact => contact.resolutionKey));
    return clientResolutions.some(r => r.action === 'map_to_existing' && !r.mappedClientId) ||
      agentResolutions.some(r => r.action === 'map_to_existing' && !r.mappedUserId) ||
      statusResolutions.some(r => r.action === 'map_to_existing' && !r.mappedStatusId) ||
      priorityResolutions.some(r => r.action === 'map_to_existing' && !r.mappedPriorityId) ||
      categoryResolutions.some(r => r.action === 'map_to_existing' && !r.mappedCategoryId) ||
      contactResolutions.some(r => effectiveContactKeys.has(r.resolutionKey) && r.action === 'map_to_existing' && !r.mappedContactId) ||
      teamResolutions.some(r => r.action === 'map_to_existing' && !r.mappedTeamId);
  }, [clientResolutions, agentResolutions, statusResolutions, priorityResolutions, categoryResolutions, contactResolutions, effectiveUnmatchedContacts, teamResolutions]);

  // Total unmatched count for the resolve step header
  const totalUnmatchedCount = unmatchedClients.length + unmatchedPriorities.length +
    unmatchedStatuses.length + unmatchedCategories.length + unmatchedAgents.length +
    unmatchedTeams.length + effectiveUnmatchedContacts.length + unparsableDateGroups.length;

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  const canCreate = referenceData?.canCreate;
  const createNotPermittedBadge = (
    <Badge variant="warning" size="sm">{t('importDialog.resolve.createNotPermitted', { defaultValue: 'No permission to create' })}</Badge>
  );

  const repeatConfirmation = looksRepeated && (
    <Alert variant="warning" className="mt-block">
      <AlertDescription>
        <label className="flex items-start gap-toolbar cursor-pointer">
          <Checkbox
            id="ticket-import-repeat-confirm"
            checked={repeatConfirmed}
            onChange={(e) => setRepeatConfirmed(e.target.checked)}
            className="mt-title"
          />
          <div>
            <span className="font-medium">
              {t('importDialog.repeatedFile.title', { defaultValue: 'This looks like the file you imported last' })}
            </span>
            <p className="text-sm mt-fact">
              {t('importDialog.repeatedFile.help', { defaultValue: 'It has the same name and the same number of tickets. I understand that every ticket will be created again.' })}
            </p>
          </div>
        </label>
      </AlertDescription>
    </Alert>
  );

  const footer = (() => {
    if (run.shown) return <RecordsImportFooter idPrefix="tickets" run={run} onClose={handleClose} />;
    if (step === 'board_selection') {
      return (
        <div className="flex justify-end space-x-toolbar">
          <Button
            id="board-back-btn"
            variant="outline"
            onClick={() => setStep('upload')}
          >
            {t('importDialog.actions.back', { defaultValue: 'Back' })}
          </Button>
          <Button
            id="board-next-btn"
            onClick={handleBoardNext}
            disabled={!defaultBoardId}
          >
            {t('importDialog.actions.next', { defaultValue: 'Next' })}
          </Button>
        </div>
      );
    }
    if (step === 'mapping' && contents) {
      return (
        <div className="flex justify-end space-x-toolbar">
          <Button
            id="mapping-back-btn"
            variant="outline"
            onClick={() => setStep('board_selection')}
            disabled={isProcessing}
          >
            {t('importDialog.actions.back', { defaultValue: 'Back' })}
          </Button>
          <Button id="mapping-preview-btn" onClick={handlePreview} disabled={isProcessing || contents.rows.length === 0}>
            {isProcessing
              ? t('importDialog.actions.processing', { defaultValue: 'Processing...' })
              : t('importDialog.actions.preview', { defaultValue: 'Preview' })}
          </Button>
        </div>
      );
    }
    if (step === 'preview' && validationResults.length > 0) {
      return (
        <div className="flex justify-end space-x-toolbar">
          <Button
            id="preview-back-btn"
            variant="outline"
            onClick={() => setStep('mapping')}
          >
            {t('importDialog.actions.back', { defaultValue: 'Back' })}
          </Button>
          <Button
            id="preview-next-btn"
            onClick={handleProceedFromPreview}
            disabled={
              (invalidCount > 0 && !importOptions.skipInvalidRows) ||
              (!hasAnyUnmatched && !canProceedWithImport)
            }
          >
            {nextStepLabel}
          </Button>
        </div>
      );
    }
    if (step === 'resolve_data') {
      return (
        <div className="flex justify-end space-x-toolbar">
          <Button id="resolve-back-btn" variant="outline" onClick={() => setStep('preview')}>{t('importDialog.actions.back', { defaultValue: 'Back' })}</Button>
          <Button id="resolve-import-btn" onClick={handleImport} disabled={hasIncompleteMappings || !canProceedWithImport}>
            {t('importDialog.actions.import', { defaultValue: 'Import tickets' })}
          </Button>
        </div>
      );
    }
    return null;
  })();

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={t('importDialog.title', { defaultValue: 'Import tickets' })}
      className="max-w-5xl"
      disableFocusTrap
      footer={footer}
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
          <RecordsImportProgress
            idPrefix="tickets"
            run={run}
            name={{ label: t('fields.title', { defaultValue: 'Title' }), field: 'title' }}
            detail={{ label: t('fields.client', { defaultValue: 'Client' }), field: 'client' }}
          />
        )}

        {/* ============================================================= */}
        {/* Step 1: Upload                                                 */}
        {/* ============================================================= */}
        {!run.shown && step === 'upload' && (
          <div className="text-center p-empty border-2 border-dashed border-gray-300 dark:border-[rgb(var(--color-border-200))] rounded-lg">
            <Upload className="mx-auto h-12 w-12 text-gray-400 dark:text-[rgb(var(--color-text-500))]" />
            <p className="mt-head text-sm text-gray-600 dark:text-[rgb(var(--color-text-400))]">
              {t('importDialog.upload.prompt', { defaultValue: 'Upload a CSV file with ticket data' })}
            </p>
            <p className="mt-fact text-xs text-gray-500 dark:text-[rgb(var(--color-text-500))]">
              <strong>{t('importDialog.upload.requiredLabel', { defaultValue: 'Required:' })}</strong> title, client<br />
              <strong>{t('importDialog.upload.optionalLabel', { defaultValue: 'Optional:' })}</strong> description, status, priority, category, contact, assigned_to, assigned_team, due_date, entered_at, closed_at, is_closed, tags<br />
              <strong>{t('importDialog.upload.tipLabel', { defaultValue: 'Tip:' })}</strong> {t('importDialog.upload.tip', { defaultValue: 'Column names from other PSAs (ConnectWise, Autotask, HaloPSA, Zendesk, Freshdesk) are auto-detected' })}
            </p>
            <div className="mt-block space-y-field">
              <Input
                id="ticket-csv-upload"
                type="file"
                accept=".csv"
                onChange={handleFileUpload}
                disabled={isProcessing || !run.ready}
              />
              <Button
                id="download-ticket-template-btn"
                variant="outline"
                onClick={async () => {
                  const template = await generateTicketCSVTemplate();
                  const blob = new Blob([template], { type: 'text/csv;charset=utf-8;' });
                  const link = document.createElement('a');
                  const url = URL.createObjectURL(blob);
                  link.setAttribute('href', url);
                  link.setAttribute('download', 'ticket_import_template.csv');
                  link.style.visibility = 'hidden';
                  document.body.appendChild(link);
                  link.click();
                  document.body.removeChild(link);
                  URL.revokeObjectURL(url);
                }}
                className="w-full"
              >
                <Download className="h-4 w-4" />
                {t('importDialog.actions.downloadTemplate', { defaultValue: 'Download CSV template' })}
              </Button>
              <PreviousRecordsImportButton idPrefix="tickets" run={run} />
            </div>
          </div>
        )}

        {/* ============================================================= */}
        {/* Step 2: Board Selection                                        */}
        {/* ============================================================= */}
        {!run.shown && step === 'board_selection' && (
          <div>
            <h3 className="text-lg font-medium mb-title text-gray-900 dark:text-[rgb(var(--color-text-100))]">
              {t('importDialog.board.heading', { defaultValue: 'Select board' })}
            </h3>
            <p className="text-sm text-gray-600 dark:text-[rgb(var(--color-text-400))] mb-block">
              {t('importDialog.board.description', { defaultValue: 'All tickets will be imported to this board. Statuses and categories are board-specific, so this determines which are available.' })}
            </p>

            <div className="mb-block">
              <CustomSelect
                options={boardOptions}
                value={defaultBoardId}
                onValueChange={(value) => setDefaultBoardId(value)}
                placeholder={t('importDialog.board.placeholder', { defaultValue: 'Select a board...' })}
              />
            </div>

          </div>
        )}

        {/* ============================================================= */}
        {/* Step 3: Column Mapping                                         */}
        {/* ============================================================= */}
        {!run.shown && step === 'mapping' && contents && (
          <div>
            <h3 className="text-lg font-medium mb-title text-gray-900 dark:text-[rgb(var(--color-text-100))]">
              {t('importDialog.mapping.heading', { defaultValue: 'Map ticket fields to CSV columns' })}
            </h3>
            <p className="text-sm text-gray-600 dark:text-[rgb(var(--color-text-400))] mb-block">
              {t('importDialog.mapping.description', { defaultValue: 'Select which CSV column contains the data for each field. Fields marked with * are required.' })}
            </p>
            <CsvFileFormatControls
              id="tickets-import"
              format={contents.format}
              detected={contents.detected}
              onChange={handleFormatChange}
              sampleRows={contents.rows}
              disabled={isProcessing}
            />
            <CsvUnevenRowsNotice
              id="tickets-import"
              rows={contents.unevenRows}
              hasUsableRows={contents.rows.length > 0}
              textOf={csv.unevenRowText}
            />
            <div className="max-h-[60vh] overflow-y-auto pr-toolbar">
              <div className="mb-head flex items-center gap-block text-sm font-semibold text-gray-700 dark:text-[rgb(var(--color-text-200))]">
                <span className="w-1/3">{t('importDialog.mapping.fieldColumn', { defaultValue: 'Field' })}</span>
                <span className="w-2/3">{t('importDialog.mapping.csvColumn', { defaultValue: 'Select CSV column' })}</span>
              </div>
              <div className="border-t dark:border-[rgb(var(--color-border-200))] pt-field space-y-block">
                {Object.entries(TICKET_IMPORT_FIELDS).filter(([fieldKey]) => fieldKey !== 'board' && fieldKey !== 'subcategory').map(([fieldKey, { required }]) => {
                  const { labelKey, fallback } = FIELD_LABELS[fieldKey as MappableTicketField];
                  const label = `${t(labelKey, { defaultValue: fallback })}${required ? ' *' : ''}`;
                  const currentMapping = columnMappings.find(m => m.ticketField === fieldKey);
                  const csvHeader = currentMapping?.csvHeader || 'unassigned';

                  // Get already mapped CSV headers (excluding current field)
                  const mappedHeaders = columnMappings
                    .filter(m => m.ticketField && m.ticketField !== fieldKey)
                    .map(m => m.csvHeader);

                  const isUnmapped = csvHeader === 'unassigned';
                  return (
                    <div key={fieldKey} className={`flex items-center gap-block p-inset rounded-md ${isUnmapped && required ? 'bg-destructive/5 ring-1 ring-destructive/20' : ''}`}>
                      <span className={`w-1/3 text-sm font-medium flex items-center gap-toolbar ${isUnmapped && required ? 'text-destructive' : 'text-gray-900 dark:text-[rgb(var(--color-text-100))]'}`}>
                        {isUnmapped && required && <AlertTriangle className="h-3.5 w-3.5 shrink-0" />}
                        {!isUnmapped && <Check className="h-3.5 w-3.5 text-[rgb(var(--badge-success-text))] shrink-0" />}
                        {label}
                      </span>
                      <span className="text-gray-400 dark:text-[rgb(var(--color-text-500))]">&#8592;</span>
                      <CustomSelect
                        options={[
                          { value: 'unassigned', label: t('importDialog.mapping.notMapped', { defaultValue: 'Not mapped' }) },
                          ...contents.headers
                            .filter(header => !mappedHeaders.includes(header))
                            .map(header => ({
                              value: header,
                              label: header,
                            })),
                        ]}
                        value={csvHeader}
                        onValueChange={(value) => {
                          setColumnMappings(prev =>
                            prev.map((m): ICSVTicketColumnMapping => {
                              if (currentMapping && m.csvHeader === currentMapping.csvHeader) {
                                return { ...m, ticketField: null };
                              }
                              if (value !== 'unassigned' && m.csvHeader === value) {
                                return { ...m, ticketField: fieldKey as MappableTicketField };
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
                  <strong>{t('importDialog.rowLimitExceeded', 'Row limit exceeded:')}</strong>{' '}
                  {t('importDialog.rowLimitDescription', 'Your CSV has {{original}} rows, but only the first {{kept}} rows will be imported. Please split your file into smaller batches for the remaining rows.', {
                    original: formatNumber(rowsTruncated.original),
                    kept: formatNumber(rowsTruncated.kept),
                  })}
                </AlertDescription>
              </Alert>
            )}

          </div>
        )}

        {/* ============================================================= */}
        {/* Step 4: Preview & Validation                                   */}
        {/* ============================================================= */}
        {!run.shown && step === 'preview' && validationResults.length > 0 && (
          <div>
            <h3 className="text-lg font-medium mb-head text-gray-900 dark:text-[rgb(var(--color-text-100))]">
              {t('importDialog.preview.heading', { defaultValue: 'Preview import' })}
            </h3>
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                <strong>{t('importDialog.preview.totalRows', { defaultValue: 'Total rows:' })}</strong> {validationResults.length} |
                <strong className="ml-toolbar">{t('importDialog.preview.valid', { defaultValue: 'Valid:' })}</strong> {validCount} |
                <strong className="ml-toolbar">{t('importDialog.preview.invalid', { defaultValue: 'Invalid:' })}</strong> {invalidCount}
              </AlertDescription>
            </Alert>

            {/* Import Options */}
            {invalidCount > 0 && (
              <div className="mb-block">
                <div className="flex items-center justify-between py-list-row border-b dark:border-[rgb(var(--color-border-200))]">
                  <div>
                    <div className="text-gray-900 dark:text-[rgb(var(--color-text-100))] font-medium">{t('importDialog.preview.skipInvalidRows', { defaultValue: 'Skip invalid rows' })}</div>
                    <div className="text-sm text-gray-500 dark:text-[rgb(var(--color-text-500))]">{t('importDialog.preview.skipInvalidRowsHelp', { defaultValue: 'Continue import even if some rows have validation errors' })}</div>
                  </div>
                  <div className="flex items-center gap-toolbar">
                    <span className="text-sm text-gray-700 dark:text-[rgb(var(--color-text-300))]">
                      {importOptions.skipInvalidRows ? t('importDialog.preview.yes', { defaultValue: 'Yes' }) : t('importDialog.preview.no', { defaultValue: 'No' })}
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
              </div>
            )}

            {/* Validation Results Table */}
            <div className="max-h-64 overflow-x-auto overflow-y-auto">
              <DataTable
                key={`${currentPage}-${pageSize}`}
                id="ticket-import-preview-table"
                pagination={true}
                currentPage={currentPage}
                onPageChange={setCurrentPage}
                pageSize={pageSize}
                onItemsPerPageChange={(newSize) => { setPageSize(newSize); setCurrentPage(1); }}
                data={validationResults.map((result) => ({
                  status: result.isValid,
                  rowNumber: result.rowNumber,
                  title: result.data.title,
                  client: result.data.client,
                  priority: result.data.priority,
                  errors: result.errors,
                  warnings: result.warnings,
                }))}
                columns={[
                  {
                    title: '',
                    dataIndex: 'status',
                    kind: 'status',
                    keep: 1,
                    render: (value: boolean) =>
                      value ? (
                        <div className="flex justify-center">
                          <Tooltip content={t('importDialog.preview.rowValid', { defaultValue: 'Valid' })}>
                            <Check className="h-4 w-4 text-[rgb(var(--badge-success-text))] cursor-help" />
                          </Tooltip>
                        </div>
                      ) : (
                        <div className="flex justify-center">
                          <Tooltip content={t('importDialog.preview.rowHasErrors', { defaultValue: 'Has errors' })}>
                            <AlertTriangle className="h-4 w-4 text-destructive cursor-help" />
                          </Tooltip>
                        </div>
                      ),
                  },
                  { title: t('importDialog.preview.columns.row', { defaultValue: 'Row' }), dataIndex: 'rowNumber', kind: 'number', keep: 4 },
                  { title: t('fields.title', { defaultValue: 'Title' }), dataIndex: 'title', kind: 'name', keep: 'always' },
                  { title: t('fields.client', { defaultValue: 'Client' }), dataIndex: 'client', kind: 'text', keep: 3 },
                  {
                    title: t('importDialog.preview.columns.issues', { defaultValue: 'Issues' }),
                    dataIndex: 'issues',
                    kind: 'longText',
                    keep: 2,
                    render: (_value: unknown, record: Record<string, unknown>) => {
                      const recordErrors = (record.errors || []) as string[];
                      const recordWarnings = (record.warnings || []) as string[];
                      if (recordErrors.length === 0 && recordWarnings.length === 0) {
                        return <span className="text-gray-400">-</span>;
                      }
                      return (
                        <div className="whitespace-normal break-words text-sm space-y-fact min-w-0">
                          {recordErrors.length > 0 && (
                            <div className="text-destructive">
                              {recordErrors.map((error: string, i: number) => (
                                <div key={`e-${i}`} className="break-words">&#8226; {error}</div>
                              ))}
                            </div>
                          )}
                          {recordWarnings.length > 0 && (
                            <div className="text-gray-500 dark:text-[rgb(var(--color-text-500))]">
                              {recordWarnings.map((warning: string, i: number) => (
                                <div key={`w-${i}`} className="break-words">&#8226; {warning}</div>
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

            {/* Unmatched data alert */}
            {hasAnyUnmatched && (
              <Alert variant="info" className="mt-block">
                <AlertDescription>
                  <strong>{t('importDialog.preview.unmatchedCount', { defaultValue: '{{count}} value(s)', count: totalUnmatchedCount })}</strong> {t('importDialog.preview.unmatchedIntro', { defaultValue: "from your CSV don't match existing data" })}
                  ({[
                    unmatchedClients.length > 0 && t('importDialog.unmatchedClients', { defaultValue: '{{count}} clients', count: unmatchedClients.length }),
                    unmatchedPriorities.length > 0 && t('importDialog.unmatchedPriorities', { defaultValue: '{{count}} priorities', count: unmatchedPriorities.length }),
                    unmatchedStatuses.length > 0 && t('importDialog.unmatchedStatuses', { defaultValue: '{{count}} statuses', count: unmatchedStatuses.length }),
                    unmatchedCategories.length > 0 && t('importDialog.unmatchedCategories', { defaultValue: '{{count}} categories', count: unmatchedCategories.length }),
                    unmatchedAgents.length > 0 && t('importDialog.unmatchedAgents', { defaultValue: '{{count}} agents', count: unmatchedAgents.length }),
                    unmatchedTeams.length > 0 && t('importDialog.unmatchedTeams', { defaultValue: '{{count}} teams', count: unmatchedTeams.length }),
                    effectiveUnmatchedContacts.length > 0 && t('importDialog.unmatchedContacts', { defaultValue: '{{count}} contacts', count: effectiveUnmatchedContacts.length }),
                    unparsableDateGroups.length > 0 && t('importDialog.unmatchedDateFormats', { defaultValue: '{{count}} date formats', count: unparsableDateGroups.length }),
                  ].filter(Boolean).join(', ')}).
                  {' '}{t('importDialog.preview.unmatchedNextStep', { defaultValue: "You'll resolve these in the next step." })}
                </AlertDescription>
              </Alert>
            )}


            {invalidCount > 0 && !importOptions.skipInvalidRows && (
              <Alert variant="destructive" className="mt-block">
                <AlertDescription>
                  <strong>{t('importDialog.preview.invalidRowCount', { defaultValue: '{{count}} row(s)', count: invalidCount })}</strong>{' '}
                  {t('importDialog.preview.invalidRowsHelp', { defaultValue: 'have validation errors. Enable "Skip invalid rows" to proceed, or go back and fix your CSV.' })}
                </AlertDescription>
              </Alert>
            )}

            {/* Large import confirmation (only when going directly to import) */}
            {!hasAnyUnmatched && requiresConfirmation && (
              <Alert variant="warning" className="mt-block">
                <AlertDescription>
                  <label className="flex items-start gap-toolbar cursor-pointer">
                    <Checkbox
                      id="ticket-import-large-confirm"
                      checked={importConfirmed}
                      onChange={(e) => setImportConfirmed(e.target.checked)}
                      className="mt-title"
                    />
                    <div>
                      <span className="font-medium">
                        {t('importDialog.confirmLargeImport', { defaultValue: 'Confirm large import ({{count}} tickets)', count: totalTickets })}
                      </span>
                      <p className="text-sm mt-fact">
                        {t('importDialog.confirmLargeImportHelp', { defaultValue: 'I understand this will create {{count}} ticket(s). This may take a while.', count: totalTickets })}
                      </p>
                    </div>
                  </label>
                </AlertDescription>
              </Alert>
            )}
            {!hasAnyUnmatched && repeatConfirmation}

          </div>
        )}

        {/* ============================================================= */}
        {/* Step 5: Consolidated Resolve Data                              */}
        {/* ============================================================= */}
        {!run.shown && step === 'resolve_data' && (
          <div>
            <h3 className="text-lg font-medium mb-title text-gray-900 dark:text-[rgb(var(--color-text-100))]">
              {t('importDialog.resolveUnmatchedData', { defaultValue: 'Resolve unmatched data' })}
            </h3>
            <p className="text-sm text-gray-600 dark:text-[rgb(var(--color-text-400))] mb-block">
              {t('importDialog.unmatchedValuesIntro', { defaultValue: "{{count}} values from your CSV couldn't be automatically matched.", count: totalUnmatchedCount })}
              {' '}{t('importDialog.resolve.chooseHandling', { defaultValue: 'Choose how to handle each one below.' })}
            </p>

            <div className="space-y-block max-h-[60vh] overflow-y-auto pr-toolbar">
              {/* --- Clients Section --- */}
              {unmatchedClients.length > 0 && (
                <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                  <button type="button" onClick={() => toggleSection('clients')} className="w-full flex items-center justify-between px-tile-x py-tile-y hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]">
                    <span className="font-medium text-gray-900 dark:text-[rgb(var(--color-text-100))]">{t('importDialog.resolve.sections.clients', { defaultValue: 'Clients ({{count}} unmatched)', count: unmatchedClients.length })}</span>
                    <span className="flex items-center gap-toolbar">
                      {!canCreate?.clients && createNotPermittedBadge}
                      <Badge variant="error" size="sm">{t('importDialog.resolve.required', { defaultValue: 'Required' })}</Badge>
                      <ChevronDown className={`h-4 w-4 text-[rgb(var(--color-text-400))] transition-transform ${expandedSections.has('clients') ? '' : '-rotate-90'}`} />
                    </span>
                  </button>
                  {expandedSections.has('clients') && (
                    <div className="px-tile-x pb-field space-y-block border-t dark:border-[rgb(var(--color-border-200))]">
                      {unmatchedClientInfo.map(info => {
                        const res = clientResolutions.find(r => r.originalClientName.toLowerCase() === info.name.toLowerCase());
                        if (!res) return null;
                        return (
                          <div key={info.name} className="pt-block space-y-label">
                            <div><span className="font-medium text-sm">&quot;{info.name}&quot;</span> <span className="text-xs text-gray-500">{t('importDialog.ticketCount', { defaultValue: '({{count}} tickets)', count: info.ticketCount })}</span></div>
                            <RadioGroup
                              name={`client-${info.name}`}
                              value={res.action}
                              onChange={(value) => handleClientResolutionChange(info.name, value as ClientResolutionAction)}
                              orientation="horizontal"
                              size="sm"
                              options={[
                                ...(canCreate?.clients ? [{ value: 'create', label: t('importDialog.resolve.createNew', { defaultValue: 'Create new' }) }] : []),
                                { value: 'map_to_existing', label: t('importDialog.resolve.mapToExisting', { defaultValue: 'Map to existing' }) },
                                { value: 'skip', label: t('importDialog.skipDropped', { defaultValue: 'Skip ({{count}} tickets dropped)', count: info.ticketCount }) },
                              ]}
                            />
                            {res.action === 'create' && (
                              <div className="ml-toolbar w-fit">
                                <CustomSelect options={[{ value: 'company', label: t('importDialog.resolve.clientTypeCompany', { defaultValue: 'Company' }) }, { value: 'individual', label: t('importDialog.resolve.clientTypeIndividual', { defaultValue: 'Individual' }) }]} value={res.clientType || 'company'} onValueChange={(v) => handleClientResolutionChange(info.name, 'create', undefined, v as 'company' | 'individual')} placeholder={t('importDialog.resolve.clientTypePlaceholder', { defaultValue: 'Client type' })} />
                              </div>
                            )}
                            {res.action === 'map_to_existing' && (
                              <div className="ml-toolbar w-fit">
                                <ClientPicker id={`client-res-${info.name}`} searchClients={searchClientsForPicker} onSelect={(id) => handleClientResolutionChange(info.name, 'map_to_existing', id || undefined)} selectedClientId={res.mappedClientId || null} filterState="active" onFilterStateChange={() => {}} clientTypeFilter="all" onClientTypeFilterChange={() => {}} placeholder={t('importDialog.resolve.selectClient', { defaultValue: 'Select client...' })} fitContent />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* --- Priorities Section --- */}
              {unmatchedPriorities.length > 0 && (
                <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                  <button type="button" onClick={() => toggleSection('priorities')} className="w-full flex items-center justify-between px-tile-x py-tile-y hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]">
                    <span className="font-medium text-gray-900 dark:text-[rgb(var(--color-text-100))]">{t('importDialog.resolve.sections.priorities', { defaultValue: 'Priorities ({{count}} unmatched)', count: unmatchedPriorities.length })}</span>
                    <span className="flex items-center gap-toolbar">
                      {isItilBoard && <Badge variant="warning" size="sm">{t('importDialog.resolve.itilCreateDisabled', { defaultValue: 'ITIL board — create disabled' })}</Badge>}
                      {!isItilBoard && !canCreate?.priorities && createNotPermittedBadge}
                      <ChevronDown className={`h-4 w-4 text-[rgb(var(--color-text-400))] transition-transform ${expandedSections.has('priorities') ? '' : '-rotate-90'}`} />
                    </span>
                  </button>
                  {expandedSections.has('priorities') && (
                    <div className="px-tile-x pb-field space-y-block border-t dark:border-[rgb(var(--color-border-200))]">
                      {unmatchedPriorityInfo.map(info => {
                        const res = priorityResolutions.find(r => r.originalPriorityName.toLowerCase() === info.name.toLowerCase());
                        if (!res) return null;
                        const createRefused = importBoardPriorityKind === 'itil' || !canCreate?.priorities;
                        return (
                          <div key={info.name} className="pt-block space-y-label">
                            <div><span className="font-medium text-sm">&quot;{info.name}&quot;</span> <span className="text-xs text-gray-500">{t('importDialog.ticketCount', { defaultValue: '({{count}} tickets)', count: info.ticketCount })}</span></div>
                            <RadioGroup
                              name={`prio-${info.name}`}
                              value={res.action}
                              onChange={(value) => handlePriorityResolutionChange(info.name, value as PriorityResolutionAction)}
                              orientation="horizontal"
                              size="sm"
                              options={[
                                ...(!createRefused ? [{ value: 'create', label: t('importDialog.resolve.createNew', { defaultValue: 'Create new' }) }] : []),
                                { value: 'map_to_existing', label: t('importDialog.resolve.mapToExisting', { defaultValue: 'Map to existing' }) },
                                { value: 'use_default', label: t('importDialog.resolve.useDefault', { defaultValue: 'Use default' }) },
                              ]}
                            />
                            {res.action === 'map_to_existing' && referenceData && (
                              <div className="ml-toolbar w-fit"><CustomSelect id={`import-priority-map-${info.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`} options={mappablePriorities.map(p => ({ value: p.priority_id, label: p.priority_name }))} value={res.mappedPriorityId || ''} onValueChange={(v) => handlePriorityResolutionChange(info.name, 'map_to_existing', v)} placeholder={t('importDialog.resolve.selectPriority', { defaultValue: 'Select priority...' })} /></div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* --- Statuses Section --- */}
              {unmatchedStatuses.length > 0 && (
                <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                  <button type="button" onClick={() => toggleSection('statuses')} className="w-full flex items-center justify-between px-tile-x py-tile-y hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]">
                    <span className="font-medium text-gray-900 dark:text-[rgb(var(--color-text-100))]">{t('importDialog.resolve.sections.statuses', { defaultValue: 'Statuses ({{count}} unmatched)', count: unmatchedStatuses.length })}</span>
                    <span className="flex items-center gap-toolbar">
                      {!canCreate?.ticketSettings && createNotPermittedBadge}
                      <ChevronDown className={`h-4 w-4 text-[rgb(var(--color-text-400))] transition-transform ${expandedSections.has('statuses') ? '' : '-rotate-90'}`} />
                    </span>
                  </button>
                  {expandedSections.has('statuses') && (
                    <div className="px-tile-x pb-field space-y-block border-t dark:border-[rgb(var(--color-border-200))]">
                      {unmatchedStatusInfo.map(info => {
                        const res = statusResolutions.find(r => r.originalStatusName.toLowerCase() === info.name.toLowerCase());
                        if (!res) return null;
                        return (
                          <div key={info.name} className="pt-block space-y-label">
                            <div><span className="font-medium text-sm">&quot;{info.name}&quot;</span> <span className="text-xs text-gray-500">{t('importDialog.ticketCount', { defaultValue: '({{count}} tickets)', count: info.ticketCount })}</span></div>
                            <RadioGroup
                              name={`status-${info.name}`}
                              value={res.action}
                              onChange={(value) => handleStatusResolutionChange(info.name, value as TicketStatusResolutionAction)}
                              orientation="horizontal"
                              size="sm"
                              options={[
                                ...(canCreate?.ticketSettings ? [{ value: 'create', label: t('importDialog.resolve.createNew', { defaultValue: 'Create new' }) }] : []),
                                { value: 'map_to_existing', label: t('importDialog.resolve.mapToExisting', { defaultValue: 'Map to existing' }) },
                                { value: 'use_default', label: t('importDialog.resolve.useBoardDefault', { defaultValue: 'Use board default' }) },
                              ]}
                            />
                            {res.action === 'map_to_existing' && (
                              <div className="ml-toolbar w-fit"><CustomSelect options={boardStatuses.map(s => ({ value: s.status_id, label: s.name + (s.is_closed ? ' (closed)' : '') }))} value={res.mappedStatusId || ''} onValueChange={(v) => handleStatusResolutionChange(info.name, 'map_to_existing', v)} placeholder={t('importDialog.resolve.selectStatus', { defaultValue: 'Select status...' })} /></div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* --- Categories Section --- */}
              {unmatchedCategories.length > 0 && (
                <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                  <button type="button" onClick={() => toggleSection('categories')} className="w-full flex items-center justify-between px-tile-x py-tile-y hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]">
                    <span className="font-medium text-gray-900 dark:text-[rgb(var(--color-text-100))]">
                      {t('importDialog.resolve.sections.categories', { defaultValue: 'Categories ({{count}} unmatched)', count: unmatchedCategories.length })}
                      {isItilCategoryBoard && <Badge variant="warning" size="sm" className="ml-toolbar">{t('importDialog.resolve.itilCategoryCreateDisabled', { defaultValue: 'ITIL board — create disabled' })}</Badge>}
                    </span>
                    <span className="flex items-center gap-toolbar">
                      {!isItilCategoryBoard && !canCreate?.ticketSettings && createNotPermittedBadge}
                      <ChevronDown className={`h-4 w-4 text-[rgb(var(--color-text-400))] transition-transform ${expandedSections.has('categories') ? '' : '-rotate-90'}`} />
                    </span>
                  </button>
                  {expandedSections.has('categories') && (
                    <div className="px-tile-x pb-field space-y-block border-t dark:border-[rgb(var(--color-border-200))]">
                      {unmatchedCategoryInfo.map(info => {
                        const res = categoryResolutions.find(r => r.originalCategoryName.toLowerCase() === info.name.toLowerCase());
                        if (!res) return null;
                        return (
                          <div key={info.name} className="pt-block space-y-label">
                            <div><span className="font-medium text-sm">&quot;{info.name}&quot;</span> <span className="text-xs text-gray-500">{t('importDialog.ticketCount', { defaultValue: '({{count}} tickets)', count: info.ticketCount })}</span></div>
                            <RadioGroup
                              name={`cat-${info.name}`}
                              value={res.action}
                              onChange={(value) => handleCategoryResolutionChange(info.name, value as CategoryResolutionAction)}
                              orientation="horizontal"
                              size="sm"
                              options={[
                                ...(!isItilCategoryBoard && canCreate?.ticketSettings ? [{ value: 'create', label: t('importDialog.resolve.createNew', { defaultValue: 'Create new' }) }] : []),
                                { value: 'map_to_existing', label: t('importDialog.resolve.mapToExisting', { defaultValue: 'Map to existing' }) },
                                { value: 'skip', label: t('importDialog.resolve.skipUncategorized', { defaultValue: 'Skip (leave uncategorized)' }) },
                              ]}
                            />
                            {res.action === 'map_to_existing' && (
                              <div className="ml-toolbar w-fit"><CustomSelect options={boardCategories.filter(c => !c.parent_category).map(c => ({ value: c.category_id, label: c.category_name }))} value={res.mappedCategoryId || ''} onValueChange={(v) => handleCategoryResolutionChange(info.name, 'map_to_existing', v)} placeholder={t('importDialog.resolve.selectCategory', { defaultValue: 'Select category...' })} /></div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* --- Agents Section --- */}
              {unmatchedAgents.length > 0 && (
                <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                  <button type="button" onClick={() => toggleSection('agents')} className="w-full flex items-center justify-between px-tile-x py-tile-y hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]">
                    <span className="font-medium text-gray-900 dark:text-[rgb(var(--color-text-100))]">{t('importDialog.resolve.sections.agents', { defaultValue: 'Agents ({{count}} unmatched)', count: unmatchedAgents.length })}</span>
                    <ChevronDown className={`h-4 w-4 text-[rgb(var(--color-text-400))] transition-transform ${expandedSections.has('agents') ? '' : '-rotate-90'}`} />
                  </button>
                  {expandedSections.has('agents') && (
                    <div className="px-tile-x pb-field space-y-block border-t dark:border-[rgb(var(--color-border-200))]">
                      {unmatchedAgentInfo.map(info => {
                        const res = agentResolutions.find(r => r.originalAgentName.toLowerCase() === info.name.toLowerCase());
                        if (!res) return null;
                        return (
                          <div key={info.name} className="pt-block space-y-label">
                            <div><span className="font-medium text-sm">&quot;{info.name}&quot;</span> <span className="text-xs text-gray-500">{t('importDialog.ticketCount', { defaultValue: '({{count}} tickets)', count: info.ticketCount })}</span></div>
                            <RadioGroup
                              name={`agent-${info.name}`}
                              value={res.action}
                              onChange={(value) => handleAgentResolutionChange(info.name, value as TicketAgentResolutionAction)}
                              orientation="horizontal"
                              size="sm"
                              options={[
                                { value: 'skip', label: t('importDialog.resolve.skipUnassigned', { defaultValue: 'Skip (leave unassigned)' }) },
                                { value: 'map_to_existing', label: t('importDialog.resolve.mapToExisting', { defaultValue: 'Map to existing' }) },
                              ]}
                            />
                            {res.action === 'map_to_existing' && (
                              <div className="ml-toolbar w-fit">
                                <UserPicker value={res.mappedUserId || ''} onValueChange={(v) => handleAgentResolutionChange(info.name, 'map_to_existing', v)} users={initialUsers || (referenceData?.users || []).map(u => ({ ...u, is_inactive: u.is_inactive ?? false })) as IUser[]} size="sm" getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction} />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* --- Teams Section --- */}
              {unmatchedTeams.length > 0 && (
                <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                  <button type="button" onClick={() => toggleSection('teams')} className="w-full flex items-center justify-between px-tile-x py-tile-y hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]">
                    <span className="font-medium text-gray-900 dark:text-[rgb(var(--color-text-100))]">{t('importDialog.resolve.sections.teams', { defaultValue: 'Teams ({{count}} unmatched)', count: unmatchedTeams.length })}</span>
                    <ChevronDown className={`h-4 w-4 text-[rgb(var(--color-text-400))] transition-transform ${expandedSections.has('teams') ? '' : '-rotate-90'}`} />
                  </button>
                  {expandedSections.has('teams') && (
                    <div className="px-tile-x pb-field space-y-block border-t dark:border-[rgb(var(--color-border-200))]">
                      {unmatchedTeamInfo.map(info => {
                        const res = teamResolutions.find(r => r.originalTeamName.toLowerCase() === info.name.toLowerCase());
                        if (!res) return null;
                        return (
                          <div key={info.name} className="pt-block space-y-label">
                            <div><span className="font-medium text-sm">&quot;{info.name}&quot;</span> <span className="text-xs text-gray-500">{t('importDialog.ticketCount', { defaultValue: '({{count}} tickets)', count: info.ticketCount })}</span></div>
                            <RadioGroup
                              name={`team-${info.name}`}
                              value={res.action}
                              onChange={(value) => handleTeamResolutionChange(info.name, value as TeamResolutionAction)}
                              orientation="horizontal"
                              size="sm"
                              options={[
                                { value: 'skip', label: t('importDialog.resolve.skipNoTeam', { defaultValue: 'Skip (no team assigned)' }) },
                                { value: 'map_to_existing', label: t('importDialog.resolve.mapToExisting', { defaultValue: 'Map to existing' }) },
                              ]}
                            />
                            {res.action === 'map_to_existing' && referenceData && (
                              <div className="ml-toolbar w-fit"><CustomSelect options={referenceData.teams.map(t => ({ value: t.team_id, label: t.team_name }))} value={res.mappedTeamId || ''} onValueChange={(v) => handleTeamResolutionChange(info.name, 'map_to_existing', v)} placeholder={t('importDialog.resolve.selectTeam', { defaultValue: 'Select team...' })} /></div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* --- Contacts Section --- */}
              {effectiveUnmatchedContacts.length > 0 && (
                <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                  <button type="button" onClick={() => toggleSection('contacts')} className="w-full flex items-center justify-between px-tile-x py-tile-y hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]">
                    <span className="font-medium text-gray-900 dark:text-[rgb(var(--color-text-100))]">{t('importDialog.resolve.sections.contacts', { defaultValue: 'Contacts ({{count}} unmatched)', count: effectiveUnmatchedContacts.length })}</span>
                    <span className="flex items-center gap-toolbar">
                      {!canCreate?.contacts && createNotPermittedBadge}
                      <ChevronDown className={`h-4 w-4 text-[rgb(var(--color-text-400))] transition-transform ${expandedSections.has('contacts') ? '' : '-rotate-90'}`} />
                    </span>
                  </button>
                  {expandedSections.has('contacts') && (
                    <div className="px-tile-x pb-field space-y-block border-t dark:border-[rgb(var(--color-border-200))]">
                      {effectiveUnmatchedContactInfo.map(info => {
                        const res = contactResolutions.find(r => r.resolutionKey === info.resolutionKey);
                        if (!res) return null;
                        const ctx = contactClientContext.get(info.resolutionKey);
                        const clientLabel = ctx?.clientDisplayLabel;
                        const resolvedClientId = ctx?.resolvedClientId ?? null;
                        // Filter contacts to those belonging to the resolved client
                        const filteredContacts = referenceData && resolvedClientId
                          ? referenceData.contacts.filter(c => c.client_id === resolvedClientId)
                          : [];
                        const canMapToExisting = filteredContacts.length > 0;
                        return (
                          <div key={info.resolutionKey} className="pt-block space-y-label">
                            <div>
                              <span className="font-medium text-sm">&quot;{info.name}&quot;</span>
                              <span className="text-xs text-gray-500"> {t('importDialog.ticketCount', { defaultValue: '({{count}} tickets)', count: info.ticketCount })}</span>
                              {clientLabel && (
                                <span className="text-xs text-[rgb(var(--color-text-500))] ml-toolbar">
                                  {t('importDialog.resolve.onClient', { defaultValue: '— on {{client}}', client: clientLabel })}
                                </span>
                              )}
                            </div>
                            <RadioGroup
                              name={`contact-${info.resolutionKey.replace(/\0/g, '--')}`}
                              value={res.action}
                              onChange={(value) => handleContactResolutionChange(info.resolutionKey, value as ContactResolutionAction)}
                              orientation="horizontal"
                              size="sm"
                              options={[
                                ...(canCreate?.contacts ? [{ value: 'create', label: t('importDialog.resolve.createNew', { defaultValue: 'Create new' }) }] : []),
                                ...(canMapToExisting ? [{ value: 'map_to_existing', label: t('importDialog.resolve.mapToExisting', { defaultValue: 'Map to existing' }) }] : []),
                                { value: 'skip', label: t('importDialog.resolve.skipLeaveBlank', { defaultValue: 'Skip (leave blank)' }) },
                              ]}
                            />
                            {res.action === 'map_to_existing' && referenceData && canMapToExisting && (
                              <div className="ml-toolbar w-fit">
                                <CustomSelect
                                  options={filteredContacts.map(c => {
                                    const cClient = c.client_id ? clientNameMap.get(c.client_id) : null;
                                    const label = c.full_name
                                      + (c.email ? ` (${c.email})` : '')
                                      + (cClient ? ` — ${cClient}` : '');
                                    return { value: c.contact_name_id, label };
                                  })}
                                  value={res.mappedContactId || ''}
                                  onValueChange={(v) => handleContactResolutionChange(info.resolutionKey, 'map_to_existing', v)}
                                  placeholder={t('importDialog.resolve.selectContact', { defaultValue: 'Select contact...' })}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* --- Dates Section --- */}
              {unparsableDateGroups.length > 0 && (
                <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
                  <button type="button" onClick={() => toggleSection('dates')} className="w-full flex items-center justify-between px-tile-x py-tile-y hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]">
                    <span className="font-medium text-gray-900 dark:text-[rgb(var(--color-text-100))]">{t('importDialog.resolve.sections.dateFormats', { defaultValue: 'Date formats ({{count}} unrecognized)', count: unparsableDateGroups.length })}</span>
                    <span className="flex items-center gap-toolbar">
                      <Badge variant="warning" size="sm">{t('importDialog.resolve.needsInterpretation', { defaultValue: 'Needs interpretation' })}</Badge>
                      <ChevronDown className={`h-4 w-4 text-[rgb(var(--color-text-400))] transition-transform ${expandedSections.has('dates') ? '' : '-rotate-90'}`} />
                    </span>
                  </button>
                  {expandedSections.has('dates') && (
                    <div className="px-tile-x pb-field space-y-block border-t dark:border-[rgb(var(--color-border-200))]">
                      <p className="text-xs text-gray-500 dark:text-[rgb(var(--color-text-500))] pt-head">
                        {t('importDialog.resolve.dates.help', { defaultValue: "Some dates in your CSV couldn't be automatically read. Tell us how to interpret them." })}
                      </p>
                      {unparsableDateGroups.map(group => {
                        const res = dateFormatResolutions.find(r => r.patternKey === group.patternKey);
                        return (
                          <div key={group.patternKey} className="pt-field space-y-head border-t dark:border-[rgb(var(--color-border-200))] first:border-t-0">
                            <div className="text-sm">
                              <span className="text-gray-500 dark:text-[rgb(var(--color-text-500))]">{t('importDialog.resolve.dates.lookLike', { defaultValue: 'Your dates look like:' })}</span>
                              <span className="ml-toolbar font-medium text-gray-900 dark:text-[rgb(var(--color-text-100))]">
                                {group.sampleValues.slice(0, 3).join(', ')}
                              </span>
                              {group.sampleValues.length > 3 && <span className="text-gray-400"> ...</span>}
                              <span className="text-xs text-gray-500 ml-toolbar">{t('importDialog.resolve.dates.totalCount', { defaultValue: '({{count}} total)', count: group.totalCount })}</span>
                            </div>
                            <div className="flex items-center gap-toolbar">
                              <span className="text-sm text-gray-600 dark:text-[rgb(var(--color-text-400))] shrink-0">{t('importDialog.resolve.dates.thisMeans', { defaultValue: 'This means:' })}</span>
                              <CustomSelect
                                options={group.possibleFormats.map(f => ({
                                  value: f,
                                  label: f === 'skip' ? t('importDialog.resolve.dates.formats.skip', { defaultValue: 'Skip these dates' }) :
                                    f === 'MM/DD/YYYY' ? t('importDialog.resolve.dates.formats.mdySlash', { defaultValue: 'Month/day/year (US)' }) :
                                    f === 'DD/MM/YYYY' ? t('importDialog.resolve.dates.formats.dmySlash', { defaultValue: 'Day/month/year (international)' }) :
                                    f === 'MM/DD/YY' ? t('importDialog.resolve.dates.formats.mdySlashShort', { defaultValue: 'Month/day/year (2-digit year, US)' }) :
                                    f === 'DD/MM/YY' ? t('importDialog.resolve.dates.formats.dmySlashShort', { defaultValue: 'Day/month/year (2-digit year, international)' }) :
                                    f === 'MM-DD-YYYY' ? t('importDialog.resolve.dates.formats.mdyDash', { defaultValue: 'Month-day-year (US)' }) :
                                    f === 'DD-MM-YYYY' ? t('importDialog.resolve.dates.formats.dmyDash', { defaultValue: 'Day-month-year (international)' }) :
                                    f === 'YYYY.MM.DD' ? t('importDialog.resolve.dates.formats.ymdDot', { defaultValue: 'Year.month.day' }) :
                                    f === 'DD.MM.YYYY' ? t('importDialog.resolve.dates.formats.dmyDot', { defaultValue: 'Day.month.year' }) :
                                    f,
                                }))}
                                value={res?.selectedFormat || group.possibleFormats[0]}
                                onValueChange={(v) => handleDateFormatChange(group.patternKey, v as DateFormatInterpretation)}
                                placeholder={t('importDialog.resolve.dates.selectFormat', { defaultValue: 'Select format...' })}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {skippedDueToClients > 0 && (
              <Alert variant="warning" className="mt-block">
                <AlertDescription>
                  <strong>{t('importDialog.resolve.skippedTicketCount', { defaultValue: '{{count}} ticket(s)', count: skippedDueToClients })}</strong> {t('importDialog.resolve.skippedDueToClients', { defaultValue: 'will be skipped due to skipped client resolutions.' })}
                </AlertDescription>
              </Alert>
            )}

            {requiresConfirmation && (
              <Alert variant="warning" className="mt-block">
                <AlertDescription>
                  <label className="flex items-start gap-toolbar cursor-pointer">
                    <Checkbox id="ticket-import-large-confirm" checked={importConfirmed} onChange={(e) => setImportConfirmed(e.target.checked)} className="mt-title" />
                    <div>
                      <span className="font-medium">{t('importDialog.confirmLargeImport', { defaultValue: 'Confirm large import ({{count}} tickets)', count: totalTickets })}</span>
                      <p className="text-sm mt-fact">{t('importDialog.confirmLargeImportUpToHelp', { defaultValue: 'I understand this will create up to {{count}} ticket(s). This may take a while.', count: totalTickets })}</p>
                    </div>
                  </label>
                </AlertDescription>
              </Alert>
            )}
            {repeatConfirmation}

            {hasTooManyNewNames && (
              <Alert variant="destructive" className="mt-block">
                <AlertDescription>
                  {t('importDialog.resolve.tooManyNewNames', {
                    defaultValue: 'One file can create at most {{max}} new statuses, {{max}} new priorities and {{max}} new categories. Map some of them to existing ones, or check that the right columns are mapped.',
                    max: MAX_TICKET_IMPORT_CREATED_NAMES,
                  })}
                </AlertDescription>
              </Alert>
            )}

          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default TicketImportDialog;
