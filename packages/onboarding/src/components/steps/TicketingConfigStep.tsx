'use client';

// Onboarding step: configure ticketing defaults.

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Package, ChevronDown, ChevronUp, CheckCircle, Settings, Palette, Trash2, Star, AlertTriangle, CornerDownRight, HelpCircle } from 'lucide-react';
import type { StepProps, DeletionValidationResult } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import ColorPicker from '@alga-psa/ui/components/ColorPicker';
import { useSession } from 'next-auth/react';
import { 
  getAvailableReferenceData, 
  importReferenceData,
  deleteReferenceDataItem,
  deletePriority,
  validatePriorityDeletion
} from '@alga-psa/reference-data/actions';
import { getTenantTicketingData } from '@alga-psa/onboarding/actions';
import { IStandardPriority, ITicketCategory } from '@alga-psa/types';
import { IStandardStatus } from '@alga-psa/types';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Switch } from '@alga-psa/ui/components/Switch';
import { createBoard, updateBoard, deleteBoard } from '@alga-psa/tickets/actions/board-actions/boardActions';
import { deleteWizardBoard } from '../../lib/deleteWizardBoard';
import { createBoardTicketStatus, updateBoardTicketStatus } from '@alga-psa/tickets/actions/board-actions/boardTicketStatusActions';
import { createCategory } from '@alga-psa/tickets/actions/ticketCategoryActions';
import { createPriority } from '@alga-psa/reference-data/actions';
import { invalidateReferenceList } from '@alga-psa/ui/lib/referenceData';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { dedupeStandardCategoriesForFilter } from '@shared/lib/tickets/standardCategoryFilterOptions';

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

interface SectionState {
  numbering: boolean;
  boards: boolean;
  categories: boolean;
  statuses: boolean;
  priorities: boolean;
}

interface ImportSectionState {
  boards: boolean;
  categories: boolean;
  statuses: boolean;
  priorities: boolean;
}

interface AddFormState {
  board: boolean;
  category: boolean;
  status: boolean;
  priority: boolean;
}

interface BoardFormData {
  name: string;
  description: string;
  displayOrder: number | undefined;
  isActive: boolean;
  isDefault: boolean;
  isItilCompliant: boolean;
}

interface CategoryFormData {
  name: string;
  parentCategory: string;
  displayOrder: number | undefined;
  boardId: string;
}

interface StatusFormData {
  name: string;
  isClosed: boolean;
  isDefault: boolean;
  displayOrder: number | undefined;
}

interface PriorityFormData {
  name: string;
  color: string;
  displayOrder: number | undefined;
}

interface ImportSkippedItem {
  name: string;
  reason: string;
}

interface ImportResultSummary {
  imported: number;
  skipped: ImportSkippedItem[];
}

const normalizeSkippedItems = (items: unknown): ImportSkippedItem[] => {
  if (!Array.isArray(items)) return [];
  return items.map((item: any) => ({
    name: String(item?.name ?? ''),
    reason: String(item?.reason ?? ''),
  }));
};

export function TicketingConfigStep({ data, updateData }: StepProps) {
  const { data: session } = useSession();
  const { t } = useTranslation('msp/onboarding');
  const { t: tTickets } = useTranslation('features/tickets');
  const [isLoadingData, setIsLoadingData] = useState(true);
  const [expandedSections, setExpandedSections] = useState<SectionState>({
    numbering: false,
    boards: false,
    categories: false,
    statuses: false,
    priorities: false
  });

  const [showImportDialogs, setShowImportDialogs] = useState<ImportSectionState>({
    boards: false,
    categories: false,
    statuses: false,
    priorities: false
  });

  const [showAddForms, setShowAddForms] = useState<AddFormState>({
    board: false,
    category: false,
    status: false,
    priority: false
  });

  // Form data for adding new items
  const [boardForm, setBoardForm] = useState<BoardFormData>({
    name: '',
    description: '',
    displayOrder: undefined,
    isActive: true,
    isDefault: false,
    isItilCompliant: false
  });
  const [categoryForm, setCategoryForm] = useState<CategoryFormData>({ 
    name: '', 
    parentCategory: '', 
    displayOrder: undefined,
    boardId: '' 
  });
  const [statusForm, setStatusForm] = useState<StatusFormData>({ 
    name: '', 
    isClosed: false, 
    isDefault: false, 
    displayOrder: undefined 
  });
  const [priorityForm, setPriorityForm] = useState<PriorityFormData>({ 
    name: '', 
    color: '#3b82f6', 
    displayOrder: undefined 
  });

  // Available standard data
  const [availableBoards, setAvailableBoards] = useState<any[]>([]);
  const [availableCategories, setAvailableCategories] = useState<any[]>([]);
  const [availableStatuses, setAvailableStatuses] = useState<IStandardStatus[]>([]);
  const [availablePriorities, setAvailablePriorities] = useState<IStandardPriority[]>([]);

  // Selected items for import
  const [selectedBoards, setSelectedBoards] = useState<string[]>([]);
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [selectedStatuses, setSelectedStatuses] = useState<string[]>([]);
  const [selectedPriorities, setSelectedPriorities] = useState<string[]>([]);
  
  // Board selection for categories import
  const [importTargetBoard, setImportTargetBoard] = useState<string>('');
  const [selectedStatusBoardId, setSelectedStatusBoardId] = useState<string>('');

  // Import results
  const [importResults, setImportResults] = useState<Record<string, ImportResultSummary>>({});

  // Loading states
  const [isImporting, setIsImporting] = useState<Record<string, boolean>>({
    boards: false,
    categories: false,
    statuses: false,
    priorities: false
  });
  // Starts true: no fetch has completed yet, so a freshly opened import dialog
  // shows "loading" instead of a premature "already imported" message.
  const [isLoadingAvailable, setIsLoadingAvailable] = useState<Record<string, boolean>>({
    boards: true,
    categories: true,
    statuses: true,
    priorities: true
  });

  // Imported items tracking
  const [importedBoards, setImportedBoards] = useState<any[]>([]);
  const [importedStatuses, setImportedStatuses] = useState<any[]>([]);
  const [importedCategories, setImportedCategories] = useState<string[]>([]);
  const [importedPriorities, setImportedPriorities] = useState<any[]>([]);
  const [categoryToDelete, setCategoryToDelete] = useState<{ id: string; name: string } | null>(null);
  const [categoryDeleteValidation, setCategoryDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isCategoryDeleteValidating, setIsCategoryDeleteValidating] = useState(false);
  const [isCategoryDeleteProcessing, setIsCategoryDeleteProcessing] = useState(false);
  const [boardToDelete, setBoardToDelete] = useState<{ id: string; name: string } | null>(null);
  const [boardDeleteValidation, setBoardDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isBoardDeleteValidating, setIsBoardDeleteValidating] = useState(false);
  const [isBoardDeleteProcessing, setIsBoardDeleteProcessing] = useState(false);
  const [statusToDelete, setStatusToDelete] = useState<{ id: string; name: string } | null>(null);
  const [statusDeleteValidation, setStatusDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isStatusDeleteValidating, setIsStatusDeleteValidating] = useState(false);
  const [isStatusDeleteProcessing, setIsStatusDeleteProcessing] = useState(false);
  const [priorityToDelete, setPriorityToDelete] = useState<{ id: string; name: string } | null>(null);
  const [priorityDeleteValidation, setPriorityDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isPriorityDeleteValidating, setIsPriorityDeleteValidating] = useState(false);
  const [isPriorityDeleteProcessing, setIsPriorityDeleteProcessing] = useState(false);

  // ITIL configuration
  const [showItilInfoModal, setShowItilInfoModal] = useState(false);
  const [importBoardItilSettings, setImportBoardItilSettings] = useState<Record<string, boolean>>({});

  // This table spans boards (D10). Keep the wizard's board-owned rows intact for writes.
  const currentCategories = useMemo(() => {
    const uniqueCategories: ITicketCategory[] = [];
    const seen = new Set<string>();
    for (const category of data.categories) {
      if (typeof category !== 'object' || !category?.category_id || seen.has(category.category_id)) continue;
      seen.add(category.category_id);
      uniqueCategories.push(category);
    }
    return dedupeStandardCategoriesForFilter(uniqueCategories);
  }, [data.categories]);

  const effectiveStatusBoardId = useMemo(() => {
    const preferredBoardId =
      selectedStatusBoardId ||
      data.boardId ||
      importedBoards.find((board) => board.is_default)?.board_id ||
      importedBoards[0]?.board_id ||
      '';

    return preferredBoardId;
  }, [selectedStatusBoardId, data.boardId, importedBoards]);

  const selectedStatusBoard = useMemo(
    () => importedBoards.find((board) => board.board_id === effectiveStatusBoardId) || null,
    [importedBoards, effectiveStatusBoardId]
  );

  const statusesForSelectedBoard = useMemo(
    () => importedStatuses.filter((status) => status.board_id === effectiveStatusBoardId),
    [importedStatuses, effectiveStatusBoardId]
  );

  const statusBoardOptions = useMemo(
    () => importedBoards.map((board) => ({
      value: board.board_id,
      label: board.board_name
    })),
    [importedBoards]
  );

  const getStatusTypeLabel = useCallback(
    (isClosed: boolean) =>
      t(`ticketingConfigStep.statuses.types.${isClosed ? 'closed' : 'open'}`, {
        defaultValue: isClosed ? 'Closed' : 'Open'
      }),
    [t]
  );

  // Function to load existing ticketing data
  const loadExistingData = async () => {
    try {
      const result = await getTenantTicketingData();
        
        if (result.success && result.data) {
          // Set imported items from existing data
          setImportedBoards(result.data.boards);
          setImportedStatuses(result.data.statuses);
          setImportedPriorities(result.data.priorities);
          
          // Set categories and priorities in the form data if not already set
          if (data.categories.length === 0 && result.data.categories.length > 0) {
            // Ensure we only store full category objects, no strings
            const categoryObjects = result.data.categories.filter(cat => 
              typeof cat === 'object' && cat.category_id
            );
            updateData({ categories: categoryObjects });
            setImportedCategories(categoryObjects.map(cat => cat.category_name));
          }
          
          if (data.priorities.length === 0 && result.data.priorities.length > 0) {
            // Pass full priority objects to preserve colors
            updateData({ priorities: result.data.priorities });
          }
          
          // Set statuses in form data
          if (result.data.statuses.length > 0) {
            updateData({ statuses: result.data.statuses });
          }
          
          // If there's a default board and no board is set, use it
          if (!data.boardId && result.data.boards.length > 0) {
            const defaultBoard = result.data.boards.find(ch => ch.is_default);
            if (defaultBoard) {
              updateData({ 
                boardId: defaultBoard.board_id,
                boardName: defaultBoard.board_name 
              });
            }
          }
        }
      } catch (error) {
        console.error('Error loading existing ticketing data:', error);
      } finally {
        setIsLoadingData(false);
      }
  };

  // Load existing ticketing data on mount
  // The wizard creates, imports, edits and deletes boards, ticket statuses and priorities at many
  // sites; leaving the step invalidates the shared reference-list cache once for all of them.
  useEffect(
    () => () => invalidateReferenceList(['boards', 'ticketStatuses', 'priorities:ticket']),
    []
  );

  useEffect(() => {
    loadExistingData();
  }, []); // Only run once on mount

  // Load available standard data when import dialogs are opened
  useEffect(() => {
    if (showImportDialogs.boards && availableBoards.length === 0) {
      loadAvailableBoards();
    }
  }, [showImportDialogs.boards]);

  useEffect(() => {
    if (showImportDialogs.categories && availableCategories.length === 0) {
      loadAvailableCategories();
    }
  }, [showImportDialogs.categories]);

  useEffect(() => {
    if (!importedBoards.length) {
      if (selectedStatusBoardId) {
        setSelectedStatusBoardId('');
      }
      return;
    }

    const currentSelectionIsValid = importedBoards.some((board) => board.board_id === selectedStatusBoardId);
    if (currentSelectionIsValid) {
      return;
    }

    const nextBoardId =
      data.boardId ||
      importedBoards.find((board) => board.is_default)?.board_id ||
      importedBoards[0]?.board_id ||
      '';

    if (nextBoardId && nextBoardId !== selectedStatusBoardId) {
      setSelectedStatusBoardId(nextBoardId);
    }
  }, [importedBoards, data.boardId, selectedStatusBoardId]);

  useEffect(() => {
    setSelectedStatuses([]);
    setAvailableStatuses([]);
    // The cleared list is stale, not "all imported", until the board refetch lands.
    setIsLoadingAvailable(prev => ({ ...prev, statuses: true }));
  }, [effectiveStatusBoardId]);

  useEffect(() => {
    if (showImportDialogs.priorities && availablePriorities.length === 0) {
      loadAvailablePriorities();
    }
  }, [showImportDialogs.priorities]);

  const loadAvailableBoards = async (options?: { autoSelectWhenEmpty?: boolean }) => {
    const autoSelectWhenEmpty = options?.autoSelectWhenEmpty ?? true;
    setIsLoadingAvailable(prev => ({ ...prev, boards: true }));
    try {
      const boards = await getAvailableReferenceData('boards');
      setAvailableBoards(boards);
      const availableBoardIds = new Set<string>(boards.map((b: { id: string }) => b.id));
      // Pre-check the standard catalog when the tenant has no boards yet, so
      // confirming is a single click instead of "select all" + "import".
      if (autoSelectWhenEmpty && importedBoards.length === 0 && boards.length > 0) {
        setSelectedBoards(boards.map((b: { id: string }) => b.id));
      } else {
        setSelectedBoards(prev => prev.filter(id => availableBoardIds.has(id)));
      }
      setImportBoardItilSettings(prev => {
        const next: Record<string, boolean> = {};
        for (const [id, enabled] of Object.entries(prev)) {
          if (enabled && availableBoardIds.has(id)) {
            next[id] = true;
          }
        }
        return next;
      });
    } catch (error) {
      console.error('Error loading available boards:', error);
    } finally {
      setIsLoadingAvailable(prev => ({ ...prev, boards: false }));
    }
  };

  const loadAvailableCategories = async () => {
    setIsLoadingAvailable(prev => ({ ...prev, categories: true }));
    try {
      // For categories, we need a board first
      if (data.boardId || importedBoards.length > 0) {
        const boardId = data.boardId || importedBoards[0]?.board_id;
        const categories = await getAvailableReferenceData('categories', { board_id: boardId });
        
        // Sort categories to ensure parents come before children
        const sortedCategories = (categories as any[]).sort((a: any, b: any) => {
          // Parent categories first
          if (!a.parent_category_uuid && b.parent_category_uuid) return -1;
          if (a.parent_category_uuid && !b.parent_category_uuid) return 1;
          
          // Then by display order
          return (a.display_order || 0) - (b.display_order || 0);
        });
        
        setAvailableCategories(sortedCategories);
        // Pre-check the standard catalog when the tenant has no categories
        // yet, so confirming is a single click instead of "select all" + "import".
        if (data.categories.length === 0 && sortedCategories.length > 0) {
          setSelectedCategories(sortedCategories.map((c: any) => c.id));
        }
      }
    } catch (error) {
      console.error('Error loading available categories:', error);
    } finally {
      setIsLoadingAvailable(prev => ({ ...prev, categories: false }));
    }
  };

  const loadAvailableStatuses = async () => {
    setIsLoadingAvailable(prev => ({ ...prev, statuses: true }));
    try {
      const activeBoardId = effectiveStatusBoardId;
      if (!activeBoardId) {
        setAvailableStatuses([]);
        return;
      }

      const statuses = await getAvailableReferenceData('statuses', {
        item_type: 'ticket',
        board_id: activeBoardId
      });
      setAvailableStatuses(statuses);
      // Pre-check the standard catalog when this board has no statuses yet,
      // so confirming is a single click instead of "select all" + "import".
      if (statusesForSelectedBoard.length === 0 && statuses.length > 0) {
        setSelectedStatuses(statuses.map((s: any) => s.standard_status_id));
      }
    } catch (error) {
      console.error('Error loading available statuses:', error);
    } finally {
      setIsLoadingAvailable(prev => ({ ...prev, statuses: false }));
    }
  };

  useEffect(() => {
    if (!showImportDialogs.statuses) {
      return;
    }

    void loadAvailableStatuses();
  }, [showImportDialogs.statuses, effectiveStatusBoardId]);

  const loadAvailablePriorities = async () => {
    setIsLoadingAvailable(prev => ({ ...prev, priorities: true }));
    try {
      const priorities = await getAvailableReferenceData('priorities', { item_type: 'ticket' });
      setAvailablePriorities(priorities);
      // Pre-check the standard catalog when the tenant has no priorities yet,
      // so confirming is a single click instead of "select all" + "import".
      if (importedPriorities.length === 0 && priorities.length > 0) {
        setSelectedPriorities(priorities.map((p: any) => p.priority_id));
      }
    } catch (error) {
      console.error('Error loading available priorities:', error);
    } finally {
      setIsLoadingAvailable(prev => ({ ...prev, priorities: false }));
    }
  };

  const handleImportBoards = async () => {
    if (selectedBoards.length === 0) return;

    // Get the reference boards data first
    const referenceBoards = availableBoards.filter(board =>
      selectedBoards.includes(board.id)
    );
    if (referenceBoards.length === 0) return;

    setIsImporting(prev => ({ ...prev, boards: true }));
    setImportResults(({ boards: _previous, ...rest }) => rest);
    try {
      // Separate ITIL and non-ITIL boards
      const itilBoards = referenceBoards.filter(board =>
        importBoardItilSettings[board.id]
      );
      const regularBoards = referenceBoards.filter(board =>
        !importBoardItilSettings[board.id]
      );

      const allResults: { imported: any[]; skipped: ImportSkippedItem[] } = { imported: [], skipped: [] };

      // Import regular boards using the existing process
      if (regularBoards.length > 0) {
        const regularBoardIds = regularBoards.map(c => c.id);
        const regularResult = await importReferenceData('boards', regularBoardIds);
        if (isReturnedActionError(regularResult)) {
          throw regularResult;
        }

        if (regularResult?.imported) allResults.imported.push(...regularResult.imported);
        if (regularResult?.skipped) allResults.skipped.push(...normalizeSkippedItems(regularResult.skipped));
      }

      // Create ITIL boards manually using the createBoard API
      for (const board of itilBoards) {
        try {
          const createdBoard = await createBoard({
            board_name: board.board_name,
            description: board.description || '',
            display_order: board.display_order,
            is_inactive: board.is_inactive || false,
            category_type: 'itil',
            priority_type: 'itil'
          });
          if (isReturnedActionError(createdBoard)) {
            allResults.skipped.push({
              name: board.board_name,
              reason: getErrorMessage(createdBoard)
            });
            continue;
          }

          allResults.imported.push(createdBoard);
        } catch (createError) {
          console.error(`Failed to create ITIL board ${board.board_name}:`, createError);
          const errorMessage = getErrorMessage(createError);
          const fallbackMessage = t('ticketingConfigStep.boards.errors.createItil', {
            defaultValue: 'Failed to create as ITIL board'
          });
          allResults.skipped.push({
            name: board.board_name,
            reason: errorMessage && errorMessage !== 'An unexpected error occurred'
              ? errorMessage
              : fallbackMessage
          });
        }
      }

      const importedCount = allResults.imported.length;
      const skippedItems = allResults.skipped;

      setImportResults(prev => ({ ...prev, boards: {
        imported: importedCount,
        skipped: skippedItems
      }}));

      // Track imported boards
      if (importedCount > 0) {
        // Check if any imported board is marked as default
        const hasDefaultBoard = allResults.imported.some((ch: any) => ch.is_default);

        // Check if there's already a default board in existing boards
        const existingHasDefault = importedBoards.some(ch => ch.is_default);

        // If no default board exists, mark the first one as default
        if (!hasDefaultBoard && !existingHasDefault) {
          const firstBoard: any = allResults.imported[0];
          // Update the board to be default
          const defaultBoardResult = await updateBoard(firstBoard.board_id, { is_default: true });
          if (isReturnedActionError(defaultBoardResult)) {
            throw new Error(getErrorMessage(defaultBoardResult));
          }
          firstBoard.is_default = true;
          toast.success(t('ticketingConfigStep.boards.toasts.firstDefaultSet', {
            defaultValue: 'First board automatically set as default'
          }), {
            duration: 3000
          });
        }

        // Sort boards by display_order to maintain proper order
        const allBoards = [...importedBoards, ...allResults.imported].sort((a, b) =>
          (a.display_order || 0) - (b.display_order || 0)
        );
        setImportedBoards(allBoards);

        // If we don't have a board set yet, use the first imported
        if (!data.boardId) {
          const firstBoard = allResults.imported[0];
          const isItilCompliant = firstBoard.category_type === 'itil' && firstBoard.priority_type === 'itil';
          updateData({
            boardId: firstBoard.board_id,
            boardName: firstBoard.board_name,
            is_itil_compliant: isItilCompliant
          });
        }
      }

      if (skippedItems.length > 0) {
        const importedNames = new Set(
          allResults.imported.map((board: any) => board?.board_name).filter(Boolean)
        );
        const remainingSelectedIds = selectedBoards.filter((id) => {
          const refBoard = referenceBoards.find((board) => board.id === id);
          return refBoard ? !importedNames.has(refBoard.board_name) : false;
        });
        setSelectedBoards(remainingSelectedIds);
        setImportBoardItilSettings(prev => {
          const next: Record<string, boolean> = {};
          for (const id of remainingSelectedIds) {
            if (prev[id]) next[id] = true;
          }
          return next;
        });
      } else {
        setSelectedBoards([]);
        setImportBoardItilSettings({});
        setShowImportDialogs(prev => ({ ...prev, boards: false }));
      }

      if (importedCount > 0) {
        // Importing a board auto-seeds its default statuses server-side; refresh
        // the real (DB-backed) statuses/priorities alongside the available-boards
        // list so the wizard doesn't show a stale "no default status" alert or an
        // empty "Import Standard Statuses" table for a board that already has them.
        await Promise.all([
          loadAvailableBoards({ autoSelectWhenEmpty: false }),
          loadExistingData()
        ]);
      }
    } catch (error) {
      handleError(error, t('ticketingConfigStep.boards.errors.import', {
        defaultValue: 'Failed to import boards'
      }));
    } finally {
      setIsImporting(prev => ({ ...prev, boards: false }));
    }
  };

  const handleImportCategories = async () => {
    if (selectedCategories.length === 0 || !importTargetBoard) return;
    
    // Check if any selected subcategories don't have their parent selected
    const selectedSubcategories = availableCategories.filter(cat => 
      selectedCategories.includes(cat.id) && cat.parent_category_uuid
    );
    
    const missingParents = selectedSubcategories.filter(subcat => {
      const parentId = subcat.parent_category_uuid;
      return !selectedCategories.includes(parentId);
    });
    
    if (missingParents.length > 0) {
      const parentNames = missingParents.map(subcat => {
        const parent = availableCategories.find(c => c.id === subcat.parent_category_uuid);
        return parent?.category_name || t('ticketingConfigStep.categories.import.unknownParent', {
          defaultValue: 'Unknown parent'
        });
      });
      toast.error(t('ticketingConfigStep.categories.errors.missingParents', {
        defaultValue: 'Cannot import subcategories without their parent categories. Please also select: {{parents}}',
        parents: [...new Set(parentNames)].join(', ')
      }));
      return;
    }
    
    setIsImporting(prev => ({ ...prev, categories: true }));
    setImportResults(({ categories: _previous, ...rest }) => rest);
    try {
      const result = await importReferenceData('categories', selectedCategories, { board_id: importTargetBoard });
      if (isReturnedActionError(result)) throw result;
      setImportResults(prev => ({ ...prev, categories: { 
        imported: result.imported?.length || 0, 
        skipped: normalizeSkippedItems(result.skipped)
      }}));
      
      // Track imported categories
      if (result.imported?.length > 0) {
        // Store full category objects to preserve parent-child relationships
        const importedCategoryObjects: any[] = result.imported as any[];
        setImportedCategories(prev => [...new Set([...prev, ...importedCategoryObjects.map(cat => cat.category_name)])]);
        
        // Update data with full category objects, not just names
        const existingCategoryIds = (data.categories as any[]).map((cat: any) => cat.category_id);
        const newCategories = importedCategoryObjects.filter((cat: any) => !existingCategoryIds.includes(cat.category_id));
        
        // Sort all categories by display_order to maintain proper order
        const allCategories = [...data.categories, ...newCategories].sort((a, b) => {
          // Parent categories first
          if (!a.parent_category && b.parent_category) return -1;
          if (a.parent_category && !b.parent_category) return 1;
          
          // Then by display order
          return (a.display_order || 0) - (b.display_order || 0);
        });
        
        updateData({ 
          categories: allCategories
        });
      }
      
      setSelectedCategories([]);
      setShowImportDialogs(prev => ({ ...prev, categories: false }));
      await loadAvailableCategories();
    } catch (error) {
      handleError(error, t('ticketingConfigStep.categories.errors.import', {
        defaultValue: 'Failed to import categories. Please try again.'
      }));
    } finally {
      setIsImporting(prev => ({ ...prev, categories: false }));
    }
  };

  const handleImportStatuses = async () => {
    const activeBoardId = effectiveStatusBoardId;
    if (selectedStatuses.length === 0 || !activeBoardId) return;
    
    setIsImporting(prev => ({ ...prev, statuses: true }));
    try {
      const result = await importReferenceData('statuses', selectedStatuses, {
        item_type: 'ticket',
        board_id: activeBoardId
      });
      setImportResults(prev => ({ ...prev, statuses: { 
        imported: result.imported?.length || 0, 
        skipped: normalizeSkippedItems(result.skipped)
      }}));
      
      // Track imported statuses
      if (result.imported?.length > 0) {
        // Check if any imported status is marked as default
        const hasDefaultStatus = result.imported.some((s: any) => s.is_default);
        
        // Check if there's already a default status in existing statuses
        const existingHasDefault = statusesForSelectedBoard.some(s => s.is_default);
        
        // If no default status exists, mark the first open status as default
        if (!hasDefaultStatus && !existingHasDefault) {
          const firstOpenStatus = result.imported.find((s: any) => !s.is_closed);
          if (firstOpenStatus) {
            const defaultStatusResult = await updateBoardTicketStatus(activeBoardId, firstOpenStatus.status_id, { is_default: true });
            if (isReturnedActionError(defaultStatusResult)) {
              throw new Error(getErrorMessage(defaultStatusResult));
            }
            firstOpenStatus.is_default = true;
            toast.success(t('ticketingConfigStep.statuses.toasts.firstDefaultSet', {
              defaultValue: 'First open status automatically set as default'
            }), {
              duration: 3000
            });
          }
        }
        
        // Sort statuses by order_number to maintain proper order
        const allImportedStatuses = [...importedStatuses, ...result.imported].sort((a, b) => 
          (a.order_number || 0) - (b.order_number || 0)
        );
        setImportedStatuses(allImportedStatuses);
        
        // Sort all statuses by order_number
        const allStatuses = [...(data.statuses || []), ...result.imported].sort((a, b) => 
          (a.order_number || 0) - (b.order_number || 0)
        );
        updateData({ 
          statusesImported: true,
          statuses: allStatuses
        });
      }
      
      setSelectedStatuses([]);
      setShowImportDialogs(prev => ({ ...prev, statuses: false }));
      await loadAvailableStatuses();
    } catch (error) {
      console.error('Error importing statuses:', error);
    } finally {
      setIsImporting(prev => ({ ...prev, statuses: false }));
    }
  };

  const handleImportPriorities = async () => {
    if (selectedPriorities.length === 0) return;
    
    setIsImporting(prev => ({ ...prev, priorities: true }));
    try {
      const result = await importReferenceData('priorities', selectedPriorities, { item_type: 'ticket' });
      setImportResults(prev => ({ ...prev, priorities: { 
        imported: result.imported?.length || 0, 
        skipped: normalizeSkippedItems(result.skipped)
      }}));
      
      // Track imported priorities
      if (result.imported?.length > 0) {
        // Sort priorities by order_number to maintain proper order
        const allImportedPriorities = [...importedPriorities, ...result.imported].sort((a, b) => 
          (a.order_number || 0) - (b.order_number || 0)
        );
        setImportedPriorities(allImportedPriorities);
        
        // Pass full priority objects, not just names, sorted by order
        const allPriorities = [...data.priorities, ...result.imported].sort((a, b) => 
          (a.order_number || 0) - (b.order_number || 0)
        );
        updateData({ 
          priorities: allPriorities
        });
      }
      
      setSelectedPriorities([]);
      setShowImportDialogs(prev => ({ ...prev, priorities: false }));
      await loadAvailablePriorities();
    } catch (error) {
      console.error('Error importing priorities:', error);
    } finally {
      setIsImporting(prev => ({ ...prev, priorities: false }));
    }
  };

  const addCategory = async () => {
    if (!categoryForm.name.trim() || !categoryForm.boardId) return;
    
    // Check if category already exists
    if (data.categories.some(cat => cat.category_name === categoryForm.name && cat.board_id === categoryForm.boardId)) {
      toast.error(t('ticketingConfigStep.categories.errors.duplicate', {
        defaultValue: 'Category already exists in this board'
      }));
      return;
    }
    
    try {
      // Calculate display order if not provided or if already in use
      let displayOrder = categoryForm.displayOrder;
      const boardCategories = data.categories.filter(c => c.board_id === categoryForm.boardId);
      
      let relevantCategories;
      if (categoryForm.parentCategory) {
        // For subcategories, consider siblings under the same parent
        relevantCategories = boardCategories.filter(c => c.parent_category === categoryForm.parentCategory);
      } else {
        // For parent categories in this board
        relevantCategories = boardCategories.filter(c => !c.parent_category);
      }
      
      const maxOrder = relevantCategories.length > 0 
        ? Math.max(...relevantCategories.map(cat => cat.display_order || 0))
        : 0;
      
      if (!displayOrder || displayOrder === 0) {
        displayOrder = maxOrder + 1;
      } else {
        // Check if the provided order is already in use
        const isOrderInUse = relevantCategories.some(cat => cat.display_order === displayOrder);
        if (isOrderInUse) {
          displayOrder = maxOrder + 1;
        }
      }
      
      // Create actual category in database
      const createdCategory = await createCategory({
        category_name: categoryForm.name,
        board_id: categoryForm.boardId,
        parent_category: categoryForm.parentCategory || undefined,
        display_order: displayOrder
      });
      if (isReturnedActionError(createdCategory)) {
        toast.error(getErrorMessage(createdCategory));
        return;
      }
      
      // Update wizard data with the created category and sort by display_order
      const allCategories = [...data.categories, createdCategory].sort((a, b) => {
        // Parent categories first
        if (!a.parent_category && b.parent_category) return -1;
        if (a.parent_category && !b.parent_category) return 1;
        
        // Then by display order
        return (a.display_order || 0) - (b.display_order || 0);
      });
      
      updateData({ categories: allCategories });
      setImportedCategories(prev => [...prev, createdCategory.category_name]);
      
      // Reset form and close dialog
      setCategoryForm({ name: '', parentCategory: '', displayOrder: undefined, boardId: '' });
      setShowAddForms(prev => ({ ...prev, category: false }));
    } catch (error) {
      handleError(error, t('ticketingConfigStep.categories.errors.create', {
        defaultValue: 'Failed to create category. Please try again.'
      }));
    }
  };


  const addPriority = async () => {
    if (!priorityForm.name.trim()) return;
    
    // Check if priority already exists
    if (data.priorities.some(p => (typeof p === 'string' ? p : p.priority_name) === priorityForm.name)) {
      toast.error(t('ticketingConfigStep.priorities.errors.duplicate', {
        defaultValue: 'Priority already exists'
      }));
      return;
    }
    
    try {
      // Get current user ID
      const userId = session?.user?.id;
      if (!userId) {
        toast.error(t('ticketingConfigStep.priorities.errors.missingSession', {
          defaultValue: 'User session not found. Please refresh and try again.'
        }));
        return;
      }
      
      // Calculate the next order number if not provided or if already in use
      let orderNumber = priorityForm.displayOrder;
      const existingPriorities = [...importedPriorities, ...data.priorities.filter(p => typeof p === 'object')];
      const maxOrder: number = existingPriorities.reduce((max, priority) => 
        Math.max(max, priority.order_number || 0), 0
      );
      
      if (!orderNumber || orderNumber === 0) {
        orderNumber = maxOrder + 1;
      } else {
        // Check if the provided order is already in use
        const isOrderInUse = existingPriorities.some(p => p.order_number === orderNumber);
        if (isOrderInUse) {
          orderNumber = maxOrder + 1;
        }
      }
      
      // Create actual priority in database
      const createdPriority = await createPriority({
        priority_name: priorityForm.name,
        color: priorityForm.color,
        order_number: orderNumber,
        item_type: 'ticket',
      });
      if (isReturnedActionError(createdPriority)) {
        toast.error(getErrorMessage(createdPriority));
        return;
      }
      
      // Add full priority object to data and sort by order_number
      const allPriorities = [...data.priorities, createdPriority]
        .filter(p => typeof p === 'object')
        .sort((a, b) => (a.order_number || 0) - (b.order_number || 0));
      updateData({ priorities: allPriorities });
      
      // Also track for display, sorted by order_number
      setImportedPriorities(prev => {
        const allImported = [...prev, createdPriority].sort((a, b) => 
          (a.order_number || 0) - (b.order_number || 0)
        );
        return allImported;
      });
      
      // Reset form and close dialog
      setPriorityForm({ name: '', color: '#3b82f6', displayOrder: undefined });
      setShowAddForms(prev => ({ ...prev, priority: false }));
    } catch (error) {
      handleError(error, t('ticketingConfigStep.priorities.errors.create', {
        defaultValue: 'Failed to create priority. Please try again.'
      }));
    }
  };


  const toggleSection = (section: keyof SectionState) => {
    setExpandedSections(prev => ({ ...prev, [section]: !prev[section] }));
  };

  const toggleImportDialog = (section: keyof ImportSectionState) => {
    setShowImportDialogs(prev => ({ ...prev, [section]: !prev[section] }));
  };

  const hasBoard = () => {
    return !!(data.boardId || data.boardName || importedBoards.length > 0);
  };

  // Remove functions for each type
  const resetBoardDeleteState = () => {
    setBoardToDelete(null);
    setBoardDeleteValidation(null);
    setIsBoardDeleteValidating(false);
    setIsBoardDeleteProcessing(false);
  };

  const runBoardDeleteValidation = useCallback(async (boardId: string) => {
    setIsBoardDeleteValidating(true);
    try {
      const result = await preCheckDeletion('board', boardId);
      setBoardDeleteValidation(result);
    } catch (error) {
      console.error('Error validating board deletion:', error);
      setBoardDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketingConfigStep.common.errors.validateDeletion', {
          defaultValue: 'Failed to validate deletion. Please try again.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsBoardDeleteValidating(false);
    }
  }, []);

  const openBoardDeleteDialog = (boardId: string) => {
    const board = importedBoards.find(ch => ch.board_id === boardId);
    setBoardToDelete({
      id: boardId,
      name: board?.board_name || t('ticketingConfigStep.boards.delete.fallbackEntity', {
        defaultValue: 'this board'
      })
    });
    void runBoardDeleteValidation(boardId);
  };

  const confirmDeleteBoard = async () => {
    if (!boardToDelete) return;
    try {
      setIsBoardDeleteProcessing(true);
      const result = await deleteWizardBoard(boardToDelete.id, deleteBoard);
      if (!result.success) {
        setBoardDeleteValidation(result);
        return;
      }

      setImportedBoards(prev => prev.filter(ch => ch.board_id !== boardToDelete.id));
      if (data.boardId === boardToDelete.id) {
        updateData({ boardId: undefined, boardName: '' });
      }

      loadExistingData();
      toast.success(t('ticketingConfigStep.boards.toasts.deleted', {
        defaultValue: 'Board deleted successfully'
      }));
      resetBoardDeleteState();
    } catch (error) {
      console.error('Error deleting board:', error);
      setBoardDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketingConfigStep.boards.errors.delete', {
          defaultValue: 'Failed to delete board.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsBoardDeleteProcessing(false);
    }
  };

  const setDefaultBoard = async (boardId: string) => {
    try {
      const board = importedBoards.find(ch => ch.board_id === boardId);
      if (!board) return;
      
      // Don't allow removing default status - at least one board must be default
      if (board.is_default) {
        toast.error(t('ticketingConfigStep.boards.errors.defaultRequired', {
          defaultValue: 'At least one board must be set as default'
        }), {
          duration: 3000
        });
        return;
      }
      
      // Set this board as default (this will automatically unset others)
      const result = await updateBoard(board.board_id, { is_default: true });
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      
      // Refresh data from server to get updated default states
      await loadExistingData();
      
      // Update the selected board in wizard data if no board is selected
      if (!data.boardId) {
        updateData({ 
          boardId: board.board_id,
          boardName: board.board_name 
        });
      }
      
      toast.success(t('ticketingConfigStep.boards.toasts.defaultUpdated', {
        defaultValue: 'Default board updated successfully'
      }));
    } catch (error) {
      handleError(error, t('ticketingConfigStep.boards.errors.defaultUpdate', {
        defaultValue: 'Failed to set default board'
      }));
    }
  };

  const resetCategoryDeleteState = () => {
    setCategoryToDelete(null);
    setCategoryDeleteValidation(null);
    setIsCategoryDeleteValidating(false);
    setIsCategoryDeleteProcessing(false);
  };

  const runCategoryDeleteValidation = useCallback(async (categoryId: string) => {
    setIsCategoryDeleteValidating(true);
    try {
      const result = await preCheckDeletion('category', categoryId);
      setCategoryDeleteValidation(result);
    } catch (error) {
      console.error('Error validating category deletion:', error);
      setCategoryDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketingConfigStep.common.errors.validateDeletion', {
          defaultValue: 'Failed to validate deletion. Please try again.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsCategoryDeleteValidating(false);
    }
  }, []);

  const openCategoryDeleteDialog = (categoryId: string) => {
    const category = data.categories.find(cat => cat.category_id === categoryId);
    setCategoryToDelete({
      id: categoryId,
      name: category?.category_name || t('ticketingConfigStep.categories.delete.fallbackEntity', {
        defaultValue: 'this category'
      })
    });
    void runCategoryDeleteValidation(categoryId);
  };

  const confirmDeleteCategory = async () => {
    if (!categoryToDelete) return;
    try {
      setIsCategoryDeleteProcessing(true);
      const result = await deleteReferenceDataItem('categories', categoryToDelete.id);
      if (!result.success) {
        setCategoryDeleteValidation({
          ...result,
          message: result.messageKey
            ? tTickets(result.messageKey, { defaultValue: result.message, ...result.messageParams })
            : result.message,
        });
        return;
      }

      updateData({
        categories: data.categories.filter(cat => cat.category_id !== categoryToDelete.id)
      });

      if (categoryToDelete.name) {
        setImportedCategories(prev => prev.filter(name => name !== categoryToDelete.name));
      }

      loadExistingData();
      toast.success(t('ticketingConfigStep.categories.toasts.deleted', {
        defaultValue: 'Category deleted successfully'
      }));
      resetCategoryDeleteState();
    } catch (error) {
      console.error('Error deleting category:', error);
      setCategoryDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketingConfigStep.categories.errors.delete', {
          defaultValue: 'Failed to delete category.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsCategoryDeleteProcessing(false);
    }
  };

  const resetStatusDeleteState = () => {
    setStatusToDelete(null);
    setStatusDeleteValidation(null);
    setIsStatusDeleteValidating(false);
    setIsStatusDeleteProcessing(false);
  };

  const runStatusDeleteValidation = useCallback(async (statusId: string) => {
    setIsStatusDeleteValidating(true);
    try {
      const result = await preCheckDeletion('status', statusId);
      setStatusDeleteValidation(result);
    } catch (error) {
      console.error('Error validating status deletion:', error);
      setStatusDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketingConfigStep.common.errors.validateDeletion', {
          defaultValue: 'Failed to validate deletion. Please try again.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsStatusDeleteValidating(false);
    }
  }, []);

  const openStatusDeleteDialog = (statusId: string) => {
    const status = (data.statuses || []).find(s => s.status_id === statusId);
    setStatusToDelete({
      id: statusId,
      name: status?.name || t('ticketingConfigStep.statuses.delete.fallbackEntity', {
        defaultValue: 'this status'
      })
    });
    void runStatusDeleteValidation(statusId);
  };

  const confirmDeleteStatus = async () => {
    if (!statusToDelete) return;
    try {
      setIsStatusDeleteProcessing(true);
      const result = await deleteReferenceDataItem('statuses', statusToDelete.id);
      if (!result.success) {
        setStatusDeleteValidation(result);
        return;
      }

      setImportedStatuses(prev => prev.filter(s => s.status_id !== statusToDelete.id));
      updateData({
        statuses: (data.statuses || []).filter(s => s.status_id !== statusToDelete.id)
      });

      loadExistingData();
      toast.success(t('ticketingConfigStep.statuses.toasts.deleted', {
        defaultValue: 'Status deleted successfully'
      }));
      resetStatusDeleteState();
    } catch (error) {
      console.error('Error deleting status:', error);
      setStatusDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketingConfigStep.statuses.errors.delete', {
          defaultValue: 'Failed to delete status.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsStatusDeleteProcessing(false);
    }
  };

  const resetPriorityDeleteState = () => {
    setPriorityToDelete(null);
    setPriorityDeleteValidation(null);
    setIsPriorityDeleteValidating(false);
    setIsPriorityDeleteProcessing(false);
  };

  const runPriorityDeleteValidation = useCallback(async (priorityId: string) => {
    setIsPriorityDeleteValidating(true);
    try {
      const result = await validatePriorityDeletion(priorityId);
      setPriorityDeleteValidation(result);
    } catch (error) {
      console.error('Error validating priority deletion:', error);
      setPriorityDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketingConfigStep.common.errors.validateDeletion', {
          defaultValue: 'Failed to validate deletion. Please try again.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsPriorityDeleteValidating(false);
    }
  }, []);

  const openPriorityDeleteDialog = (priorityId: string) => {
    const priority = data.priorities.find(p => typeof p === 'object' && p.priority_id === priorityId);
    const priorityName = typeof priority === 'object'
      ? priority.priority_name
      : t('ticketingConfigStep.priorities.delete.fallbackEntity', {
          defaultValue: 'this priority'
        });
    setPriorityToDelete({
      id: priorityId,
      name: priorityName
    });
    void runPriorityDeleteValidation(priorityId);
  };

  const confirmDeletePriority = async () => {
    if (!priorityToDelete) return;
    try {
      setIsPriorityDeleteProcessing(true);
      const result = await deletePriority(priorityToDelete.id);
      if (!result.success) {
        setPriorityDeleteValidation(result);
        return;
      }

      const priorityToRemove = data.priorities.find(p =>
        (typeof p === 'object' && p.priority_id === priorityToDelete.id)
      );

      if (priorityToRemove && typeof priorityToRemove === 'object') {
        setImportedPriorities(prev => prev.filter(p => p.priority_id !== priorityToDelete.id));
        updateData({
          priorities: data.priorities.filter(p =>
            !(typeof p === 'object' && p.priority_id === priorityToDelete.id)
          )
        });
      }

      loadExistingData();
      toast.success(t('ticketingConfigStep.priorities.toasts.deleted', {
        defaultValue: 'Priority deleted successfully'
      }));
      resetPriorityDeleteState();
    } catch (error) {
      console.error('Error deleting priority:', error);
      setPriorityDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketingConfigStep.priorities.errors.delete', {
          defaultValue: 'Failed to delete priority.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsPriorityDeleteProcessing(false);
    }
  };

  const setDefaultStatus = async (statusId: string) => {
    try {
      const status = importedStatuses.find(s => s.status_id === statusId);
      if (!status) return;
      
      // Don't allow removing default status - at least one status must be default
      if (status.is_default) {
        toast.error(t('ticketingConfigStep.statuses.errors.defaultRequired', {
          defaultValue: 'At least one status must be set as default'
        }), {
          duration: 3000
        });
        return;
      }
      
      // Don't allow closed statuses to be default
      if (status.is_closed) {
        toast.error(t('ticketingConfigStep.statuses.errors.closedCannotBeDefault', {
          defaultValue: 'Closed statuses cannot be set as default'
        }));
        return;
      }
      
      // Update status to be default (this will automatically unset others)
      const boardIdForStatus = status.board_id || effectiveStatusBoardId;
      if (!boardIdForStatus) {
        toast.error(t('ticketingConfigStep.statuses.errors.selectBoardForDefault', {
          defaultValue: 'Select or create a board before changing status defaults.'
        }));
        return;
      }
      const result = await updateBoardTicketStatus(boardIdForStatus, statusId, { is_default: true });
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      
      // Refresh data from server to get updated default states
      await loadExistingData();
      
      toast.success(t('ticketingConfigStep.statuses.toasts.defaultUpdated', {
        defaultValue: 'Default status updated successfully'
      }));
    } catch (error) {
      handleError(error, t('ticketingConfigStep.statuses.errors.defaultUpdate', {
        defaultValue: 'Failed to set default status'
      }));
    }
  };

  // Import dialogs: show a loading line while fetching, and an informational
  // "already imported" message instead of a bare table header when nothing is left.
  const importLoadingText = t('ticketingConfigStep.common.import.loading', {
    defaultValue: 'Loading available items...'
  });
  const isBoardsImportEmpty = !isLoadingAvailable.boards && availableBoards.length === 0;
  const isCategoriesImportEmpty = !isLoadingAvailable.categories && availableCategories.length === 0;
  const isStatusesImportEmpty = !isLoadingAvailable.statuses && availableStatuses.length === 0;
  const isPrioritiesImportEmpty = !isLoadingAvailable.priorities && availablePriorities.length === 0;

  if (isLoadingData) {
    return (
      <div className="space-y-block">
        <div className="space-y-title">
          <h2 className="text-xl font-semibold">
            {t('ticketingConfigStep.header.title', {
              defaultValue: 'Configure ticketing system'
            })}
          </h2>
          <p className="text-sm text-gray-600">
            {t('ticketingConfigStep.loading.description', {
              defaultValue: 'Loading existing configuration...'
            })}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-field">
      <div className="space-y-title">
        <h2 className="text-xl font-semibold">
          {t('ticketingConfigStep.header.title', {
            defaultValue: 'Configure ticketing system'
          })}
        </h2>
        <p className="text-sm text-gray-600">
          {t('ticketingConfigStep.header.description', {
            defaultValue: 'Set up your support ticketing system. Import standard configurations or create your own.'
          })}
        </p>
      </div>

      {/* Ticket Numbering Section */}
      <div className="border rounded-lg">
        <button
          type="button"
          onClick={() => toggleSection('numbering')}
          className="w-full px-tile-x py-tile-y flex items-center justify-between text-left hover:bg-gray-50 transition-colors"
        >
          <div className="flex items-center gap-toolbar">
            <Settings className="w-5 h-5 text-gray-500" />
            <span className="font-medium">
              {t('ticketingConfigStep.numbering.title', {
                defaultValue: 'Ticket numbering'
              })}
            </span>
          </div>
          {expandedSections.numbering ? (
            <ChevronUp className="w-4 h-4 text-gray-500" />
          ) : (
            <ChevronDown className="w-4 h-4 text-gray-500" />
          )}
        </button>

        {expandedSections.numbering && (
          <div className="p-tile border-t space-y-field">
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                {t('ticketingConfigStep.numbering.description', {
                  defaultValue: 'Configure how ticket numbers are generated. Each ticket will have a unique identifier consisting of an optional prefix and a sequential number with optional zero-padding.'
                })}
              </AlertDescription>
            </Alert>
            
            <div className="grid grid-cols-3 gap-field">
              <div className="space-y-label">
                <Label htmlFor="ticketPrefix">
                  {t('ticketingConfigStep.numbering.fields.prefix.label', {
                    defaultValue: 'Ticket prefix'
                  })}
                </Label>
                <Input
                  id="ticketPrefix"
                  value={data.ticketPrefix ?? ''}
                  onChange={(e) => updateData({ ticketPrefix: e.target.value })}
                  placeholder={t('ticketingConfigStep.numbering.fields.prefix.placeholder', {
                    defaultValue: 'TK-'
                  })}
                />
                <p className="text-xs text-gray-500">
                  {t('ticketingConfigStep.numbering.fields.prefix.help', {
                    defaultValue: 'Optional. Leave empty for no prefix or enter a custom prefix (e.g., "TK-", "TICKET-")'
                  })}
                </p>
              </div>
              <div className="space-y-label">
                <Label htmlFor="ticketPaddingLength">
                  {t('ticketingConfigStep.numbering.fields.paddingLength.label', {
                    defaultValue: 'Padding length'
                  })}
                </Label>
                <NumericInput
                  id="ticketPaddingLength"
                  maxDecimals={0}
                  min={0}
                  max={10}
                  value={data.ticketPaddingLength ?? 6}
                  onChange={(value) => updateData({ ticketPaddingLength: value ?? 0 })}
                />
                <p className="text-xs text-gray-500">
                  {t('ticketingConfigStep.numbering.fields.paddingLength.help', {
                    defaultValue: 'Minimum total digits. E.g., 6 makes "1" become "000001"'
                  })}
                </p>
              </div>
              <div className="space-y-label">
                <Label htmlFor="ticketStartNumber">
                  {t('ticketingConfigStep.numbering.fields.startNumber.label', {
                    defaultValue: 'Starting number'
                  })}
                </Label>
                <NumericInput
                  id="ticketStartNumber"
                  maxDecimals={0}
                  min={1}
                  value={data.ticketStartNumber || 1}
                  onChange={(value) => updateData({ ticketStartNumber: value || 1 })}
                />
              </div>
            </div>
            
            <p className="text-xs text-gray-500">
              {t('ticketingConfigStep.numbering.example', {
                defaultValue: 'Example: {{value}}',
                // `?? 6` matches both the input's displayed default and what
                // saveTicketingSettings persists when the field is untouched;
                // an explicit 0 still means "no padding".
                value: `${data.ticketPrefix || ''}${String(data.ticketStartNumber || 1).padStart(data.ticketPaddingLength ?? 6, '0')}`
              })}
            </p>
          </div>
        )}
      </div>

      {/* Boards Section */}
      <div className="border rounded-lg">
        <button
          type="button"
          onClick={() => toggleSection('boards')}
          className="w-full px-tile-x py-tile-y flex items-center justify-between text-left hover:bg-gray-50 transition-colors"
        >
          <div className="flex items-center gap-toolbar">
            <Package className="w-5 h-5 text-gray-500" />
            <span className="font-medium">
              {t('ticketingConfigStep.boards.title', {
                defaultValue: 'Boards'
              })}
            </span>
            {!hasBoard() && (
              <span className="text-xs bg-destructive/10 text-destructive px-2 py-1 rounded">
                {t('common.states.required', {
                  defaultValue: 'Required'
                })}
              </span>
            )}
          </div>
          {expandedSections.boards ? (
            <ChevronUp className="w-4 h-4 text-gray-500" />
          ) : (
            <ChevronDown className="w-4 h-4 text-gray-500" />
          )}
        </button>

        {expandedSections.boards && (
          <div className="p-tile border-t space-y-field">
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                <p>
                  <span className="font-semibold">
                    {t('ticketingConfigStep.common.noteLabel', {
                      defaultValue: 'Note:'
                    })}
                  </span>{' '}
                  {t('ticketingConfigStep.boards.description', {
                    defaultValue: 'Boards help organize tickets by department, team, or workflow type. When clients create tickets through the client portal, they will automatically be assigned to the board marked as default.'
                  })}
                </p>
                {importedBoards.length > 1 && (
                  <p className="mt-text">
                    <span className="font-semibold">
                      {t('ticketingConfigStep.common.tipLabel', {
                        defaultValue: 'Tip:'
                      })}
                    </span>{' '}
                    {t('ticketingConfigStep.boards.tip', {
                      defaultValue: 'Click the star in the Default column to change which board is the default.'
                    })}
                  </p>
                )}
              </AlertDescription>
            </Alert>

            {/* Action Buttons - Moved to top */}
            <div className="flex gap-toolbar">
              <Button
                id="import-boards-button"
                type="button"
                variant="outline"
                onClick={() => toggleImportDialog('boards')}
                className="flex-1"
              >
                <Package className="w-4 h-4 mr-toolbar" />
                {t('ticketingConfigStep.boards.actions.import', {
                  defaultValue: 'Import from standard'
                })}
              </Button>
              <CreateButton
                id="add-board-button"
                type="button"
                variant="outline"
                onClick={() => setShowAddForms(prev => ({ ...prev, board: !prev.board }))}
                className="flex-1"
                label={t('ticketingConfigStep.boards.actions.add', { defaultValue: 'Add board' })}
              />
            </div>

            {/* Add New Board Form - Right under buttons */}
            {showAddForms.board && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-field">
                <h4 className="font-medium">
                  {t('ticketingConfigStep.boards.addForm.title', {
                    defaultValue: 'Add new board'
                  })}
                </h4>
                
                <div className="grid grid-cols-2 gap-field">
                  <div>
                    <Label htmlFor="new-board-name">
                      {t('ticketingConfigStep.boards.addForm.fields.name.label', {
                        defaultValue: 'Board name *'
                      })}
                    </Label>
                    <Input
                      id="new-board-name"
                      value={boardForm.name}
                      onChange={(e) => setBoardForm(prev => ({ ...prev, name: e.target.value }))}
                      placeholder={t('ticketingConfigStep.boards.addForm.fields.name.placeholder', {
                        defaultValue: 'Enter board name'
                      })}
                    />
                  </div>
                  <div>
                    <Label htmlFor="new-board-description">
                      {t('ticketingConfigStep.boards.addForm.fields.description.label', {
                        defaultValue: 'Description'
                      })}
                    </Label>
                    <Input
                      id="new-board-description"
                      value={boardForm.description}
                      onChange={(e) => setBoardForm(prev => ({ ...prev, description: e.target.value }))}
                      placeholder={t('ticketingConfigStep.boards.addForm.fields.description.placeholder', {
                        defaultValue: 'Enter description'
                      })}
                    />
                  </div>
                  <div>
                    <Label htmlFor="new-board-order">
                      {t('ticketingConfigStep.boards.addForm.fields.displayOrder.label', {
                        defaultValue: 'Display order'
                      })}
                    </Label>
                    <NumericInput
                      id="new-board-order"
                      placeholder={t('ticketingConfigStep.boards.addForm.fields.displayOrder.placeholder', {
                        defaultValue: 'Leave empty for auto-generate'
                      })}
                      maxDecimals={0}
                      min={0}
                      value={boardForm.displayOrder}
                      onChange={(displayOrder) => setBoardForm(prev => ({ ...prev, displayOrder }))}
                    />
                    <p className="text-xs text-muted-foreground mt-help">
                      {t('ticketingConfigStep.boards.addForm.fields.displayOrder.help', {
                        defaultValue: 'Controls the order in which boards appear in dropdown menus throughout the platform. Lower numbers appear first.'
                      })}
                    </p>
                  </div>
                </div>

                {/* ITIL Configuration */}
                <div className="border-t pt-block space-y-head">
                  <h4 className="font-medium text-gray-800">
                    {t('ticketingConfigStep.boards.addForm.configurationTitle', {
                      defaultValue: 'Board configuration'
                    })}
                  </h4>

                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-toolbar">
                      <Label htmlFor="board-itil-compliant">
                        {t('ticketingConfigStep.boards.addForm.fields.itil.label', {
                          defaultValue: 'Make this board ITIL compliant'
                        })}
                      </Label>
                      <button
                        type="button"
                        onClick={() => setShowItilInfoModal(true)}
                        className="text-gray-400 hover:text-gray-600 transition-colors"
                        title={t('ticketingConfigStep.itil.actions.openReference', {
                          defaultValue: 'View ITIL categories and priority matrix'
                        })}
                      >
                        <HelpCircle className="w-4 h-4" />
                      </button>
                    </div>
                    <Switch
                      id="board-itil-compliant"
                      checked={boardForm.isItilCompliant}
                      onCheckedChange={(checked) => setBoardForm(prev => ({ ...prev, isItilCompliant: checked }))}
                    />
                  </div>
                </div>

                <div className="flex gap-toolbar">
                  <Button
                    id="cancel-add-board-form"
                    variant="outline"
                    onClick={() => {
                      setShowAddForms(prev => ({ ...prev, board: false }));
                      setBoardForm({ name: '', description: '', displayOrder: undefined, isActive: true, isDefault: false, isItilCompliant: false });
                    }}
                    className="flex-1"
                  >
                    {t('common.actions.cancel', {
                      defaultValue: 'Cancel'
                    })}
                  </Button>
                  <Button
                    id="save-add-board-form"
                    onClick={async () => {
                      if (!boardForm.name.trim()) return;
                      
                      // Check if board already exists
                      if (importedBoards.some(ch => ch.board_name === boardForm.name)) {
                        toast.error(t('ticketingConfigStep.boards.errors.duplicate', {
                          defaultValue: 'Board already exists'
                        }));
                        return;
                      }
                      
                      try {
                        // Calculate the next display order if not provided or if already in use
                        let displayOrder = boardForm.displayOrder;
                        const maxOrder = importedBoards.reduce((max, ch) => 
                          Math.max(max, ch.display_order || 0), 0
                        );
                        
                        if (!displayOrder || displayOrder === 0) {
                          displayOrder = maxOrder + 1;
                        } else {
                          // Check if the provided order is already in use
                          const isOrderInUse = importedBoards.some(ch => ch.display_order === displayOrder);
                          if (isOrderInUse) {
                            displayOrder = maxOrder + 1;
                          }
                        }
                        
                        // Set as default if this is the first board
                        const isDefault = importedBoards.length === 0;
                        
                        // Create actual board in database
                        const createdBoard = await createBoard({
                          board_name: boardForm.name,
                          description: boardForm.description || '',
                          display_order: displayOrder,
                          is_inactive: false,
                          is_default: isDefault,
                          category_type: boardForm.isItilCompliant ? 'itil' : 'custom',
                          priority_type: boardForm.isItilCompliant ? 'itil' : 'custom'
                        });
                        if (isReturnedActionError(createdBoard)) {
                          toast.error(getErrorMessage(createdBoard));
                          return;
                        }
                        
                        // Add to imported boards list and sort by display_order
                        setImportedBoards(prev => {
                          const allBoards = [...prev, createdBoard].sort((a, b) => 
                            (a.display_order || 0) - (b.display_order || 0)
                          );
                          return allBoards;
                        });
                        
                        // Update wizard data if this is the first board
                        if (!data.boardId) {
                          updateData({
                            boardId: createdBoard.board_id,
                            boardName: createdBoard.board_name,
                            is_itil_compliant: boardForm.isItilCompliant
                          });
                        }
                        
                        // Reset and close
                        setBoardForm({ name: '', description: '', displayOrder: undefined, isActive: true, isDefault: false, isItilCompliant: false });
                        setShowAddForms(prev => ({ ...prev, board: false }));
                        
                        // Reload available boards for category creation
                        await loadAvailableBoards({ autoSelectWhenEmpty: false });
                      } catch (error) {
                        handleError(error, t('ticketingConfigStep.boards.errors.create', {
                          defaultValue: 'Failed to create board. Please try again.'
                        }));
                      }
                    }}
                    disabled={!boardForm.name.trim()}
                    className="flex-1"
                  >
                    {t('ticketingConfigStep.boards.actions.confirmAdd', {
                      defaultValue: 'Add board'
                    })}
                  </Button>
                </div>
              </div>
            )}

            {/* Import Dialog - Right under buttons */}
            {showImportDialogs.boards && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-block">
                <h4 className="font-medium">
                  {t('ticketingConfigStep.boards.import.title', {
                    defaultValue: 'Import standard boards'
                  })}
                </h4>
                
                {importResults.boards && importResults.boards.imported > 0 && (
                  <div
                    id="import-boards-success-banner"
                    className="rounded-md bg-success/10 border border-success/30 p-tile flex items-center gap-toolbar"
                  >
                    <CheckCircle className="w-4 h-4 text-success flex-shrink-0" />
                    <p className="text-sm text-success">
                      {importResults.boards.imported === 1
                        ? t('ticketingConfigStep.boards.import.success.one', {
                            defaultValue: 'Successfully imported 1 board.'
                          })
                        : t('ticketingConfigStep.boards.import.success.other', {
                            defaultValue: 'Successfully imported {{count}} boards.',
                            count: importResults.boards.imported
                          })}
                    </p>
                  </div>
                )}

                {importResults.boards && importResults.boards.skipped.length > 0 && (
                  <Alert
                    id="import-boards-skipped-alert"
                    variant={importResults.boards.imported === 0 ? 'destructive' : 'warning'}
                  >
                    <AlertDescription className="space-y-fact">
                      <p className="font-medium">
                        {importResults.boards.skipped.length === 1
                          ? t('ticketingConfigStep.boards.import.skipped.one', {
                              defaultValue: '1 board could not be imported:'
                            })
                          : t('ticketingConfigStep.boards.import.skipped.other', {
                              defaultValue: '{{count}} boards could not be imported:',
                              count: importResults.boards.skipped.length
                            })}
                      </p>
                      <ul className="list-disc list-inside space-y-title text-sm">
                        {importResults.boards.skipped.map((item, index) => (
                          <li key={`${item.name}-${index}`}>
                            <span className="font-medium">{item.name}</span>
                            {item.reason ? `: ${item.reason}` : ''}
                          </li>
                        ))}
                      </ul>
                    </AlertDescription>
                  </Alert>
                )}

                {isLoadingAvailable.boards ? (
                  <p className="text-sm text-muted-foreground">{importLoadingText}</p>
                ) : isBoardsImportEmpty ? (
                  <p id="import-boards-empty-state" className="text-sm text-muted-foreground">
                    {t('ticketingConfigStep.boards.import.empty', {
                      defaultValue: 'All standard boards are already imported.'
                    })}
                  </p>
                ) : (
                <div className="border rounded-lg overflow-hidden bg-white">
                  <div className="max-h-48 overflow-y-auto">
                    <table className="w-full">
                      <thead className="bg-gray-50 border-b sticky top-0 z-10">
                        <tr>
                          <th className="px-3 py-list-row">
                            <Checkbox
                              id="select-all-boards-checkbox"
                              checked={availableBoards.length > 0 && 
                                availableBoards.every(c => selectedBoards.includes(c.id))}
                              onChange={() => {
                                if (availableBoards.every(c => selectedBoards.includes(c.id))) {
                                  setSelectedBoards([]);
                                } else {
                                  setSelectedBoards(availableBoards.map(c => c.id));
                                }
                              }}
                              disabled={availableBoards.length === 0}
                            />
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.boards.table.headers.name', {
                              defaultValue: 'Name'
                            })}
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.boards.table.headers.default', {
                              defaultValue: 'Default'
                            })}
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.boards.table.headers.order', {
                              defaultValue: 'Order'
                            })}
                          </th>
                          <th className="px-3 py-list-row text-center text-sm font-medium text-gray-700">
                            <div className="flex items-center justify-center gap-1">
                              {t('ticketingConfigStep.boards.table.headers.itil', {
                                defaultValue: 'ITIL'
                              })}
                              <button
                                type="button"
                                onClick={() => setShowItilInfoModal(true)}
                                className="text-gray-400 hover:text-gray-600 transition-colors"
                                title={t('ticketingConfigStep.itil.actions.openReference', {
                                  defaultValue: 'View ITIL categories and priority matrix'
                                })}
                              >
                                <HelpCircle className="w-3 h-3" />
                              </button>
                            </div>
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {availableBoards.map((board, idx) => (
                          <tr key={board.id} className="hover:bg-gray-50">
                            <td className="px-3 py-list-row">
                              <Checkbox
                                id={`select-board-${board.id}-checkbox`}
                                checked={selectedBoards.includes(board.id)}
                                onChange={() => {
                                  if (selectedBoards.includes(board.id)) {
                                    setSelectedBoards(selectedBoards.filter(id => id !== board.id));
                                  } else {
                                    setSelectedBoards([...selectedBoards, board.id]);
                                  }
                                }}
                              />
                            </td>
                            <td className="px-3 py-list-row text-sm">{board.board_name}</td>
                            <td className="px-3 py-list-row text-center">
                              {board.is_default && <Star className="h-3.5 w-3.5 text-yellow-500 fill-yellow-500 inline" />}
                            </td>
                            <td className="px-3 py-list-row text-sm text-gray-600">{board.display_order || 0}</td>
                            <td className="px-3 py-list-row text-center">
                              <Switch
                                id={`itil-board-${board.id}-switch`}
                                checked={importBoardItilSettings[board.id] || false}
                                onCheckedChange={(checked) => {
                                  setImportBoardItilSettings(prev => ({
                                    ...prev,
                                    [board.id]: checked
                                  }));
                                }}
                                className="data-[state=checked]:bg-blue-500"
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
                )}

                <div className="flex gap-toolbar">
                  <Button
                    id="cancel-import-boards"
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setShowImportDialogs(prev => ({ ...prev, boards: false }));
                      setSelectedBoards([]);
                      setImportBoardItilSettings({});
                    }}
                    className="flex-1"
                  >
                    {t('common.actions.cancel', {
                      defaultValue: 'Cancel'
                    })}
                  </Button>
                  {!isBoardsImportEmpty && (
                    <Button
                      id="confirm-import-boards"
                      type="button"
                      onClick={handleImportBoards}
                      disabled={selectedBoards.length === 0 || isImporting.boards}
                      className="flex-1"
                    >
                      {isImporting.boards
                        ? t('ticketingConfigStep.common.actions.importing', {
                            defaultValue: 'Importing...'
                          })
                        : t('ticketingConfigStep.common.actions.importCount', {
                            defaultValue: 'Import ({{count}})',
                            count: selectedBoards.length
                          })}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {/* Existing Boards */}
            {(importedBoards.length > 0 || data.boardName) && (
              <div>
                <Label className="mb-label block">
                  {t('ticketingConfigStep.boards.current.title', {
                    defaultValue: 'Current boards'
                  })}
                </Label>
                <div className="border rounded-lg overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b">
                      <tr>
                        <th className="px-tile-x py-list-row text-left text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.boards.table.headers.name', {
                            defaultValue: 'Name'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.boards.table.headers.default', {
                            defaultValue: 'Default'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.boards.table.headers.order', {
                            defaultValue: 'Order'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.boards.table.headers.itil', {
                            defaultValue: 'ITIL'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.common.table.actions', {
                            defaultValue: 'Actions'
                          })}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="bg-white">
                      {importedBoards.map((board, idx) => (
                        <tr key={board.board_id}>
                          <td className="px-tile-x py-list-row text-sm">{board.board_name}</td>
                          <td className="px-tile-x py-list-row text-center">
                            <Button
                              id={`board-default-toggle-${idx}`}
                              data-board-id={board.board_id}
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setDefaultBoard(board.board_id)}
                              className="p-0.5 h-5 w-5"
                              title={board.is_default
                                ? t('ticketingConfigStep.boards.current.defaultTitle', {
                                    defaultValue: 'Default board'
                                  })
                                : t('ticketingConfigStep.boards.current.setDefaultTitle', {
                                    defaultValue: 'Set as default board'
                                  })}
                            >
                              <Star className={`h-3.5 w-3.5 ${board.is_default ? 'text-yellow-500 fill-yellow-500' : 'text-gray-400 hover:text-yellow-500'}`} />
                            </Button>
                          </td>
                          <td className="px-tile-x py-list-row text-center text-sm text-gray-600">{board.display_order || 0}</td>
                          <td className="px-tile-x py-list-row text-center">
                            {board.category_type === 'itil' && board.priority_type === 'itil' ? (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-primary/10 text-primary">
                                {t('ticketingConfigStep.boards.table.headers.itil', {
                                  defaultValue: 'ITIL'
                                })}
                              </span>
                            ) : (
                              <span className="text-gray-500 text-xs">-</span>
                            )}
                          </td>
                          <td className="px-tile-x py-list-row text-center">
                            <Button
                              id={`remove-board-${board.board_id}-button`}
                              data-board-id={board.board_id}
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => openBoardDeleteDialog(board.board_id)}
                              className="p-1 h-6 w-6"
                              title={t('ticketingConfigStep.boards.current.removeTitle', {
                                defaultValue: 'Remove board'
                              })}
                              disabled={board.is_default}
                            >
                              <Trash2 className={`h-3 w-3 ${board.is_default ? 'text-gray-300' : 'text-gray-500 hover:text-red-600'}`} />
                            </Button>
                          </td>
                        </tr>
                      ))}
                      {data.boardName && !importedBoards.some(c => c.board_name === data.boardName) && (
                        <tr>
                          <td className="px-tile-x py-list-row text-sm">{data.boardName}</td>
                          <td className="px-tile-x py-list-row text-center text-sm">-</td>
                          <td className="px-tile-x py-list-row text-center text-sm text-gray-600">1</td>
                          <td className="px-tile-x py-list-row text-center">
                            {data.is_itil_compliant ? (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-primary/10 text-primary">
                                {t('ticketingConfigStep.boards.table.headers.itil', {
                                  defaultValue: 'ITIL'
                                })}
                              </span>
                            ) : (
                              <span className="text-gray-500 text-xs">-</span>
                            )}
                          </td>
                          <td className="px-tile-x py-list-row text-center">-</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

          </div>
        )}
      </div>

      {/* Categories Section */}
      <div className="border rounded-lg">
        <button
          type="button"
          onClick={() => toggleSection('categories')}
          className="w-full px-tile-x py-tile-y flex items-center justify-between text-left hover:bg-gray-50 transition-colors"
          disabled={!hasBoard()}
        >
          <div className="flex items-center gap-toolbar">
            <Package className="w-5 h-5 text-gray-500" />
            <span className="font-medium">
              {t('ticketingConfigStep.categories.title', {
                defaultValue: 'Categories'
              })}
            </span>
            {!hasBoard() && (
              <span className="text-xs text-gray-500">
                {t('ticketingConfigStep.categories.requiresBoard', {
                  defaultValue: '(requires board)'
                })}
              </span>
            )}
          </div>
          {expandedSections.categories ? (
            <ChevronUp className="w-4 h-4 text-gray-500" />
          ) : (
            <ChevronDown className="w-4 h-4 text-gray-500" />
          )}
        </button>

        {expandedSections.categories && hasBoard() && (
          <div className="p-tile border-t space-y-field">
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                <span className="font-semibold">
                  {t('ticketingConfigStep.common.noteLabel', {
                    defaultValue: 'Note:'
                  })}
                </span>{' '}
                {t('ticketingConfigStep.categories.description', {
                  defaultValue: 'Categories help organize tickets by type of issue or request. You can create parent categories with subcategories for better organization. Examples include Technical Support (with subcategories like Hardware, Software, Network) or Service Requests.'
                })}
              </AlertDescription>
            </Alert>

            {/* Action Buttons - Moved to top */}
            <div className="flex gap-toolbar">
              <Button
                id="import-categories-button"
                type="button"
                variant="outline"
                onClick={() => toggleImportDialog('categories')}
                className="flex-1"
              >
                <Package className="w-4 h-4 mr-toolbar" />
                {t('ticketingConfigStep.categories.actions.import', {
                  defaultValue: 'Import from standard'
                })}
              </Button>
              <CreateButton
                id="add-category-button"
                type="button"
                variant="outline"
                onClick={() => setShowAddForms(prev => ({ ...prev, category: !prev.category }))}
                className="flex-1"
                label={t('ticketingConfigStep.categories.actions.add', { defaultValue: 'Add category' })}
              />
            </div>

            {/* Add New Category Form - Right under buttons */}
            {showAddForms.category && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-field">
                <h4 className="font-medium">
                  {t('ticketingConfigStep.categories.addForm.title', {
                    defaultValue: 'Add new category'
                  })}
                </h4>
                
                <div className="grid grid-cols-2 gap-field">
                  <div>
                    <Label htmlFor="new-category-name">
                      {t('ticketingConfigStep.categories.addForm.fields.name.label', {
                        defaultValue: 'Category name *'
                      })}
                    </Label>
                    <Input
                      id="new-category-name"
                      value={categoryForm.name}
                      onChange={(e) => setCategoryForm(prev => ({ ...prev, name: e.target.value }))}
                      placeholder={t('ticketingConfigStep.categories.addForm.fields.name.placeholder', {
                        defaultValue: 'Enter category name'
                      })}
                    />
                  </div>
                  <div>
                    <Label htmlFor="new-category-board">
                      {t('ticketingConfigStep.categories.addForm.fields.board.label', {
                        defaultValue: 'Target board *'
                      })}
                    </Label>
                    <CustomSelect
                      id="new-category-board-select"
                      value={categoryForm.boardId}
                      onValueChange={(value) => setCategoryForm(prev => ({ ...prev, boardId: value }))}
                      options={importedBoards.map(ch => ({
                        value: ch.board_id,
                        label: ch.board_name
                      }))}
                      placeholder={t('ticketingConfigStep.categories.addForm.fields.board.placeholder', {
                        defaultValue: 'Select a board'
                      })}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <Label htmlFor="new-category-parent">
                      {t('ticketingConfigStep.categories.addForm.fields.parent.label', {
                        defaultValue: 'Parent category'
                      })}
                    </Label>
                    <CustomSelect
                      id="new-category-parent-select"
                      value={categoryForm.parentCategory || 'none'}
                      onValueChange={(value) => setCategoryForm(prev => ({ 
                        ...prev, 
                        parentCategory: value === 'none' ? '' : value 
                      }))}
                      options={[
                        {
                          value: 'none',
                          label: t('ticketingConfigStep.categories.addForm.fields.parent.noneOption', {
                            defaultValue: 'None (top-level category)'
                          })
                        },
                        ...data.categories
                          .filter(cat => !cat.parent_category && cat.board_id === categoryForm.boardId)
                          .map(cat => ({
                            value: cat.category_id,
                            label: cat.category_name
                          }))
                      ]}
                      placeholder={t('ticketingConfigStep.categories.addForm.fields.parent.placeholder', {
                        defaultValue: 'Select parent category'
                      })}
                      className="w-full"
                      disabled={!categoryForm.boardId}
                    />
                  </div>
                  <div>
                    <Label htmlFor="new-category-order">
                      {t('ticketingConfigStep.categories.addForm.fields.displayOrder.label', {
                        defaultValue: 'Display order'
                      })}
                    </Label>
                    <NumericInput
                      id="new-category-order"
                      placeholder={t('ticketingConfigStep.categories.addForm.fields.displayOrder.placeholder', {
                        defaultValue: 'Leave empty for auto-generate'
                      })}
                      maxDecimals={0}
                      min={0}
                      value={categoryForm.displayOrder}
                      onChange={(displayOrder) => setCategoryForm(prev => ({ ...prev, displayOrder }))}
                    />
                    <p className="text-xs text-muted-foreground mt-help">
                      {t('ticketingConfigStep.categories.addForm.fields.displayOrder.help', {
                        defaultValue: 'Controls the order in which categories appear in dropdown menus throughout the platform. Lower numbers appear first.'
                      })}
                    </p>
                  </div>
                </div>

                <div className="flex gap-toolbar">
                  <Button
                    id="cancel-add-category-form"
                    variant="outline"
                    onClick={() => {
                      setShowAddForms(prev => ({ ...prev, category: false }));
                      setCategoryForm({ name: '', parentCategory: '', displayOrder: undefined, boardId: '' });
                    }}
                    className="flex-1"
                  >
                    {t('common.actions.cancel', {
                      defaultValue: 'Cancel'
                    })}
                  </Button>
                  <Button
                    id="save-add-category-form"
                    onClick={addCategory}
                    disabled={!categoryForm.name.trim() || !categoryForm.boardId}
                    className="flex-1"
                  >
                    {t('ticketingConfigStep.categories.actions.confirmAdd', {
                      defaultValue: 'Add category'
                    })}
                  </Button>
                </div>
              </div>
            )}

            {/* Import Dialog - Right under buttons */}
            {showImportDialogs.categories && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-field">
                <h4 className="font-medium">
                  {t('ticketingConfigStep.categories.import.title', {
                    defaultValue: 'Import standard categories'
                  })}
                </h4>
                
                {importResults.categories && importResults.categories.imported > 0 && (
                  <div className="rounded-md bg-success/10 border border-success/30 p-tile flex items-center gap-toolbar">
                    <CheckCircle className="w-4 h-4 text-success flex-shrink-0" />
                    <p className="text-sm text-success">
                      {importResults.categories.imported === 1
                        ? t('ticketingConfigStep.categories.import.success.one', {
                            defaultValue: 'Successfully imported 1 category.'
                          })
                        : t('ticketingConfigStep.categories.import.success.other', {
                            defaultValue: 'Successfully imported {{count}} categories.',
                            count: importResults.categories.imported
                          })}
                    </p>
                  </div>
                )}

                {/* Board Selection */}
                <div className="space-y-label">
                  <Label className="text-sm font-medium">
                    {t('ticketingConfigStep.categories.import.targetBoard.label', {
                      defaultValue: 'Target board *'
                    })}
                  </Label>
                  <CustomSelect
                    id="import-category-target-select"
                    value={importTargetBoard}
                    onValueChange={setImportTargetBoard}
                    options={[
                      // R2: an ITIL board already owns its copy of the standard ITIL set and takes
                      // no other category, so it is not an import target — the same filter the
                      // Categories settings dialog applies. The action refuses one anyway.
                      ...importedBoards
                        .filter(ch => ch.category_type !== 'itil')
                        .map(ch => ({
                          value: ch.board_id,
                          label: ch.board_name
                        }))
                    ]}
                    placeholder={t('ticketingConfigStep.categories.import.targetBoard.placeholder', {
                      defaultValue: 'Select a board for imported categories'
                    })}
                    className="w-full"
                  />
                  <p className="text-xs text-gray-600">
                    {t('ticketingConfigStep.categories.import.targetBoard.help', {
                      defaultValue: 'All imported categories will be assigned to this board'
                    })}
                  </p>
                </div>

                {isLoadingAvailable.categories ? (
                  <p className="text-sm text-muted-foreground">{importLoadingText}</p>
                ) : isCategoriesImportEmpty ? (
                  <p id="import-categories-empty-state" className="text-sm text-muted-foreground">
                    {t('ticketingConfigStep.categories.import.empty', {
                      defaultValue: 'This board already has all the standard categories.'
                    })}
                  </p>
                ) : (
                <div className="border rounded-lg overflow-hidden bg-white">
                  <div className="max-h-48 overflow-y-auto">
                    <table className="w-full">
                      <thead className="bg-gray-50 border-b sticky top-0 z-10">
                        <tr>
                          <th className="px-3 py-list-row">
                            <Checkbox
                              id="select-all-categories-checkbox"
                              checked={availableCategories.length > 0 && 
                                availableCategories.every(c => selectedCategories.includes(c.id))}
                              onChange={() => {
                                if (availableCategories.every(c => selectedCategories.includes(c.id))) {
                                  setSelectedCategories([]);
                                } else {
                                  setSelectedCategories(availableCategories.map(c => c.id));
                                }
                              }}
                              disabled={availableCategories.length === 0}
                            />
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.categories.table.headers.name', {
                              defaultValue: 'Name'
                            })}
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.categories.table.headers.order', {
                              defaultValue: 'Order'
                            })}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {(() => {
                          // Organize categories hierarchically: parents first, then their children
                          const parentCategories = availableCategories
                            .filter(c => !c.parent_category_uuid)
                            .sort((a, b) => (a.display_order || 0) - (b.display_order || 0));
                          const hierarchicalCategories: any[] = [];
                          
                          parentCategories.forEach(parent => {
                            hierarchicalCategories.push(parent);
                            // Add children immediately after parent, sorted by display order
                            const children = availableCategories
                              .filter(c => c.parent_category_uuid === parent.id)
                              .sort((a, b) => (a.display_order || 0) - (b.display_order || 0));
                            hierarchicalCategories.push(...children);
                          });
                          
                          return hierarchicalCategories.map((category, idx) => {
                            const isSubcategory = !!category.parent_category_uuid;
                            const parentNotSelected = isSubcategory && !selectedCategories.includes(category.parent_category_uuid);
                            
                            // For subcategories, calculate their order within the parent
                            let displayOrder;
                            if (isSubcategory) {
                              const siblingSubcategories = hierarchicalCategories
                                .filter(cat => cat.parent_category_uuid === category.parent_category_uuid);
                              displayOrder = siblingSubcategories.findIndex(cat => cat.id === category.id) + 1;
                            } else {
                              displayOrder = category.display_order || 0;
                            }
                            
                            return (
                              <tr key={category.id} className="hover:bg-gray-50">
                                <td className="px-3 py-list-row">
                                  <div className="flex items-center gap-1">
                                    <Checkbox
                                      id={`select-category-${category.id}-checkbox`}
                                      checked={selectedCategories.includes(category.id)}
                                      onChange={() => {
                                        if (selectedCategories.includes(category.id)) {
                                          setSelectedCategories(selectedCategories.filter(id => id !== category.id));
                                        } else {
                                          // If selecting a subcategory, automatically select its parent
                                          if (isSubcategory && !selectedCategories.includes(category.parent_category_uuid)) {
                                            setSelectedCategories([...selectedCategories, category.parent_category_uuid, category.id]);
                                          } else {
                                            setSelectedCategories([...selectedCategories, category.id]);
                                          }
                                        }
                                      }}
                                    />
                                    {parentNotSelected && selectedCategories.includes(category.id) && (
                                      <div title={t('ticketingConfigStep.categories.import.parentAutoSelectTitle', {
                                        defaultValue: 'Parent category will be automatically selected'
                                      })}>
                                        <AlertTriangle className="h-3 w-3 text-orange-600" />
                                      </div>
                                    )}
                                  </div>
                                </td>
                                <td className="px-3 py-list-row text-sm">
                                  {isSubcategory && (
                                    <CornerDownRight className="inline-block h-3 w-3 ml-4 mr-1 text-gray-400" />
                                  )}
                                  <span className={isSubcategory ? '' : 'font-semibold'}>
                                    {category.category_name}
                                  </span>
                                </td>
                                <td className="px-3 py-list-row text-sm">
                                  {isSubcategory ? (
                                    <div className="flex items-center pl-4">
                                      <CornerDownRight className="h-3 w-3 text-muted-foreground mr-1" />
                                      <span className="text-gray-500 text-xs bg-gray-100 px-1.5 py-0.5 rounded">
                                        {displayOrder}
                                      </span>
                                    </div>
                                  ) : (
                                    <span className="text-gray-700 font-semibold">{displayOrder}</span>
                                  )}
                                </td>
                              </tr>
                            );
                          });
                        })()}
                      </tbody>
                    </table>
                  </div>
                </div>
                )}

                <div className="flex gap-toolbar">
                  <Button
                    id="cancel-import-categories"
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setShowImportDialogs(prev => ({ ...prev, categories: false }));
                      setSelectedCategories([]);
                      setImportTargetBoard('');
                    }}
                    className="flex-1"
                  >
                    {t('common.actions.cancel', {
                      defaultValue: 'Cancel'
                    })}
                  </Button>
                  {!isCategoriesImportEmpty && (
                    <Button
                      id="confirm-import-categories"
                      type="button"
                      onClick={handleImportCategories}
                      disabled={selectedCategories.length === 0 || !importTargetBoard || isImporting.categories}
                      className="flex-1"
                    >
                      {isImporting.categories
                        ? t('ticketingConfigStep.common.actions.importing', {
                            defaultValue: 'Importing...'
                          })
                        : t('ticketingConfigStep.common.actions.importCount', {
                            defaultValue: 'Import ({{count}})',
                            count: selectedCategories.length
                          })}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {/* Existing Categories */}
            {currentCategories.length > 0 && (
              <div>
                <Label className="mb-label block">
                  {t('ticketingConfigStep.categories.current.title', {
                    defaultValue: 'Current categories ({{count}} total)',
                    count: currentCategories.length
                  })}
                </Label>
                <div className="border rounded-lg overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b">
                      <tr>
                        <th className="px-tile-x py-list-row text-left text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.categories.table.headers.name', {
                            defaultValue: 'Name'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.categories.table.headers.order', {
                            defaultValue: 'Order'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.common.table.actions', {
                            defaultValue: 'Actions'
                          })}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="bg-white">
                      {(() => {
                        // Log to help debug
                        const stringCategories = data.categories.filter(cat => typeof cat === 'string');
                        const invalidCategories = data.categories.filter(cat => typeof cat === 'object' && !cat.category_id);
                        
                        if (stringCategories.length > 0) {
                          console.warn('Found string categories:', stringCategories);
                        }
                        if (invalidCategories.length > 0) {
                          console.warn('Found categories without IDs:', invalidCategories);
                        }
                        
                        // Sort categories hierarchically: parents first, then their children
                        const sortedCategories = [...currentCategories].sort((a, b) => {
                          // Parent categories first
                          if (!a.parent_category && b.parent_category) return -1;
                          if (a.parent_category && !b.parent_category) return 1;
                          
                          // If both are parents or both are children, sort by display order
                          return (a.display_order || 0) - (b.display_order || 0);
                        });
                        
                        // Create a hierarchical list
                        const hierarchicalCategories: ITicketCategory[] = [];
                        const parentCategories = sortedCategories.filter(c => !c.parent_category);
                        
                        parentCategories.forEach(parent => {
                          hierarchicalCategories.push(parent);
                          // Add children of this parent
                          const children = sortedCategories.filter(c => c.parent_category === parent.category_id);
                          hierarchicalCategories.push(...children);
                        });
                        
                        return hierarchicalCategories.map((category, idx) => {
                          const isSubcategory = category.parent_category ? true : false;
                          // Find parent category name if this is a subcategory
                          const parentCategory = isSubcategory 
                            ? data.categories.find(c => c.category_id === category.parent_category)
                            : null;
                          
                          // For subcategories, calculate their order within the parent
                          let displayOrder;
                          if (isSubcategory) {
                            const siblingSubcategories = hierarchicalCategories
                              .filter(cat => cat.parent_category === category.parent_category)
                              .sort((a, b) => (a.display_order || 0) - (b.display_order || 0));
                            displayOrder = siblingSubcategories.findIndex(cat => cat.category_id === category.category_id) + 1;
                          } else {
                            displayOrder = category.display_order || 0;
                          }
                          
                          return (
                            <tr key={category.category_id}>
                              <td className="px-tile-x py-list-row text-sm">
                                {isSubcategory && (
                                  <CornerDownRight className="inline-block h-3 w-3 ml-8 mr-1 text-gray-400" />
                                )}
                                <span className={isSubcategory ? '' : 'font-semibold'}>
                                  {category.category_name}
                                </span>
                              </td>
                              <td className="px-tile-x py-list-row text-sm">
                                {isSubcategory ? (
                                  <div className="flex items-center justify-center">
                                    <CornerDownRight className="h-3 w-3 text-muted-foreground mr-1 ml-12" />
                                    <span className="text-gray-500 text-xs bg-gray-100 px-1.5 py-0.5 rounded">
                                      {displayOrder}
                                    </span>
                                  </div>
                                ) : (
                                  <div className="text-center">
                                    <span className="text-gray-700 font-semibold">{displayOrder}</span>
                                  </div>
                                )}
                              </td>
                              <td className="px-tile-x py-list-row text-center">
                                <Button
                                  id={`remove-category-${category.category_id}-button`}
                                  data-category-id={category.category_id}
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => openCategoryDeleteDialog(category.category_id)}
                                  className="p-1 h-6 w-6"
                                  title={t('ticketingConfigStep.categories.current.removeTitle', {
                                    defaultValue: 'Remove category'
                                  })}
                                >
                                  <Trash2 className="h-3 w-3 text-gray-500 hover:text-red-600" />
                                </Button>
                              </td>
                            </tr>
                          );
                        });
                      })()}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

          </div>
        )}
      </div>

      {/* Statuses Section */}
      <div className="border rounded-lg">
        <button
          type="button"
          onClick={() => toggleSection('statuses')}
          className="w-full px-tile-x py-tile-y flex items-center justify-between text-left hover:bg-gray-50 transition-colors"
        >
          <div className="flex items-center gap-toolbar">
            <Package className="w-5 h-5 text-gray-500" />
            <span className="font-medium">
              {t('ticketingConfigStep.statuses.title', {
                defaultValue: 'Statuses'
              })}
            </span>
            {effectiveStatusBoardId && !statusesForSelectedBoard.some(s => s.is_default && !s.is_closed) && (
              <span className="text-xs bg-destructive/10 text-destructive px-2 py-1 rounded">
                {t('common.states.required', {
                  defaultValue: 'Required'
                })}
              </span>
            )}
          </div>
          {expandedSections.statuses ? (
            <ChevronUp className="w-4 h-4 text-gray-500" />
          ) : (
            <ChevronDown className="w-4 h-4 text-gray-500" />
          )}
        </button>

        {expandedSections.statuses && (
          <div className="p-tile border-t space-y-field">
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                <p>
                  <span className="font-semibold">
                    {t('ticketingConfigStep.common.noteLabel', {
                      defaultValue: 'Note:'
                    })}
                  </span>{' '}
                  {t('ticketingConfigStep.statuses.description', {
                    defaultValue: 'Statuses are configured per board. Select a board below to define the lifecycle for tickets on that board. The Default open status for the selected board is automatically assigned to new tickets created on that board.'
                  })}
                </p>
                {importedBoards.length > 1 && (
                  <p className="mt-text">
                    <span className="font-semibold">
                      {t('ticketingConfigStep.common.tipLabel', {
                        defaultValue: 'Tip:'
                      })}
                    </span>{' '}
                    {t('ticketingConfigStep.statuses.tip', {
                      defaultValue: 'Boards do not share statuses. Switch boards here to review or change each board\'s status set.'
                    })}
                  </p>
                )}
              </AlertDescription>
            </Alert>

            {importedBoards.length > 0 ? (
              <div className="max-w-sm">
                <Label htmlFor="status-board-selector">
                  {t('ticketingConfigStep.statuses.fields.board.label', {
                    defaultValue: 'Board'
                  })}
                </Label>
                <CustomSelect
                  id="status-board-selector"
                  value={effectiveStatusBoardId}
                  onValueChange={setSelectedStatusBoardId}
                  options={statusBoardOptions}
                  placeholder={t('ticketingConfigStep.statuses.fields.board.placeholder', {
                    defaultValue: 'Select board'
                  })}
                />
              </div>
            ) : (
              <Alert variant="warning">
                <AlertDescription>
                  {t('ticketingConfigStep.statuses.noBoardWarning', {
                    defaultValue: 'Create or import a board before configuring statuses. Each board needs its own open default status.'
                  })}
                </AlertDescription>
              </Alert>
            )}

            {/* Action Buttons - Moved to top */}
            <div className="flex gap-toolbar">
              <Button
                id="import-statuses-button"
                type="button"
                variant="outline"
                onClick={() => toggleImportDialog('statuses')}
                className="flex-1"
                disabled={!effectiveStatusBoardId}
              >
                <Package className="w-4 h-4 mr-toolbar" />
                {t('ticketingConfigStep.statuses.actions.import', {
                  defaultValue: 'Import from standard'
                })}
              </Button>
              <CreateButton
                id="add-status-button"
                type="button"
                variant="outline"
                onClick={() => {
                  // Always reset on open (not just on Cancel/Save) so a form
                  // closed by re-toggling this button never leaves stale
                  // values behind for the next status entered.
                  setShowAddForms(prev => {
                    const next = !prev.status;
                    if (next) {
                      setStatusForm({ name: '', isClosed: false, isDefault: false, displayOrder: undefined });
                    }
                    return { ...prev, status: next };
                  });
                }}
                className="flex-1"
                disabled={!effectiveStatusBoardId}
                label={t('ticketingConfigStep.statuses.actions.add', { defaultValue: 'Add status' })}
              />
            </div>

            {/* Add New Status Form - Right under buttons */}
            {showAddForms.status && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-field">
                <h4 className="font-medium">
                  {t('ticketingConfigStep.statuses.addForm.title', {
                    defaultValue: 'Add new status'
                  })}
                </h4>
                
                <div className="grid grid-cols-2 gap-field">
                  <div>
                    <Label htmlFor="new-status-name">
                      {t('ticketingConfigStep.statuses.addForm.fields.name.label', {
                        defaultValue: 'Status name *'
                      })}
                    </Label>
                    <Input
                      id="new-status-name"
                      value={statusForm.name}
                      onChange={(e) => setStatusForm(prev => ({ ...prev, name: e.target.value }))}
                      placeholder={t('ticketingConfigStep.statuses.addForm.fields.name.placeholder', {
                        defaultValue: 'Enter status name'
                      })}
                    />
                  </div>
                  <div>
                    <Label htmlFor="new-status-order">
                      {t('ticketingConfigStep.statuses.addForm.fields.displayOrder.label', {
                        defaultValue: 'Display order'
                      })}
                    </Label>
                    <NumericInput
                      id="new-status-order"
                      placeholder={t('ticketingConfigStep.statuses.addForm.fields.displayOrder.placeholder', {
                        defaultValue: 'Leave empty for auto-generate'
                      })}
                      maxDecimals={0}
                      min={0}
                      value={statusForm.displayOrder}
                      onChange={(displayOrder) => setStatusForm(prev => ({ ...prev, displayOrder }))}
                    />
                    <p className="text-xs text-muted-foreground mt-help">
                      {t('ticketingConfigStep.statuses.addForm.fields.displayOrder.help', {
                        defaultValue: 'Controls the order in which statuses appear in dropdown menus throughout the platform. Lower numbers appear first.'
                      })}
                    </p>
                  </div>
                  <div className="col-span-2">
                    <Label className="block mb-label">
                      {t('ticketingConfigStep.statuses.addForm.fields.state.label', {
                        defaultValue: 'Status type'
                      })}
                    </Label>
                    {/* Two explicit, always-visible options instead of a single
                        switch whose label flips — a flipping label made it easy
                        to create an "Open" status while thinking it was "Closed". */}
                    <div className="flex gap-toolbar">
                      <Button
                        id="status-type-open"
                        type="button"
                        size="sm"
                        variant={!statusForm.isClosed ? 'default' : 'outline'}
                        onClick={() => setStatusForm(prev => ({ ...prev, isClosed: false }))}
                      >
                        {t('ticketingConfigStep.statuses.addForm.fields.state.openLabel', {
                          defaultValue: 'Open status'
                        })}
                      </Button>
                      <Button
                        id="status-type-closed"
                        type="button"
                        size="sm"
                        variant={statusForm.isClosed ? 'default' : 'outline'}
                        onClick={() => setStatusForm(prev => ({ ...prev, isClosed: true }))}
                      >
                        {t('ticketingConfigStep.statuses.addForm.fields.state.closedLabel', {
                          defaultValue: 'Closed status'
                        })}
                      </Button>
                    </div>
                    <p className="text-xs text-gray-600 mt-help">
                      {statusForm.isClosed 
                        ? t('ticketingConfigStep.statuses.addForm.fields.state.closedHelp', {
                            defaultValue: 'This status indicates the ticket is resolved and closed'
                          })
                        : t('ticketingConfigStep.statuses.addForm.fields.state.openHelp', {
                            defaultValue: 'This status indicates the ticket is still open and needs attention'
                          })}
                    </p>
                  </div>
                </div>

                <div className="flex gap-toolbar">
                  <Button
                    id="cancel-add-status-form"
                    variant="outline"
                    onClick={() => {
                      setShowAddForms(prev => ({ ...prev, status: false }));
                      setStatusForm({ name: '', isClosed: false, isDefault: false, displayOrder: undefined });
                    }}
                    className="flex-1"
                  >
                    {t('common.actions.cancel', {
                      defaultValue: 'Cancel'
                    })}
                  </Button>
                  <Button
                    id="save-add-status-form"
                    onClick={async () => {
                      if (!statusForm.name.trim()) return;
                      
                      // Check if status already exists
                      if (statusesForSelectedBoard.some(s => s.name === statusForm.name)) {
                        toast.error(t('ticketingConfigStep.statuses.errors.duplicate', {
                          defaultValue: 'Status already exists'
                        }));
                        return;
                      }
                      
                      try {
                        const activeBoardId = effectiveStatusBoardId;
                        if (!activeBoardId) {
                          toast.error(t('ticketingConfigStep.statuses.errors.selectBoardForAdd', {
                            defaultValue: 'Select or create a board before adding statuses.'
                          }));
                          return;
                        }

                        // Calculate the next order number if not provided or if already in use
                        let orderNumber = statusForm.displayOrder;
                        const maxOrder = statusesForSelectedBoard.reduce((max, status) => 
                          Math.max(max, status.order_number || 0), 0
                        );
                        
                        if (!orderNumber || orderNumber === 0) {
                          orderNumber = maxOrder + 1;
                        } else {
                          // Check if the provided order is already in use
                          const isOrderInUse = statusesForSelectedBoard.some(s => s.order_number === orderNumber);
                          if (isOrderInUse) {
                            const requestedOrder = orderNumber;
                            orderNumber = maxOrder + 1;
                            // Don't silently reassign the order the user typed —
                            // this was previously invisible and produced
                            // surprising values (e.g. typing "1" but the saved
                            // status showing order 60).
                            toast(t('ticketingConfigStep.statuses.addForm.fields.displayOrder.reassigned', {
                              defaultValue: 'Display order {{requested}} is already used on this board, so {{assigned}} was used instead.',
                              requested: requestedOrder,
                              assigned: orderNumber
                            }), { icon: '⚠️', duration: 5000 });
                          }
                        }

                        // Set as default if this is the first open status
                        const hasDefaultOpenStatus = statusesForSelectedBoard.some(s => s.is_default && !s.is_closed);
                        const isDefault = !statusForm.isClosed && !hasDefaultOpenStatus;
                        
                        // Create actual status in database
                        const createdStatus = await createBoardTicketStatus(activeBoardId, {
                          name: statusForm.name,
                          is_closed: statusForm.isClosed,
                          is_default: isDefault,
                          order_number: orderNumber
                        });
                        if (isReturnedActionError(createdStatus)) {
                          toast.error(getErrorMessage(createdStatus));
                          return;
                        }
                        
                        // Add to imported statuses list, sorted by order_number
                        setImportedStatuses(prev => {
                          const allImported = [...prev, createdStatus].sort((a, b) => 
                            (a.order_number || 0) - (b.order_number || 0)
                          );
                          return allImported;
                        });
                        
                        // Track all statuses in form data, sorted by order_number
                        const allStatuses = [...(data.statuses || []), createdStatus].sort((a, b) => 
                          (a.order_number || 0) - (b.order_number || 0)
                        );
                        updateData({ statuses: allStatuses });
                        
                        // Reset and close
                        setStatusForm({ name: '', isClosed: false, isDefault: false, displayOrder: undefined });
                        setShowAddForms(prev => ({ ...prev, status: false }));
                      } catch (error) {
                        handleError(error, t('ticketingConfigStep.statuses.errors.create', {
                          defaultValue: 'Failed to create status. Please try again.'
                        }));
                      }
                    }}
                    disabled={!statusForm.name.trim()}
                    className="flex-1"
                  >
                    {t('ticketingConfigStep.statuses.actions.confirmAdd', {
                      defaultValue: 'Add status'
                    })}
                  </Button>
                </div>
              </div>
            )}

            {/* Import Dialog - Right under buttons */}
            {showImportDialogs.statuses && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-block">
                <h4 className="font-medium">
                  {t('ticketingConfigStep.statuses.import.title', {
                    defaultValue: 'Import standard statuses'
                  })}
                </h4>
                {selectedStatusBoard && (
                  <p className="text-sm text-gray-600">
                    {t('ticketingConfigStep.statuses.import.targetBoard', {
                      defaultValue: 'Importing into {{boardName}}.',
                      boardName: selectedStatusBoard.board_name
                    })}
                  </p>
                )}
                
                {importResults.statuses && importResults.statuses.imported > 0 && (
                  <div className="rounded-md bg-success/10 border border-success/30 p-tile flex items-center gap-toolbar">
                    <CheckCircle className="w-4 h-4 text-success flex-shrink-0" />
                    <p className="text-sm text-success">
                      {importResults.statuses.imported === 1
                        ? t('ticketingConfigStep.statuses.import.success.one', {
                            defaultValue: 'Successfully imported 1 status.'
                          })
                        : t('ticketingConfigStep.statuses.import.success.other', {
                            defaultValue: 'Successfully imported {{count}} statuses.',
                            count: importResults.statuses.imported
                          })}
                    </p>
                  </div>
                )}

                {isLoadingAvailable.statuses ? (
                  <p className="text-sm text-muted-foreground">{importLoadingText}</p>
                ) : isStatusesImportEmpty ? (
                  <p id="import-statuses-empty-state" className="text-sm text-muted-foreground">
                    {t('ticketingConfigStep.statuses.import.empty', {
                      defaultValue: 'This board already has all the standard statuses.'
                    })}
                  </p>
                ) : (
                <div className="border rounded-lg overflow-hidden bg-white">
                  <div className="max-h-48 overflow-y-auto">
                    <table className="w-full">
                      <thead className="bg-gray-50 border-b sticky top-0 z-10">
                        <tr>
                          <th className="px-3 py-list-row">
                            <Checkbox
                              id="select-all-statuses-checkbox"
                              checked={availableStatuses.length > 0 && 
                                availableStatuses.every(s => selectedStatuses.includes(s.standard_status_id))}
                              onChange={() => {
                                if (availableStatuses.every(s => selectedStatuses.includes(s.standard_status_id))) {
                                  setSelectedStatuses([]);
                                } else {
                                  setSelectedStatuses(availableStatuses.map(s => s.standard_status_id));
                                }
                              }}
                              disabled={availableStatuses.length === 0}
                            />
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.statuses.table.headers.name', {
                              defaultValue: 'Name'
                            })}
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.statuses.table.headers.type', {
                              defaultValue: 'Type'
                            })}
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.statuses.table.headers.default', {
                              defaultValue: 'Default'
                            })}
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.statuses.table.headers.order', {
                              defaultValue: 'Order'
                            })}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {availableStatuses.map((status, idx) => (
                          <tr key={status.standard_status_id} className="hover:bg-gray-50">
                            <td className="px-3 py-list-row">
                              <Checkbox
                                id={`select-status-${status.standard_status_id}-checkbox`}
                                checked={selectedStatuses.includes(status.standard_status_id)}
                                onChange={() => {
                                  if (selectedStatuses.includes(status.standard_status_id)) {
                                    setSelectedStatuses(selectedStatuses.filter(id => id !== status.standard_status_id));
                                  } else {
                                    setSelectedStatuses([...selectedStatuses, status.standard_status_id]);
                                  }
                                }}
                              />
                            </td>
                            <td className="px-3 py-list-row text-sm">{status.name}</td>
                            <td className="px-3 py-list-row text-sm text-gray-600">
                              {getStatusTypeLabel(status.is_closed)}
                            </td>
                            <td className="px-3 py-list-row text-center">
                              {status.is_default && <Star className="h-3.5 w-3.5 text-yellow-500 fill-yellow-500 inline" />}
                            </td>
                            <td className="px-3 py-list-row text-sm text-gray-600">{status.display_order || 0}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
                )}

                <div className="flex gap-toolbar">
                  <Button
                    id="cancel-import-statuses"
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setShowImportDialogs(prev => ({ ...prev, statuses: false }));
                      setSelectedStatuses([]);
                    }}
                    className="flex-1"
                  >
                    {t('common.actions.cancel', {
                      defaultValue: 'Cancel'
                    })}
                  </Button>
                  {!isStatusesImportEmpty && (
                    <Button
                      id="confirm-import-statuses"
                      type="button"
                      onClick={handleImportStatuses}
                      disabled={selectedStatuses.length === 0 || isImporting.statuses}
                      className="flex-1"
                    >
                      {isImporting.statuses
                        ? t('ticketingConfigStep.common.actions.importing', {
                            defaultValue: 'Importing...'
                          })
                        : t('ticketingConfigStep.common.actions.importCount', {
                            defaultValue: 'Import ({{count}})',
                            count: selectedStatuses.length
                          })}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {/* Existing Statuses */}
            {effectiveStatusBoardId && statusesForSelectedBoard.length > 0 && (
              <div>
                <Label className="mb-label block">
                  {selectedStatusBoard
                    ? t('ticketingConfigStep.statuses.current.titleWithBoard', {
                        defaultValue: 'Current statuses for {{boardName}}',
                        boardName: selectedStatusBoard.board_name
                      })
                    : t('ticketingConfigStep.statuses.current.title', {
                        defaultValue: 'Current statuses'
                      })}
                </Label>
                <div className="border rounded-lg overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b">
                      <tr>
                        <th className="px-tile-x py-list-row text-left text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.statuses.table.headers.name', {
                            defaultValue: 'Name'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.statuses.table.headers.type', {
                            defaultValue: 'Type'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.statuses.table.headers.default', {
                            defaultValue: 'Default'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.statuses.table.headers.order', {
                            defaultValue: 'Order'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.common.table.actions', {
                            defaultValue: 'Actions'
                          })}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="bg-white">
                      {statusesForSelectedBoard.map((status, idx) => (
                        <tr key={status.status_id}>
                          <td className="px-tile-x py-list-row text-sm">{status.name}</td>
                          <td className="px-tile-x py-list-row text-center text-sm text-gray-600">
                            {getStatusTypeLabel(status.is_closed)}
                          </td>
                          <td className="px-tile-x py-list-row text-center">
                            <Button
                              id={`status-default-toggle-${idx}`}
                              data-status-id={status.status_id}
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setDefaultStatus(status.status_id)}
                              className="p-0.5 h-5 w-5"
                              title={status.is_default
                                ? t('ticketingConfigStep.statuses.current.defaultTitle', {
                                    defaultValue: 'Default status'
                                  })
                                : t('ticketingConfigStep.statuses.current.setDefaultTitle', {
                                    defaultValue: 'Set as default status'
                                  })}
                              disabled={status.is_closed}
                            >
                              <Star className={`h-3.5 w-3.5 ${status.is_default ? 'text-yellow-500 fill-yellow-500' : status.is_closed ? 'text-gray-300' : 'text-gray-400 hover:text-yellow-500'}`} />
                            </Button>
                          </td>
                          <td className="px-tile-x py-list-row text-center text-sm text-gray-600">{status.order_number || 0}</td>
                          <td className="px-tile-x py-list-row text-center">
                            <Button
                              id={`remove-status-${status.status_id}-button`}
                              data-status-id={status.status_id}
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => openStatusDeleteDialog(status.status_id)}
                              className="p-1 h-6 w-6"
                              title={t('ticketingConfigStep.statuses.current.removeTitle', {
                                defaultValue: 'Remove status'
                              })}
                              disabled={status.is_default}
                            >
                              <Trash2 className={`h-3 w-3 ${status.is_default ? 'text-gray-300' : 'text-gray-500 hover:text-red-600'}`} />
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {importedBoards.length > 0 && effectiveStatusBoardId && statusesForSelectedBoard.length === 0 && (
              <Alert variant="warning">
                <AlertDescription>
                  {selectedStatusBoard
                    ? t('ticketingConfigStep.statuses.empty.forBoard', {
                        defaultValue: '{{boardName}} does not have any statuses yet. Add or import at least one open default status before completing onboarding.',
                        boardName: selectedStatusBoard.board_name
                      })
                    : t('ticketingConfigStep.statuses.empty.noBoardSelected', {
                        defaultValue: 'Select a board to configure its statuses.'
                      })}
                </AlertDescription>
              </Alert>
            )}

          </div>
        )}
      </div>

      {/* Priorities Section */}
      <div className="border rounded-lg">
        <button
          type="button"
          onClick={() => toggleSection('priorities')}
          className="w-full px-tile-x py-tile-y flex items-center justify-between text-left hover:bg-gray-50 transition-colors"
        >
          <div className="flex items-center gap-toolbar">
            <Package className="w-5 h-5 text-gray-500" />
            <span className="font-medium">
              {t('ticketingConfigStep.priorities.title', {
                defaultValue: 'Priorities'
              })}
            </span>
            {data.priorities.length === 0 && (
              <span className="text-xs bg-destructive/10 text-destructive px-2 py-1 rounded">
                {t('common.states.required', {
                  defaultValue: 'Required'
                })}
              </span>
            )}
          </div>
          {expandedSections.priorities ? (
            <ChevronUp className="w-4 h-4 text-gray-500" />
          ) : (
            <ChevronDown className="w-4 h-4 text-gray-500" />
          )}
        </button>

        {expandedSections.priorities && (
          <div className="p-tile border-t space-y-field">
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                <span className="font-semibold">
                  {t('ticketingConfigStep.common.noteLabel', {
                    defaultValue: 'Note:'
                  })}
                </span>{' '}
                {t('ticketingConfigStep.priorities.description', {
                  defaultValue: 'Priorities help determine the urgency of tickets and service level agreements (SLAs). Each priority has a color for quick visual identification. Typical priorities include Critical (red), High (orange), Medium (blue), and Low (green).'
                })}
              </AlertDescription>
            </Alert>

            {/* Action Buttons - Moved to top */}
            <div className="flex gap-toolbar">
              <Button
                id="import-priorities-button"
                type="button"
                variant="outline"
                onClick={() => toggleImportDialog('priorities')}
                className="flex-1"
              >
                <Package className="w-4 h-4 mr-toolbar" />
                {t('ticketingConfigStep.priorities.actions.import', {
                  defaultValue: 'Import from standard'
                })}
              </Button>
              <CreateButton
                id="add-priority-button"
                type="button"
                variant="outline"
                onClick={() => setShowAddForms(prev => ({ ...prev, priority: !prev.priority }))}
                className="flex-1"
                label={t('ticketingConfigStep.priorities.actions.add', { defaultValue: 'Add priority' })}
              />
            </div>

            {/* Add New Priority Form - Right under buttons */}
            {showAddForms.priority && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-field">
                <h4 className="font-medium">
                  {t('ticketingConfigStep.priorities.addForm.title', {
                    defaultValue: 'Add new priority'
                  })}
                </h4>
                
                <div className="grid grid-cols-2 gap-field">
                  <div>
                    <Label htmlFor="new-priority-name">
                      {t('ticketingConfigStep.priorities.addForm.fields.name.label', {
                        defaultValue: 'Priority name *'
                      })}
                    </Label>
                    <Input
                      id="new-priority-name"
                      value={priorityForm.name}
                      onChange={(e) => setPriorityForm(prev => ({ ...prev, name: e.target.value }))}
                      placeholder={t('ticketingConfigStep.priorities.addForm.fields.name.placeholder', {
                        defaultValue: 'Enter priority name'
                      })}
                    />
                  </div>
                  <div>
                    <Label htmlFor="new-priority-order">
                      {t('ticketingConfigStep.priorities.addForm.fields.displayOrder.label', {
                        defaultValue: 'Display order'
                      })}
                    </Label>
                    <NumericInput
                      id="new-priority-order"
                      placeholder={t('ticketingConfigStep.priorities.addForm.fields.displayOrder.placeholder', {
                        defaultValue: 'Leave empty for auto-generate'
                      })}
                      maxDecimals={0}
                      min={0}
                      value={priorityForm.displayOrder}
                      onChange={(displayOrder) => setPriorityForm(prev => ({ ...prev, displayOrder }))}
                    />
                    <p className="text-xs text-muted-foreground mt-help">
                      {t('ticketingConfigStep.priorities.addForm.fields.displayOrder.help', {
                        defaultValue: 'Controls the order in which priorities appear in dropdown menus throughout the platform. Lower numbers appear first.'
                      })}
                    </p>
                  </div>
                  <div className="col-span-2">
                    <Label>
                      {t('ticketingConfigStep.priorities.addForm.fields.color.label', {
                        defaultValue: 'Priority color'
                      })}
                    </Label>
                    <div className="flex items-center gap-toolbar mt-label">
                      <div 
                        className="w-10 h-10 rounded border border-gray-300" 
                        style={{ backgroundColor: priorityForm.color }}
                      />
                      <ColorPicker
                        currentBackgroundColor={priorityForm.color}
                        currentTextColor="#FFFFFF"
                        onSave={(backgroundColor) => {
                          if (backgroundColor) {
                            setPriorityForm(prev => ({ ...prev, color: backgroundColor }));
                          }
                        }}
                        showTextColor={false}
                        previewType="circle"
                        colorMode="tag"
                        trigger={
                          <Button
                            id="priority-color-picker-btn"
                            type="button"
                            variant="outline"
                            size="sm"
                            className="flex items-center gap-toolbar">
                            <Palette className="h-4 w-4" />
                            <span>
                              {t('ticketingConfigStep.priorities.addForm.fields.color.choose', {
                                defaultValue: 'Choose color'
                              })}
                            </span>
                          </Button>
                        }
                      />
                      <span className="text-sm text-gray-600">{priorityForm.color}</span>
                    </div>
                  </div>
                </div>

                <div className="flex gap-toolbar">
                  <Button
                    id="cancel-add-priority-form"
                    variant="outline"
                    onClick={() => {
                      setShowAddForms(prev => ({ ...prev, priority: false }));
                      setPriorityForm({ name: '', color: '#3b82f6', displayOrder: undefined });
                    }}
                    className="flex-1"
                  >
                    {t('common.actions.cancel', {
                      defaultValue: 'Cancel'
                    })}
                  </Button>
                  <Button
                    id="save-add-priority-form"
                    onClick={addPriority}
                    disabled={!priorityForm.name.trim()}
                    className="flex-1"
                  >
                    {t('ticketingConfigStep.priorities.actions.confirmAdd', {
                      defaultValue: 'Add priority'
                    })}
                  </Button>
                </div>
              </div>
            )}

            {/* Import Dialog - Right under buttons */}
            {showImportDialogs.priorities && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-block">
                <h4 className="font-medium">
                  {t('ticketingConfigStep.priorities.import.title', {
                    defaultValue: 'Import standard priorities'
                  })}
                </h4>
                
                {importResults.priorities && importResults.priorities.imported > 0 && (
                  <div className="rounded-md bg-success/10 border border-success/30 p-tile flex items-center gap-toolbar">
                    <CheckCircle className="w-4 h-4 text-success flex-shrink-0" />
                    <p className="text-sm text-success">
                      {importResults.priorities.imported === 1
                        ? t('ticketingConfigStep.priorities.import.success.one', {
                            defaultValue: 'Successfully imported 1 priority.'
                          })
                        : t('ticketingConfigStep.priorities.import.success.other', {
                            defaultValue: 'Successfully imported {{count}} priorities.',
                            count: importResults.priorities.imported
                          })}
                    </p>
                  </div>
                )}

                {isLoadingAvailable.priorities ? (
                  <p className="text-sm text-muted-foreground">{importLoadingText}</p>
                ) : isPrioritiesImportEmpty ? (
                  <p id="import-priorities-empty-state" className="text-sm text-muted-foreground">
                    {t('ticketingConfigStep.priorities.import.empty', {
                      defaultValue: 'All standard priorities are already imported.'
                    })}
                  </p>
                ) : (
                <div className="border rounded-lg overflow-hidden bg-white">
                  <div className="max-h-48 overflow-y-auto">
                    <table className="w-full">
                      <thead className="bg-gray-50 border-b sticky top-0 z-10">
                        <tr>
                          <th className="px-3 py-list-row">
                            <Checkbox
                              id="select-all-priorities-checkbox"
                              checked={availablePriorities.length > 0 && 
                                availablePriorities.every(p => selectedPriorities.includes(p.priority_id))}
                              onChange={() => {
                                if (availablePriorities.every(p => selectedPriorities.includes(p.priority_id))) {
                                  setSelectedPriorities([]);
                                } else {
                                  setSelectedPriorities(availablePriorities.map(p => p.priority_id));
                                }
                              }}
                              disabled={availablePriorities.length === 0}
                            />
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.priorities.table.headers.name', {
                              defaultValue: 'Name'
                            })}
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.priorities.table.headers.color', {
                              defaultValue: 'Color'
                            })}
                          </th>
                          <th className="px-3 py-list-row text-left text-sm font-medium text-gray-700">
                            {t('ticketingConfigStep.priorities.table.headers.order', {
                              defaultValue: 'Order'
                            })}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {availablePriorities.map((priority, idx) => (
                          <tr key={priority.priority_id} className="hover:bg-gray-50">
                            <td className="px-3 py-list-row">
                              <Checkbox
                                id={`select-priority-${priority.priority_id}-checkbox`}
                                checked={selectedPriorities.includes(priority.priority_id)}
                                onChange={() => {
                                  if (selectedPriorities.includes(priority.priority_id)) {
                                    setSelectedPriorities(selectedPriorities.filter(id => id !== priority.priority_id));
                                  } else {
                                    setSelectedPriorities([...selectedPriorities, priority.priority_id]);
                                  }
                                }}
                              />
                            </td>
                            <td className="px-3 py-list-row text-sm">{priority.priority_name}</td>
                            <td className="px-3 py-list-row">
                              <div 
                                className="w-4 h-4 rounded" 
                                style={{ backgroundColor: priority.color }}
                              />
                            </td>
                            <td className="px-3 py-list-row text-sm text-gray-600">{priority.order_number || 0}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
                )}

                <div className="flex gap-toolbar">
                  <Button
                    id="cancel-import-priorities"
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setShowImportDialogs(prev => ({ ...prev, priorities: false }));
                      setSelectedPriorities([]);
                    }}
                    className="flex-1"
                  >
                    {t('common.actions.cancel', {
                      defaultValue: 'Cancel'
                    })}
                  </Button>
                  {!isPrioritiesImportEmpty && (
                    <Button
                      id="confirm-import-priorities"
                      type="button"
                      onClick={handleImportPriorities}
                      disabled={selectedPriorities.length === 0 || isImporting.priorities}
                      className="flex-1"
                    >
                      {isImporting.priorities
                        ? t('ticketingConfigStep.common.actions.importing', {
                            defaultValue: 'Importing...'
                          })
                        : t('ticketingConfigStep.common.actions.importCount', {
                            defaultValue: 'Import ({{count}})',
                            count: selectedPriorities.length
                          })}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {/* Existing Priorities */}
            {data.priorities.length > 0 && (
              <div>
                <Label className="mb-label block">
                  {t('ticketingConfigStep.priorities.current.title', {
                    defaultValue: 'Current priorities'
                  })}
                </Label>
                <div className="border rounded-lg overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b">
                      <tr>
                        <th className="px-tile-x py-list-row text-left text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.priorities.table.headers.name', {
                            defaultValue: 'Name'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.priorities.table.headers.color', {
                            defaultValue: 'Color'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.priorities.table.headers.order', {
                            defaultValue: 'Order'
                          })}
                        </th>
                        <th className="px-tile-x py-list-row text-center text-sm font-medium text-gray-700">
                          {t('ticketingConfigStep.common.table.actions', {
                            defaultValue: 'Actions'
                          })}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="bg-white">
                      {data.priorities.map((priority, index) => {
                        // Handle both string and object formats
                        const priorityName = typeof priority === 'string' ? priority : priority.priority_name;
                        const priorityObj = typeof priority === 'object' ? priority : 
                          importedPriorities.find(p => p.priority_name === priority);
                        
                        // Use priority color if available, otherwise use defaults
                        const defaultColors: Record<string, string> = {
                          'Critical': '#dc2626',
                          'High': '#f59e0b',
                          'Medium': '#3b82f6',
                          'Low': '#10b981',
                          'Urgent': '#dc2626',
                          'Normal': '#6b7280'
                        };
                        const color = priorityObj?.color || defaultColors[priorityName] || '#6b7280';
                        const priorityId = priorityObj?.priority_id;
                        
                        return (
                          <tr key={priorityName}>
                            <td className="px-tile-x py-list-row text-sm">
                              {priorityName}
                            </td>
                            <td className="px-tile-x py-list-row text-center">
                              <div 
                                className="w-3 h-3 rounded-full mx-auto" 
                                style={{ backgroundColor: color }}
                              />
                            </td>
                            <td className="px-tile-x py-list-row text-center text-sm text-gray-600">
                              {priorityObj?.order_number || index + 1}
                            </td>
                            <td className="px-tile-x py-list-row text-center">
                              {priorityId ? (
                                <Button
                                  id={`remove-priority-${priorityId}-button`}
                                  data-priority-id={priorityId}
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => openPriorityDeleteDialog(priorityId)}
                                  className="p-1 h-6 w-6"
                                  title={t('ticketingConfigStep.priorities.current.removeTitle', {
                                    defaultValue: 'Remove priority'
                                  })}
                                >
                                  <Trash2 className="h-3 w-3 text-gray-500 hover:text-red-600" />
                                </Button>
                              ) : '-'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

          </div>
        )}
      </div>

      {/* Support Email Field */}
      <div className="border rounded-lg p-tile bg-gray-50">
        <div className="space-y-label">
          <Label htmlFor="supportEmail">
            {t('ticketingConfigStep.supportEmail.label', {
              defaultValue: 'Support email'
            })}
          </Label>
          <Input
            id="supportEmail"
            type="email"
            value={data.supportEmail}
            onChange={(e) => updateData({ supportEmail: e.target.value })}
            placeholder={t('ticketingConfigStep.supportEmail.placeholder', {
              defaultValue: 'support@youritcompany.com'
            })}
          />
          <p className="text-xs text-gray-600">
            {t('ticketingConfigStep.supportEmail.help', {
              defaultValue: 'Saved as your support contact address — used in appointment emails, and shown in the client portal’s Need help? panel once you select it under Settings > Client portal > Branding. To turn inbound email into tickets automatically, connect a mailbox later in Settings > Email.'
            })}
          </p>
        </div>
      </div>

      <Alert variant="info">
        <AlertDescription>
          <span className="font-semibold">
            {t('ticketingConfigStep.finalRequirement.label', {
              defaultValue: 'Required:'
            })}
          </span>{' '}
          {t('ticketingConfigStep.finalRequirement.description', {
            defaultValue: 'Please configure at least one board and one priority to complete setup. Import standard configurations to quickly set up your ticketing system.'
          })}
        </AlertDescription>
      </Alert>

      {/* ITIL Information Modal */}
      <Dialog
        isOpen={showItilInfoModal}
        onClose={() => setShowItilInfoModal(false)}
        title={t('ticketingConfigStep.itil.title', {
          defaultValue: 'ITIL standards reference'
        })}
        footer={(
          <div className="flex justify-end space-x-toolbar">
            <Button id="close-itil-info" onClick={() => setShowItilInfoModal(false)}>
              {t('common.actions.close', {
                defaultValue: 'Close'
              })}
            </Button>
          </div>
        )}
      >
        <DialogContent className="max-w-4xl">
          <div className="space-y-block">
            {/* ITIL Categories Section */}
            <div>
              <h3 className="text-lg font-semibold text-gray-800 mb-head">
                {t('ticketingConfigStep.itil.categories.title', {
                  defaultValue: 'ITIL standard categories and subcategories'
                })}
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-block">

                {/* Hardware */}
                <div className="border rounded-lg p-tile">
                  <h4 className="font-medium text-blue-800 mb-head">
                    {t('ticketingConfigStep.itil.categories.hardware.title', {
                      defaultValue: 'Hardware'
                    })}
                  </h4>
                  <ul className="text-sm text-gray-600 space-y-fact">
                    <li>{t('ticketingConfigStep.itil.categories.hardware.server', { defaultValue: '• Server' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.hardware.desktopLaptop', { defaultValue: '• Desktop/Laptop' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.hardware.networkEquipment', { defaultValue: '• Network Equipment' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.hardware.printer', { defaultValue: '• Printer' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.hardware.storage', { defaultValue: '• Storage' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.hardware.mobileDevice', { defaultValue: '• Mobile Device' })}</li>
                  </ul>
                </div>

                {/* Software */}
                <div className="border rounded-lg p-tile">
                  <h4 className="font-medium text-blue-800 mb-head">
                    {t('ticketingConfigStep.itil.categories.software.title', {
                      defaultValue: 'Software'
                    })}
                  </h4>
                  <ul className="text-sm text-gray-600 space-y-fact">
                    <li>{t('ticketingConfigStep.itil.categories.software.operatingSystem', { defaultValue: '• Operating System' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.software.businessApplication', { defaultValue: '• Business Application' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.software.database', { defaultValue: '• Database' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.software.emailCollaboration', { defaultValue: '• Email/Collaboration' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.software.securitySoftware', { defaultValue: '• Security Software' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.software.customApplication', { defaultValue: '• Custom Application' })}</li>
                  </ul>
                </div>

                {/* Network */}
                <div className="border rounded-lg p-tile">
                  <h4 className="font-medium text-blue-800 mb-head">
                    {t('ticketingConfigStep.itil.categories.network.title', {
                      defaultValue: 'Network'
                    })}
                  </h4>
                  <ul className="text-sm text-gray-600 space-y-fact">
                    <li>{t('ticketingConfigStep.itil.categories.network.connectivity', { defaultValue: '• Connectivity' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.network.vpn', { defaultValue: '• VPN' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.network.wifi', { defaultValue: '• Wi-Fi' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.network.internetAccess', { defaultValue: '• Internet Access' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.network.lanWan', { defaultValue: '• LAN/WAN' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.network.firewall', { defaultValue: '• Firewall' })}</li>
                  </ul>
                </div>

                {/* Security */}
                <div className="border rounded-lg p-tile">
                  <h4 className="font-medium text-blue-800 mb-head">
                    {t('ticketingConfigStep.itil.categories.security.title', {
                      defaultValue: 'Security'
                    })}
                  </h4>
                  <ul className="text-sm text-gray-600 space-y-fact">
                    <li>{t('ticketingConfigStep.itil.categories.security.malwareVirus', { defaultValue: '• Malware/Virus' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.security.unauthorizedAccess', { defaultValue: '• Unauthorized Access' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.security.dataBreach', { defaultValue: '• Data Breach' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.security.phishingSpam', { defaultValue: '• Phishing/Spam' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.security.policyViolation', { defaultValue: '• Policy Violation' })}</li>
                    <li>{t('ticketingConfigStep.itil.categories.security.accountLockout', { defaultValue: '• Account Lockout' })}</li>
                  </ul>
                </div>

                {/* Service Request */}
                <div className="border rounded-lg p-tile md:col-span-2">
                  <h4 className="font-medium text-blue-800 mb-head">
                    {t('ticketingConfigStep.itil.categories.serviceRequest.title', {
                      defaultValue: 'Service Request'
                    })}
                  </h4>
                  <div className="grid grid-cols-2 gap-block">
                    <ul className="text-sm text-gray-600 space-y-fact">
                      <li>{t('ticketingConfigStep.itil.categories.serviceRequest.accessRequest', { defaultValue: '• Access Request' })}</li>
                      <li>{t('ticketingConfigStep.itil.categories.serviceRequest.newUserSetup', { defaultValue: '• New User Setup' })}</li>
                      <li>{t('ticketingConfigStep.itil.categories.serviceRequest.softwareInstallation', { defaultValue: '• Software Installation' })}</li>
                    </ul>
                    <ul className="text-sm text-gray-600 space-y-fact">
                      <li>{t('ticketingConfigStep.itil.categories.serviceRequest.equipmentRequest', { defaultValue: '• Equipment Request' })}</li>
                      <li>{t('ticketingConfigStep.itil.categories.serviceRequest.informationRequest', { defaultValue: '• Information Request' })}</li>
                      <li>{t('ticketingConfigStep.itil.categories.serviceRequest.changeRequest', { defaultValue: '• Change Request' })}</li>
                    </ul>
                  </div>
                </div>
              </div>
            </div>

            {/* ITIL Priority Matrix Section */}
            <div>
              <h3 className="text-lg font-semibold text-gray-800 mb-head">
                {t('ticketingConfigStep.itil.matrix.title', {
                  defaultValue: 'ITIL priority matrix (impact × urgency)'
                })}
              </h3>
              <div className="overflow-x-auto">
                <table className="min-w-full text-xs border border-gray-200">
                  <thead>
                    <tr>
                      <th className="px-3 py-list-row text-left text-gray-600 border-b border-r bg-gray-50"></th>
                      <th className="px-3 py-list-row text-center text-gray-600 border-b bg-gray-50">{t('ticketingConfigStep.itil.matrix.urgency.high', { defaultValue: 'High' })}<br/>{t('ticketingConfigStep.itil.matrix.urgency.label', { defaultValue: 'Urgency' })} (1)</th>
                      <th className="px-3 py-list-row text-center text-gray-600 border-b bg-gray-50">{t('ticketingConfigStep.itil.matrix.urgency.mediumHigh', { defaultValue: 'Medium-high' })}<br/>{t('ticketingConfigStep.itil.matrix.urgency.label', { defaultValue: 'Urgency' })} (2)</th>
                      <th className="px-3 py-list-row text-center text-gray-600 border-b bg-gray-50">{t('ticketingConfigStep.itil.matrix.urgency.medium', { defaultValue: 'Medium' })}<br/>{t('ticketingConfigStep.itil.matrix.urgency.label', { defaultValue: 'Urgency' })} (3)</th>
                      <th className="px-3 py-list-row text-center text-gray-600 border-b bg-gray-50">{t('ticketingConfigStep.itil.matrix.urgency.mediumLow', { defaultValue: 'Medium-low' })}<br/>{t('ticketingConfigStep.itil.matrix.urgency.label', { defaultValue: 'Urgency' })} (4)</th>
                      <th className="px-3 py-list-row text-center text-gray-600 border-b bg-gray-50">{t('ticketingConfigStep.itil.matrix.urgency.low', { defaultValue: 'Low' })}<br/>{t('ticketingConfigStep.itil.matrix.urgency.label', { defaultValue: 'Urgency' })} (5)</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td className="px-3 py-list-row text-gray-600 border-r font-medium bg-gray-50">{t('ticketingConfigStep.itil.matrix.impact.high', { defaultValue: 'High impact (1)' })}</td>
                      <td className="px-3 py-list-row text-center bg-destructive/10 text-destructive font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.critical', { defaultValue: 'Critical (1)' })}</td>
                      <td className="px-3 py-list-row text-center bg-orange-100 text-orange-800 font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.high', { defaultValue: 'High (2)' })}</td>
                      <td className="px-3 py-list-row text-center bg-orange-100 text-orange-800 font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.high', { defaultValue: 'High (2)' })}</td>
                      <td className="px-3 py-list-row text-center bg-warning/10 text-warning font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.medium', { defaultValue: 'Medium (3)' })}</td>
                      <td className="px-3 py-list-row text-center bg-warning/10 text-warning font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.medium', { defaultValue: 'Medium (3)' })}</td>
                    </tr>
                    <tr>
                      <td className="px-3 py-list-row text-gray-600 border-r font-medium bg-gray-50">{t('ticketingConfigStep.itil.matrix.impact.mediumHigh', { defaultValue: 'Medium-high impact (2)' })}</td>
                      <td className="px-3 py-list-row text-center bg-orange-100 text-orange-800 font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.high', { defaultValue: 'High (2)' })}</td>
                      <td className="px-3 py-list-row text-center bg-orange-100 text-orange-800 font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.high', { defaultValue: 'High (2)' })}</td>
                      <td className="px-3 py-list-row text-center bg-warning/10 text-warning font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.medium', { defaultValue: 'Medium (3)' })}</td>
                      <td className="px-3 py-list-row text-center bg-warning/10 text-warning font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.medium', { defaultValue: 'Medium (3)' })}</td>
                      <td className="px-3 py-list-row text-center bg-primary/10 text-primary font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.low', { defaultValue: 'Low (4)' })}</td>
                    </tr>
                    <tr>
                      <td className="px-3 py-list-row text-gray-600 border-r font-medium bg-gray-50">{t('ticketingConfigStep.itil.matrix.impact.medium', { defaultValue: 'Medium impact (3)' })}</td>
                      <td className="px-3 py-list-row text-center bg-orange-100 text-orange-800 font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.high', { defaultValue: 'High (2)' })}</td>
                      <td className="px-3 py-list-row text-center bg-warning/10 text-warning font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.medium', { defaultValue: 'Medium (3)' })}</td>
                      <td className="px-3 py-list-row text-center bg-warning/10 text-warning font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.medium', { defaultValue: 'Medium (3)' })}</td>
                      <td className="px-3 py-list-row text-center bg-primary/10 text-primary font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.low', { defaultValue: 'Low (4)' })}</td>
                      <td className="px-3 py-list-row text-center bg-primary/10 text-primary font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.low', { defaultValue: 'Low (4)' })}</td>
                    </tr>
                    <tr>
                      <td className="px-3 py-list-row text-gray-600 border-r font-medium bg-gray-50">{t('ticketingConfigStep.itil.matrix.impact.mediumLow', { defaultValue: 'Medium-low impact (4)' })}</td>
                      <td className="px-3 py-list-row text-center bg-warning/10 text-warning font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.medium', { defaultValue: 'Medium (3)' })}</td>
                      <td className="px-3 py-list-row text-center bg-warning/10 text-warning font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.medium', { defaultValue: 'Medium (3)' })}</td>
                      <td className="px-3 py-list-row text-center bg-primary/10 text-primary font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.low', { defaultValue: 'Low (4)' })}</td>
                      <td className="px-3 py-list-row text-center bg-primary/10 text-primary font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.low', { defaultValue: 'Low (4)' })}</td>
                      <td className="px-3 py-list-row text-center bg-gray-100 text-gray-800 font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.planning', { defaultValue: 'Planning (5)' })}</td>
                    </tr>
                    <tr>
                      <td className="px-3 py-list-row text-gray-600 border-r font-medium bg-gray-50">{t('ticketingConfigStep.itil.matrix.impact.low', { defaultValue: 'Low impact (5)' })}</td>
                      <td className="px-3 py-list-row text-center bg-warning/10 text-warning font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.medium', { defaultValue: 'Medium (3)' })}</td>
                      <td className="px-3 py-list-row text-center bg-primary/10 text-primary font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.low', { defaultValue: 'Low (4)' })}</td>
                      <td className="px-3 py-list-row text-center bg-primary/10 text-primary font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.low', { defaultValue: 'Low (4)' })}</td>
                      <td className="px-3 py-list-row text-center bg-gray-100 text-gray-800 font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.planning', { defaultValue: 'Planning (5)' })}</td>
                      <td className="px-3 py-list-row text-center bg-gray-100 text-gray-800 font-semibold border">{t('ticketingConfigStep.itil.matrix.priority.planning', { defaultValue: 'Planning (5)' })}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div className="mt-block text-sm text-gray-600 space-y-fact">
                <p>{t('ticketingConfigStep.itil.matrix.explanation.impact', { defaultValue: 'Impact: How many users/business functions are affected?' })}</p>
                <p>{t('ticketingConfigStep.itil.matrix.explanation.urgency', { defaultValue: 'Urgency: How quickly does this need to be resolved?' })}</p>
                <p>{t('ticketingConfigStep.itil.matrix.explanation.priority', { defaultValue: 'Priority: Automatically calculated based on impact × urgency matrix above.' })}</p>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <DeleteEntityDialog
        id="delete-board-dialog"
        isOpen={Boolean(boardToDelete)}
        onClose={resetBoardDeleteState}
        onConfirmDelete={confirmDeleteBoard}
        entityName={boardToDelete?.name || t('ticketingConfigStep.boards.delete.fallbackEntity', {
          defaultValue: 'this board'
        })}
        validationResult={boardDeleteValidation}
        isValidating={isBoardDeleteValidating}
        isDeleting={isBoardDeleteProcessing}
      />
      <DeleteEntityDialog
        id="delete-category-dialog"
        isOpen={Boolean(categoryToDelete)}
        onClose={resetCategoryDeleteState}
        onConfirmDelete={confirmDeleteCategory}
        entityName={categoryToDelete?.name || t('ticketingConfigStep.categories.delete.fallbackEntity', {
          defaultValue: 'this category'
        })}
        validationResult={categoryDeleteValidation}
        isValidating={isCategoryDeleteValidating}
        isDeleting={isCategoryDeleteProcessing}
      />
      <DeleteEntityDialog
        id="delete-status-dialog"
        isOpen={Boolean(statusToDelete)}
        onClose={resetStatusDeleteState}
        onConfirmDelete={confirmDeleteStatus}
        entityName={statusToDelete?.name || t('ticketingConfigStep.statuses.delete.fallbackEntity', {
          defaultValue: 'this status'
        })}
        validationResult={statusDeleteValidation}
        isValidating={isStatusDeleteValidating}
        isDeleting={isStatusDeleteProcessing}
      />
      <DeleteEntityDialog
        id="delete-priority-dialog"
        isOpen={Boolean(priorityToDelete)}
        onClose={resetPriorityDeleteState}
        onConfirmDelete={confirmDeletePriority}
        entityName={priorityToDelete?.name || t('ticketingConfigStep.priorities.delete.fallbackEntity', {
          defaultValue: 'this priority'
        })}
        validationResult={priorityDeleteValidation}
        isValidating={isPriorityDeleteValidating}
        isDeleting={isPriorityDeleteProcessing}
      />
    </div>
  );
}
