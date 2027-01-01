'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import type { DocumentFilters as DocumentFilterType } from '@alga-psa/types';
import Documents from './Documents';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { CollapseToggleButton } from '@alga-psa/ui/components/CollapseToggleButton';
import { UnsavedChangesProvider } from '@alga-psa/ui/context';
import { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { getDistinctEntityTypes, getDocumentAssociationEntityTypes } from '../actions/documentActions';
import { getCurrentUser, getAllUsersBasic } from '@alga-psa/user-composition/actions';
import type { IUser } from '@alga-psa/types';
import { toast } from 'react-hot-toast';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import DocumentFilters from './DocumentFilters';
import DocumentsPageSkeleton from './DocumentsPageSkeleton';
import { DocumentTemplatesSettings } from './settings';
import { ChevronRight, Settings2 } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { CustomTabs } from '@alga-psa/ui/components/CustomTabs';
import { documentEntityTypeLabel } from '../lib/entityTypeLabel';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useSearchParams, useRouter } from 'next/navigation';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import HuduDocumentsTab from './HuduDocumentsTab';
import { useHuduDocumentsTab } from './useHuduDocumentsTab';

const FILTERS_PANE_COLLAPSED_SETTING = 'documents_filters_pane_collapsed';
const DOCUMENT_FILTER_ENTITY_TYPES = ['client', 'contact', 'ticket', 'asset', 'project_task', 'contract', 'quote', 'opportunity', 'invoice', 'sales_order', 'product'];

export default function DocumentsPage() {
  const { t } = useTranslation('common');
  const searchParams = useSearchParams();
  const router = useRouter();
  const currentFolder = searchParams?.get('folder') ?? null;
  const huduDocsTab = useHuduDocumentsTab();

  // Use user preference for filters pane collapsed state
  const {
    value: isFiltersPaneCollapsed,
    setValue: setIsFiltersPaneCollapsed
  } = useUserPreference<boolean>(
    FILTERS_PANE_COLLAPSED_SETTING,
    {
      defaultValue: false,
      localStorageKey: FILTERS_PANE_COLLAPSED_SETTING,
      debounceMs: 300
    }
  );

  const [showDefaultFolders, setShowDefaultFolders] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string>('');
  const [allUsersData, setAllUsersData] = useState<IUser[]>([]);
  const [entityTypes, setEntityTypes] = useState<string[] | null>(null);
  // Empty until the types are known: the picker then offers its own standard types.
  const entityTypeOptions = useMemo<SelectOption[]>(() => entityTypes === null ? [] : [
    { value: 'all_entities', label: t('documents.filters.entityOptions.allTypes', { defaultValue: 'All entity types' }) },
    ...entityTypes.map((value) => ({ value, label: documentEntityTypeLabel(value, t) })),
  ], [entityTypes, t]);
  const [error, setError] = useState<string | null>(null);

  // Use a ref to track if this is the first render to avoid unnecessary filter updates
  const isFirstRender = useRef(true);

  const [filterInputs, setFilterInputs] = useState<DocumentFilterType>({
    entityType: '',
    entityId: '',
    entityLabel: '',
    searchTerm: '',
    uploadedBy: '',
    updated_at_start: '',
    updated_at_end: '',
    sortBy: 'updated_at',
    sortOrder: 'desc',
    showAllDocuments: false,
    folder_path: currentFolder || undefined
  });

  // Documents.tsx handles its own fetching in folder mode - no need for useDocuments here
  // This avoids duplicate fetching since Documents.tsx calls getDocumentsByFolder internally

  const handleFiltersChange = (newFilters: DocumentFilterType) => {
    setFilterInputs(newFilters);
  };

  const handleClearFilters = () => {
    const clearedFilters: DocumentFilterType = {
      entityType: '',
      entityId: '',
      entityLabel: '',
      searchTerm: '',
      uploadedBy: '',
      updated_at_start: '',
      updated_at_end: '',
      sortBy: 'updated_at',
      sortOrder: 'desc',
      showAllDocuments: false,
      folder_path: currentFolder || undefined
    };
    setFilterInputs(clearedFilters);
  };

  // Documents.tsx handles refresh internally via its own refreshDocuments callback

  const handleFolderNavigate = (folderPath: string | null, clearShowAll: boolean = true) => {
    const params = new URLSearchParams(searchParams?.toString() ?? '');
    if (folderPath) {
      params.set('folder', folderPath);
    } else {
      params.delete('folder');
    }
    const newUrl = params.toString() ? `?${params.toString()}` : window.location.pathname;
    router.replace(newUrl);

    // Update filters immediately for responsive UI
    if (clearShowAll) {
      setFilterInputs(prev => ({
        ...prev,
        showAllDocuments: false,
        folder_path: folderPath || undefined
      }));
    }
  };

  const handleShowAllDocuments = () => {
    // Navigate to root folder (no folder parameter)
    const params = new URLSearchParams(searchParams?.toString() ?? '');
    params.delete('folder');
    const newUrl = window.location.pathname;
    router.replace(newUrl);

    // Set showAllDocuments flag to display all documents without folder hierarchy
    setFilterInputs({
      ...filterInputs,
      showAllDocuments: true,
      folder_path: undefined
    });
  };


  // Update folder_path and clear showAllDocuments flag when folder changes
  // Skip the first render since initial state already has the correct folder_path
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }

    setFilterInputs(prev => {
      // Only update if folder actually changed to avoid unnecessary re-renders
      const newFolderPath = currentFolder || undefined;
      if (prev.folder_path === newFolderPath) {
        return prev;
      }
      return {
        ...prev,
        folder_path: newFolderPath,
        showAllDocuments: currentFolder ? false : prev.showAllDocuments
      };
    });
  }, [currentFolder]);

  useEffect(() => {
    let mounted = true;

    const initialize = async () => {
      if (initialized) return;

      try {
        setError(null);

        const [user, allUsersResponse, dbEntityTypes, permittedEntityTypes] = await Promise.all([
          getCurrentUser(),
          getAllUsersBasic(),
          getDistinctEntityTypes(),
          getDocumentAssociationEntityTypes('read').catch(() => [] as string[]),
        ]);

        if (!mounted) return;

        if (user) {
          setCurrentUserId(user.user_id);
        } else {
          const noUserMessage = t('documents.page.noCurrentUser', { defaultValue: 'No current user found' });
          setError(noUserMessage);
          toast.error(noUserMessage);
        }

        if (allUsersResponse && Array.isArray(allUsersResponse)) {
          setAllUsersData(allUsersResponse);
        } else {
          console.error('Failed to fetch users for filter or response was not an array:', allUsersResponse);
          setAllUsersData([]);
        }

        if (dbEntityTypes && Array.isArray(dbEntityTypes)) {
          // The standard types are offered only where the viewer holds the permission to search them.
          const permitted = new Set(permittedEntityTypes);
          setEntityTypes(Array.from(new Set([
            ...DOCUMENT_FILTER_ENTITY_TYPES.filter((entityType) => permitted.has(entityType)),
            ...dbEntityTypes
          ])));
        } else {
          console.error('Failed to fetch entity types or response was not an array:', dbEntityTypes);
          setEntityTypes([]);
        }
      } catch (error) {
        if (mounted) {
          const initializeFailedMessage = t('documents.page.initializeFailed', {
            defaultValue: 'Failed to initialize',
          });
          setError(initializeFailedMessage);
          handleError(error, initializeFailedMessage);
        }
      } finally {
        if (mounted) {
          setInitialized(true);
        }
      }
    };

    initialize();

    return () => {
      mounted = false;
    };
  }, []); // Run once on mount


  if (!initialized) {
    return <DocumentsPageSkeleton />;
  }

  // Only use local error state - Documents.tsx handles its own error display in folder mode
  const displayError = error;

  const documentsView = showDefaultFolders ? (
    <Card className="p-card">
      <DocumentTemplatesSettings />
    </Card>
  ) : (
    <div className="flex gap-block">
      {/* Collapsed Filters Button */}
      {isFiltersPaneCollapsed && (
        <div className="flex-shrink-0">
          <CollapseToggleButton
            id="documents-show-filters-button"
            isCollapsed={true}
            collapsedLabel={t('documents.filters.show', { defaultValue: 'Show filters' })}
            expandedLabel={t('documents.filters.collapse', { defaultValue: 'Collapse filters' })}
            expandDirection="right"
            onClick={() => setIsFiltersPaneCollapsed(false)}
          />
        </div>
      )}

      {/* Left Column - Filters */}
      {!isFiltersPaneCollapsed && (
        <div className="w-80 relative">
          <div className="absolute top-2 right-2 z-10">
            <CollapseToggleButton
              id="documents-collapse-filters-button"
              isCollapsed={false}
              collapsedLabel={t('documents.filters.show', { defaultValue: 'Show filters' })}
              expandedLabel={t('documents.filters.collapse', { defaultValue: 'Collapse filters' })}
              expandDirection="right"
              onClick={() => setIsFiltersPaneCollapsed(true)}
            />
          </div>
          <DocumentFilters
            filters={filterInputs}
            onFiltersChange={handleFiltersChange}
            onClearFilters={handleClearFilters}
            entityTypeOptions={entityTypeOptions}
            allUsersData={allUsersData}
            onShowAllDocuments={handleShowAllDocuments}
            showAllDocumentsButton={true}
          />
        </div>
      )}

      {/* Right Column - Documents */}
      <div className="flex-1">
        <Card className="p-card">
          {displayError ? (
            <Alert variant="destructive">
              <AlertDescription>{displayError}</AlertDescription>
            </Alert>
          ) : (
            <Documents
              id='documents'
              documents={[]}
              gridColumns={3}
              userId={currentUserId}
              searchTermFromParent={filterInputs.searchTerm}
              filters={filterInputs}
            />
          )}
        </Card>
      </div>
    </div>
  );

  return (
    <UnsavedChangesProvider>
    <ListPage>
      <ListPageHeading
        title={
          <span className="flex flex-wrap items-center gap-toolbar">
            <button
              onClick={() => { handleFolderNavigate(null); setShowDefaultFolders(false); }}
              className="hover:text-blue-600 transition-colors"
            >
              <span>{t('documents.title', { defaultValue: 'Documents' })}</span>
            </button>
            {showDefaultFolders && (
              <>
                <ChevronRight className="w-5 h-5 text-gray-400" />
                <span className="text-lg font-medium text-gray-600 dark:text-[rgb(var(--color-text-400))]">{t('documents.page.defaultFolders', {
                  defaultValue: 'Default folders',
                })}</span>
              </>
            )}
            {!showDefaultFolders && currentFolder && (
              <>
                {currentFolder.split('/').filter(p => p).map((part, index, parts) => {
                  const path = '/' + parts.slice(0, index + 1).join('/');
                  return (
                    <React.Fragment key={path}>
                      <ChevronRight className="w-5 h-5 text-gray-400" />
                      <button
                        onClick={() => handleFolderNavigate(path)}
                        className="hover:text-blue-600 transition-colors"
                      >
                        {part}
                      </button>
                    </React.Fragment>
                  );
                })}
              </>
            )}
          </span>
        }
        actions={
          <Button
            id="documents-default-folders-toggle"
            variant={showDefaultFolders ? 'soft' : 'outline'}
            className="w-control px-0"
            onClick={() => setShowDefaultFolders(prev => !prev)}
            aria-label={t('documents.page.configureDefaultFolders', { defaultValue: 'Configure default folders' })}
            title={t('documents.page.configureDefaultFolders', { defaultValue: 'Configure default folders' })}
          >
            <Settings2 className="w-5 h-5" />
          </Button>
        }
      />

      {huduDocsTab.visible ? (
        <CustomTabs
          idPrefix="documents-page"
          tabs={[
            {
              id: 'documents',
              label: t('documents.huduTab.documentsTabLabel', 'Documents'),
              content: documentsView,
            },
            {
              id: 'hudu',
              label: t('documents.huduTab.tabLabel', 'Hudu'),
              content: <HuduDocumentsTab />,
            },
          ]}
        />
      ) : (
        documentsView
      )}
    </ListPage>
    </UnsavedChangesProvider>
  );
}
