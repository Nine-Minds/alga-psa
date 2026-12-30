'use client';


import { useState, useEffect, useCallback } from "react";
import { Button } from "@alga-psa/ui/components/Button";
import { FormActions } from "@alga-psa/ui/components/FormActions";
import { Switch } from "@alga-psa/ui/components/Switch";
import CustomSelect from "@alga-psa/ui/components/CustomSelect";
import { DataTable } from "@alga-psa/ui/components/DataTable";
import { SettingsSection } from "@alga-psa/ui/components/SettingsSection";
import { ColumnDefinition } from "@alga-psa/types";
import { ChevronDown, ChevronRight, CornerDownRight, MoreVertical, RotateCcw } from "lucide-react";
import { toast } from "react-hot-toast";
import { getErrorMessage, handleError } from '@alga-psa/ui/lib/errorHandling';
import { useUserPreference } from "@alga-psa/user-composition/hooks";
import {
  getInternalNotificationCategoriesAction,
  getSubtypesAction,
  isNotificationActionError,
  updateInternalCategoryAction,
  updateInternalSubtypeAction
} from "../../actions";
import {
  InternalNotificationCategory,
  InternalNotificationPriority,
  InternalNotificationSubtype
} from "../../types/internalNotification";
import LoadingIndicator from "@alga-psa/ui/components/LoadingIndicator";
import { ConfirmationDialog } from "@alga-psa/ui/components/ConfirmationDialog";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@alga-psa/ui/components/DropdownMenu";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { useRegisterUnsavedChanges } from "@alga-psa/ui";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";

// Types for tracking pending changes
interface PendingCategoryChange {
  id: number;
  is_enabled?: boolean;
  is_default_enabled?: boolean;
}

interface PendingSubtypeChange {
  id: number;
  categoryId: number;
  is_enabled?: boolean;
  is_default_enabled?: boolean;
  // Present only when the tenant priority override was changed. `null` clears
  // the override (reset to system default); a value sets it. The key's presence
  // is what tells the save path to send `priority` at all (task 29.8.46).
  priority?: InternalNotificationPriority | null;
}

// Combined row type for the flat list
interface NotificationRow {
  id: string; // Unique ID for DataTable: "cat_<id>" or "sub_<id>"
  originalId: number; // The actual DB ID for lookups
  name: string;
  description: string | null;
  is_enabled: boolean;
  is_default_enabled: boolean;
  isCategory: boolean;
  categoryId?: number; // For subtypes, the parent category id
}

export function InternalNotificationCategories() {
  const { t } = useTranslation('msp/settings');

  return (
    <SettingsSection
      title={t('notifications.sections.internalCategories.title', 'Internal notification categories')}
      description={t('notifications.sections.internalCategories.description', 'Manage internal notification categories and types')}
    >
      <InternalNotificationCategoriesLoader />
    </SettingsSection>
  );
}

function InternalNotificationCategoriesLoader() {
  const { t } = useTranslation('msp/settings');
  const [categories, setCategories] = useState<InternalNotificationCategory[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function init() {
      try {
        const currentCategories = await getInternalNotificationCategoriesAction();
        setCategories(currentCategories);
      } catch (err) {
        console.error('Failed to load internal notification categories:', err);
        setError(t('notifications.internalCategoriesUi.errors.loadCategories', 'Failed to load categories'));
      }
    }
    init();
  }, [t]);

  if (error) {
    return <div className="text-red-500">{error}</div>;
  }

  if (!categories) {
    return (
      <div className="flex items-center justify-center py-8">
        <LoadingIndicator
          layout="stacked"
          text={t('notifications.internalCategoriesUi.loading', 'Loading internal notification categories...')}
          spinnerProps={{ size: 'md' }}
        />
      </div>
    );
  }

  return <InternalNotificationCategoriesContent initialCategories={categories} />;
}

function InternalNotificationCategoriesContent({
  initialCategories,
}: {
  initialCategories: InternalNotificationCategory[];
}) {
  const { t } = useTranslation('msp/settings');
  // Current state (what's displayed)
  const [categories, setCategories] = useState(initialCategories);
  const [subtypesByCategory, setSubtypesByCategory] = useState<Record<number, InternalNotificationSubtype[]>>({});
  const [expandedCategories, setExpandedCategories] = useState<Set<number>>(new Set());
  const [loadingSubtypes, setLoadingSubtypes] = useState<Set<number>>(new Set());

  // Original state (what's saved in DB)
  const [originalCategories, setOriginalCategories] = useState(initialCategories);
  const [originalSubtypes, setOriginalSubtypes] = useState<Record<number, InternalNotificationSubtype[]>>({});

  // Pending changes tracking
  const [pendingCategoryChanges, setPendingCategoryChanges] = useState<Map<number, PendingCategoryChange>>(new Map());
  const [pendingSubtypeChanges, setPendingSubtypeChanges] = useState<Map<number, PendingSubtypeChange>>(new Map());

  // UI state
  const [isSaving, setIsSaving] = useState(false);
  const [showDiscardDialog, setShowDiscardDialog] = useState(false);

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);

  const {
    value: pageSize,
    setValue: setPageSize
  } = useUserPreference<number>('internal_notification_categories_page_size', {
    defaultValue: 10,
    localStorageKey: 'internal_notification_categories_page_size',
  });

  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };


  // Check if there are unsaved changes
  const hasUnsavedChanges = pendingCategoryChanges.size > 0 || pendingSubtypeChanges.size > 0;

  // Register unsaved changes with context (handles navigation protection)
  useRegisterUnsavedChanges('internal-notification-categories', hasUnsavedChanges);

  // Load subtypes for a category
  const loadSubtypes = useCallback(async (categoryId: number) => {
    if (subtypesByCategory[categoryId]) {
      return; // Already loaded
    }

    setLoadingSubtypes(prev => new Set(prev).add(categoryId));
    try {
      const subtypes = await getSubtypesAction(categoryId);
      setSubtypesByCategory(prev => ({ ...prev, [categoryId]: subtypes }));
      setOriginalSubtypes(prev => ({ ...prev, [categoryId]: subtypes }));
    } catch (error) {
      handleError(error, t('notifications.internalCategoriesUi.errors.loadSubtypes', 'Failed to load notification subtypes'));
    } finally {
      setLoadingSubtypes(prev => {
        const next = new Set(prev);
        next.delete(categoryId);
        return next;
      });
    }
  }, [subtypesByCategory, t]);

  // Toggle category expansion
  const handleToggleExpand = async (categoryId: number) => {
    const newExpanded = new Set(expandedCategories);
    if (newExpanded.has(categoryId)) {
      newExpanded.delete(categoryId);
    } else {
      newExpanded.add(categoryId);
      await loadSubtypes(categoryId);
    }
    setExpandedCategories(newExpanded);
  };

  // Handle category toggle (local state only)
  const handleToggleCategory = (category: InternalNotificationCategory, field: 'is_enabled' | 'is_default_enabled') => {
    const newValue = !category[field];

    // Update local state
    setCategories(prev =>
      prev.map(c => c.internal_notification_category_id === category.internal_notification_category_id
        ? { ...c, [field]: newValue }
        : c
      )
    );

    // Track pending change
    setPendingCategoryChanges(prev => {
      const next = new Map(prev);
      const existing = next.get(category.internal_notification_category_id) || { id: category.internal_notification_category_id };
      next.set(category.internal_notification_category_id, { ...existing, [field]: newValue });
      return next;
    });

    // If disabling category, also disable all subtypes in local state
    if (field === 'is_enabled' && !newValue) {
      const categorySubtypes = subtypesByCategory[category.internal_notification_category_id] || [];
      categorySubtypes.forEach(subtype => {
        if (subtype.is_enabled) {
          handleToggleSubtype(subtype, 'is_enabled', category.internal_notification_category_id, true);
        }
      });
    }
  };

  // Handle subtype toggle (local state only)
  const handleToggleSubtype = (
    subtype: InternalNotificationSubtype,
    field: 'is_enabled' | 'is_default_enabled',
    categoryId: number,
    skipCategoryCheck = false
  ) => {
    // Don't allow enabling if category is disabled
    const category = categories.find(c => c.internal_notification_category_id === categoryId);
    if (!skipCategoryCheck && field === 'is_enabled' && !category?.is_enabled) {
      return;
    }

    const newValue = skipCategoryCheck ? false : !subtype[field];

    // Update local state
    setSubtypesByCategory(prev => ({
      ...prev,
      [categoryId]: prev[categoryId].map(s =>
        s.internal_notification_subtype_id === subtype.internal_notification_subtype_id
          ? { ...s, [field]: newValue }
          : s
      )
    }));

    // Track pending change
    setPendingSubtypeChanges(prev => {
      const next = new Map(prev);
      const existing = next.get(subtype.internal_notification_subtype_id) || { id: subtype.internal_notification_subtype_id, categoryId };
      next.set(subtype.internal_notification_subtype_id, { ...existing, [field]: newValue });
      return next;
    });
  };

  // Set (or reset) a subtype's tenant priority override in local state and
  // stage it into the existing batch. `null` clears the override. Only reachable
  // when the feature flag is on, so the flag-off save payload is unchanged.
  const handleChangeSubtypePriority = (
    subtype: InternalNotificationSubtype,
    categoryId: number,
    priority: InternalNotificationPriority | null
  ) => {
    setSubtypesByCategory(prev => ({
      ...prev,
      [categoryId]: prev[categoryId].map(s =>
        s.internal_notification_subtype_id === subtype.internal_notification_subtype_id
          ? { ...s, tenant_priority: priority }
          : s
      )
    }));

    setPendingSubtypeChanges(prev => {
      const next = new Map(prev);
      const existing = next.get(subtype.internal_notification_subtype_id)
        || { id: subtype.internal_notification_subtype_id, categoryId };
      next.set(subtype.internal_notification_subtype_id, { ...existing, priority });
      return next;
    });
  };

  // Save all pending changes
  const handleSave = async () => {
    setIsSaving(true);
    try {
      // Save category changes
      const categoryPromises = Array.from(pendingCategoryChanges.values()).map(change =>
        updateInternalCategoryAction(change.id, {
          is_enabled: change.is_enabled,
          is_default_enabled: change.is_default_enabled
        })
      );

      // Save subtype changes. Only include `priority` when it was actually
      // changed — the action treats the mere presence of the key as intent
      // (a bare `undefined` would clear the override), so we must not send it
      // for enable/disable-only edits.
      const subtypePromises = Array.from(pendingSubtypeChanges.values()).map(change => {
        const updates: Parameters<typeof updateInternalSubtypeAction>[1] = {
          is_enabled: change.is_enabled,
          is_default_enabled: change.is_default_enabled
        };
        if ('priority' in change) {
          updates.priority = change.priority;
        }
        return updateInternalSubtypeAction(change.id, updates);
      });

      const results = await Promise.all([...categoryPromises, ...subtypePromises]);
      const firstError = results.find(isNotificationActionError);
      if (firstError) {
        toast.error(getErrorMessage(firstError));
        return;
      }

      // Update original state to current state
      setOriginalCategories([...categories]);
      setOriginalSubtypes({ ...subtypesByCategory });

      // Clear pending changes
      setPendingCategoryChanges(new Map());
      setPendingSubtypeChanges(new Map());

      toast.success(t('notifications.internalCategoriesUi.toasts.saveSuccess', 'Notification settings saved successfully'));
    } catch (error) {
      handleError(error, t('notifications.internalCategoriesUi.errors.saveSettings', 'Failed to save notification settings'));
    } finally {
      setIsSaving(false);
    }
  };

  // Discard all pending changes
  const handleDiscard = () => {
    // Restore original state
    setCategories([...originalCategories]);
    setSubtypesByCategory({ ...originalSubtypes });

    // Clear pending changes
    setPendingCategoryChanges(new Map());
    setPendingSubtypeChanges(new Map());

    setShowDiscardDialog(false);
    toast.success(t('notifications.internalCategoriesUi.toasts.changesDiscarded', 'Changes discarded'));
  };

  // Check if a row has pending changes
  const rowHasChanges = (row: NotificationRow): boolean => {
    if (row.isCategory) {
      return pendingCategoryChanges.has(row.originalId);
    }
    return pendingSubtypeChanges.has(row.originalId);
  };

  // Build flat list with categories and their subtypes interleaved
  const buildFlatList = (): NotificationRow[] => {
    const rows: NotificationRow[] = [];

    categories.forEach(category => {
      // Add category row
      rows.push({
        id: `cat_${category.internal_notification_category_id}`,
        originalId: category.internal_notification_category_id,
        name: category.name,
        description: category.description,
        is_enabled: category.is_enabled,
        is_default_enabled: category.is_default_enabled,
        isCategory: true,
      });

      // Add subtypes if expanded
      if (expandedCategories.has(category.internal_notification_category_id)) {
        const subtypes = subtypesByCategory[category.internal_notification_category_id] || [];
        subtypes.forEach(subtype => {
          rows.push({
            id: `sub_${subtype.internal_notification_subtype_id}`,
            originalId: subtype.internal_notification_subtype_id,
            name: subtype.name,
            description: subtype.description,
            is_enabled: subtype.is_enabled,
            is_default_enabled: subtype.is_default_enabled,
            isCategory: false,
            categoryId: category.internal_notification_category_id,
          });
        });
      }
    });

    return rows;
  };

  const flatList = buildFlatList();

  // The minimum widths keep every column on screen in the right half of a settings section.
  const columns: ColumnDefinition<NotificationRow>[] = [
    {
      title: t('notifications.internalCategoriesUi.columns.name', 'Name'),
      dataIndex: 'name',
      minWidth: '180px',
      render: (value: string, record: NotificationRow) => {
        if (record.isCategory) {
          const isExpanded = expandedCategories.has(record.originalId);
          const isLoading = loadingSubtypes.has(record.originalId);
          return (
            <div
              className="flex items-center"
              id={`expand-internal-category-${record.id}`}
            >
              <div className="p-1 mr-2">
                {isLoading ? (
                  <LoadingIndicator spinnerProps={{ size: 'sm' }} />
                ) : isExpanded ? (
                  <ChevronDown className="h-4 w-4" />
                ) : (
                  <ChevronRight className="h-4 w-4" />
                )}
              </div>
              <span className={`font-semibold ${rowHasChanges(record) ? 'text-blue-600' : 'text-gray-700'}`}>
                {value}
                {rowHasChanges(record) && <span className="ml-1 text-xs">*</span>}
              </span>
            </div>
          );
        } else {
          return (
            <div className="flex items-center pl-8">
              <CornerDownRight className="h-3 w-3 text-muted-foreground mr-2" />
              <span className={`font-medium ${rowHasChanges(record) ? 'text-blue-600' : 'text-gray-700'}`}>
                {value}
                {rowHasChanges(record) && <span className="ml-1 text-xs">*</span>}
              </span>
            </div>
          );
        }
      },
    },
    {
      title: t('notifications.internalCategoriesUi.columns.description', 'Description'),
      dataIndex: 'description',
      keep: 4,
      minWidth: '140px',
      render: (value: string | null) => (
        <span className="text-gray-600">{value || '-'}</span>
      ),
    },
    {
      title: t('notifications.internalCategoriesUi.columns.enabled', 'Enabled'),
      dataIndex: 'is_enabled',
      keep: 1,
      minWidth: '84px',
      render: (value: boolean, record: NotificationRow) => {
        if (record.isCategory) {
          const category = categories.find(c => c.internal_notification_category_id === record.originalId)!;
          return (
            <div onClick={(e) => e.stopPropagation()}>
              <Switch
                id={`internal-category-enabled-${record.id}`}
                checked={value}
                onCheckedChange={() => handleToggleCategory(category, 'is_enabled')}
              />
            </div>
          );
        } else {
          const category = categories.find(c => c.internal_notification_category_id === record.categoryId);
          const subtype = subtypesByCategory[record.categoryId!]?.find(s => s.internal_notification_subtype_id === record.originalId);
          if (!subtype) return null;
          return (
            <div onClick={(e) => e.stopPropagation()}>
              <Switch
                id={`internal-subtype-enabled-${record.id}`}
                checked={value}
                onCheckedChange={() => handleToggleSubtype(subtype, 'is_enabled', record.categoryId!)}
                disabled={!category?.is_enabled}
              />
            </div>
          );
        }
      },
    },
    {
      title: t('notifications.internalCategoriesUi.columns.defaultForUsers', 'Default for users'),
      dataIndex: 'is_default_enabled',
      keep: 3,
      minWidth: '104px',
      render: (value: boolean, record: NotificationRow) => {
        if (record.isCategory) {
          const category = categories.find(c => c.internal_notification_category_id === record.originalId)!;
          return (
            <div onClick={(e) => e.stopPropagation()}>
              <Switch
                id={`internal-category-default-${record.id}`}
                checked={value}
                onCheckedChange={() => handleToggleCategory(category, 'is_default_enabled')}
              />
            </div>
          );
        } else {
          const category = categories.find(c => c.internal_notification_category_id === record.categoryId);
          const subtype = subtypesByCategory[record.categoryId!]?.find(s => s.internal_notification_subtype_id === record.originalId);
          if (!subtype) return null;
          return (
            <div onClick={(e) => e.stopPropagation()}>
              <Switch
                id={`internal-subtype-default-${record.id}`}
                checked={value}
                onCheckedChange={() => handleToggleSubtype(subtype, 'is_default_enabled', record.categoryId!)}
                disabled={!category?.is_enabled}
              />
            </div>
          );
        }
      },
    },
    {
      title: t('notifications.internalCategoriesUi.columns.actions', 'Actions'),
      dataIndex: 'id',
      keep: 'always',
      minWidth: '80px',
      width: '10%',
      render: (value: string, record: NotificationRow) => {
        if (record.isCategory) {
          const category = categories.find(c => c.internal_notification_category_id === record.originalId)!;
          return (
            <div onClick={(e) => e.stopPropagation()}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button id={`internal-category-${value}-actions-button`} variant="ghost" className="h-8 w-8 p-0">
                    <MoreVertical className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    id={`enable-all-internal-subtypes-${value}`}
                    onClick={async () => {
                      await loadSubtypes(category.internal_notification_category_id);
                      const subtypes = subtypesByCategory[category.internal_notification_category_id] || [];
                      subtypes.forEach(subtype => {
                        if (!subtype.is_enabled) {
                          handleToggleSubtype(subtype, 'is_enabled', category.internal_notification_category_id);
                        }
                      });
                    }}
                    disabled={!category.is_enabled}
                  >
                    {t('notifications.internalCategoriesUi.actions.enableAllSubtypes', 'Enable all subtypes')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    id={`disable-all-internal-subtypes-${value}`}
                    onClick={async () => {
                      await loadSubtypes(category.internal_notification_category_id);
                      const subtypes = subtypesByCategory[category.internal_notification_category_id] || [];
                      subtypes.forEach(subtype => {
                        if (subtype.is_enabled) {
                          handleToggleSubtype(subtype, 'is_enabled', category.internal_notification_category_id, true);
                        }
                      });
                    }}
                  >
                    {t('notifications.internalCategoriesUi.actions.disableAllSubtypes', 'Disable all subtypes')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        } else {
          const category = categories.find(c => c.internal_notification_category_id === record.categoryId);
          const subtype = subtypesByCategory[record.categoryId!]?.find(s => s.internal_notification_subtype_id === record.originalId);
          if (!subtype) return null;

          return (
            <div onClick={(e) => e.stopPropagation()}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button id={`internal-subtype-${value}-actions-button`} variant="ghost" className="h-8 w-8 p-0">
                    <MoreVertical className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    id={`toggle-internal-subtype-enabled-${value}`}
                    onClick={() => handleToggleSubtype(subtype, 'is_enabled', record.categoryId!)}
                    disabled={!category?.is_enabled}
                  >
                    {subtype.is_enabled ? t('notifications.internalCategoriesUi.actions.disable', 'Disable') : t('notifications.internalCategoriesUi.actions.enable', 'Enable')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    id={`toggle-internal-subtype-default-${value}`}
                    onClick={() => handleToggleSubtype(subtype, 'is_default_enabled', record.categoryId!)}
                  >
                    {subtype.is_default_enabled ? t('notifications.internalCategoriesUi.actions.disableDefault', 'Disable default') : t('notifications.internalCategoriesUi.actions.enableDefault', 'Enable default')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        }
      },
    },
  ];

  // Priority selector column, inserted before the trailing Actions column.
  const priorityOptions = [
    { value: 'high', label: t('notifications.internalCategoriesUi.priority.high', 'High') },
    { value: 'normal', label: t('notifications.internalCategoriesUi.priority.normal', 'Normal') },
    { value: 'low', label: t('notifications.internalCategoriesUi.priority.low', 'Low') },
  ];

  const priorityColumn: ColumnDefinition<NotificationRow> = {
    title: t('notifications.internalCategoriesUi.columns.priority', 'Priority'),
    dataIndex: 'id',
    keep: 2,
    width: '18%',
    minWidth: '150px',
    render: (_value: string, record: NotificationRow) => {
      // Priority is a subtype-level concept; category rows have none.
      if (record.isCategory) {
        return null;
      }
      const category = categories.find(c => c.internal_notification_category_id === record.categoryId);
      const subtype = subtypesByCategory[record.categoryId!]?.find(
        s => s.internal_notification_subtype_id === record.originalId
      );
      if (!subtype) return null;

      const effectivePriority = subtype.tenant_priority ?? subtype.default_priority ?? 'normal';
      const hasOverride = subtype.tenant_priority != null;

      return (
        <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
          <CustomSelect
            id={`internal-subtype-priority-${record.id}`}
            size="sm"
            value={effectivePriority}
            options={priorityOptions}
            disabled={!category?.is_enabled}
            onValueChange={(v) =>
              handleChangeSubtypePriority(subtype, record.categoryId!, v as InternalNotificationPriority)
            }
          />
          {hasOverride && (
            <Button
              id={`reset-internal-subtype-priority-${record.id}`}
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
              title={t('notifications.internalCategoriesUi.actions.resetToDefault', 'Reset to default')}
              aria-label={t('notifications.internalCategoriesUi.actions.resetToDefault', 'Reset to default')}
              onClick={() => handleChangeSubtypePriority(subtype, record.categoryId!, null)}
            >
              <RotateCcw className="h-4 w-4" />
            </Button>
          )}
        </div>
      );
    },
  };

  columns.splice(columns.length - 1, 0, priorityColumn);

  return (
    <>
      <div className="text-sm text-muted-foreground">
        <p>
          {t('notifications.internalCategoriesUi.intro', 'Control which internal notification types are available and set defaults for new users.')}
        </p>
        <ul className="mt-fact ml-4 list-disc space-y-fact">
          <li><strong>{t('notifications.internalCategoriesUi.enabledLabel', 'Enabled:')}</strong> {t('notifications.internalCategoriesUi.enabledDescription', 'Controls whether this notification type is active in the system')}</li>
          <li><strong>{t('notifications.internalCategoriesUi.defaultForUsersLabel', 'Default for users:')}</strong> {t('notifications.internalCategoriesUi.defaultForUsersDescription', 'Sets whether new users have this notification enabled by default')}</li>
        </ul>
      </div>

      {hasUnsavedChanges && (
        <Alert variant="info">
          <AlertDescription>
            {t('notifications.internalCategoriesUi.unsavedChangesAlert', 'You have unsaved changes. Click "Save changes" to apply them.')}
          </AlertDescription>
        </Alert>
      )}

      <DataTable
        id="internal-notification-categories-table"
        persistPageSize={false}
        data={flatList}
        columns={columns}
        pagination={true}
        currentPage={currentPage}
        onPageChange={setCurrentPage}
        pageSize={pageSize}
        onItemsPerPageChange={handlePageSizeChange}
        onRowClick={(row: NotificationRow) => {
          // Only expand/collapse for category rows
          if (row.isCategory && !loadingSubtypes.has(row.originalId)) {
            handleToggleExpand(row.originalId);
          }
        }}
      />

      {hasUnsavedChanges && (
        <FormActions
          id="internal-notification-changes"
          saveId="save-internal-notification-changes"
          mode="edit"
          isSaving={isSaving}
          onSave={handleSave}
          className="justify-start"
        >
          <Button
            id="discard-internal-notification-changes"
            variant="outline"
            onClick={() => setShowDiscardDialog(true)}
            disabled={isSaving}
          >
            {t('notifications.internalCategoriesUi.actions.discardChanges', 'Discard changes')}
          </Button>
        </FormActions>
      )}

      {/* Discard confirmation dialog */}
      <ConfirmationDialog
        id="discard-internal-notification-changes-dialog"
        isOpen={showDiscardDialog}
        onClose={() => setShowDiscardDialog(false)}
        onConfirm={handleDiscard}
        title={t('notifications.internalCategoriesUi.discardDialog.title', 'Discard changes?')}
        message={t('notifications.internalCategoriesUi.discardDialog.message', 'Are you sure you want to discard all unsaved changes? This action cannot be undone.')}
        confirmLabel={t('notifications.internalCategoriesUi.actions.discardChanges', 'Discard changes')}
        cancelLabel={t('notifications.internalCategoriesUi.actions.cancel', 'Cancel')}
      />
    </>
  );
}
