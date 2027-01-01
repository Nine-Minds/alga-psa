'use client';

import React, { useState, useCallback, useEffect, useRef } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Tabs, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import { ListPage, ListPageActions, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import {
  BookOpen,
  Clock,
  Download,
} from 'lucide-react';
import KBArticleList from './KBArticleList';
import KBArticleFilters from './KBArticleFilters';
import KBArticleEditor from './KBArticleEditor';
import KBArticleReader from './KBArticleReader';
import KBReviewDashboard from './KBReviewDashboard';
import KBImportDialog from './KBImportDialog';
import {
  IKBArticleWithDocument,
  IArticleFilters,
  IKBArticleCategory,
  createArticle,
  getArticlesWithTags,
  getKnowledgeBaseCategories,
} from '../../actions/kbArticleActions';
import { syncCollabSnapshot } from '../../actions/collaborativeEditingActions';
import type { IKnowledgeBasePermissions, ITag } from '@alga-psa/types';
import { toast } from 'react-hot-toast';
import Spinner from '@alga-psa/ui/components/Spinner';
import { TranslatedUnsavedChangesProvider } from '@alga-psa/ui/context';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

type TabValue = 'articles' | 'review';

const KB_BASE_PATH = '/msp/knowledge-base';

const articleUrl = (articleId: string, mode: 'read' | 'edit' = 'read') =>
  `${KB_BASE_PATH}?${new URLSearchParams({ article: articleId, ...(mode === 'edit' ? { mode } : {}) })}`;

// How long the reading view waits for live edits left behind to be stored.
const PENDING_EDITS_TIMEOUT_MS = 5_000;

interface KnowledgeBasePageProps {
  activeTab?: TabValue;
  aiAssistantEnabled?: boolean;
}

export default function KnowledgeBasePage({ activeTab = 'articles', aiAssistantEnabled = false }: KnowledgeBasePageProps) {
  const { t } = useTranslation('msp/knowledge-base');
  const { t: tCommon } = useTranslation('common');
  const tRef = useRef(t);
  tRef.current = t;
  const router = useRouter();
  const searchParams = useSearchParams();

  const openArticleId = searchParams?.get('article') ?? null;
  const isEditMode = searchParams?.get('mode') === 'edit';

  // Article whose reading view opened the editor, so Done can go back to it.
  const editOpenedFromReadingRef = useRef<string | null>(null);
  // Article whose live editor is in use and was not yet closed with Done. Not
  // set for the fallback editor: its Save is newer than what the room holds.
  const liveEditRef = useRef<{ articleId: string; documentId: string } | null>(null);
  const pendingStoreRef = useRef<Promise<unknown> | null>(null);

  const [filters, setFilters] = useState<IArticleFilters>({});
  const [listKey, setListKey] = useState(0);
  const [userId, setUserId] = useState<string>('');
  const [userName, setUserName] = useState<string>('');
  const [tenantId, setTenantId] = useState<string>('');
  const [userLoadError, setUserLoadError] = useState<string | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);

  // Article list data state
  const [articles, setArticles] = useState<IKBArticleWithDocument[]>([]);
  const [articleTags, setArticleTags] = useState<Record<string, ITag[]>>({});
  const [articleClients, setArticleClients] = useState<Record<string, Array<{ client_id: string; client_name: string }>>>({});
  const [articleSources, setArticleSources] = useState<Record<string, { integration: string; url: string | null; stale: boolean }>>({});
  // Until the server has answered, nothing that writes is offered.
  const [permissions, setPermissions] = useState<IKnowledgeBasePermissions | null>(null);
  const [availableTags, setAvailableTags] = useState<ITag[]>([]);
  const [categories, setCategories] = useState<IKBArticleCategory[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [isLoadingArticles, setIsLoadingArticles] = useState(true);

  const fetchArticles = useCallback(async () => {
    setIsLoadingArticles(true);
    try {
      const result = await getArticlesWithTags(currentPage, pageSize, filters);
      if (isActionPermissionError(result) || isActionMessageError(result)) {
        toast.error(getErrorMessage(result));
        setPermissions(null);
        return;
      }
      setArticles(result.articles);
      setTotal(result.total);
      setTotalPages(result.totalPages);
      setArticleTags(result.articleTags);
      setAvailableTags(result.availableTags);
      setArticleClients(result.articleClients ?? {});
      setArticleSources(result.articleSources ?? {});
      setPermissions(result.permissions);
    } catch (error) {
      handleError(error, tRef.current('page.feedback.loadError', { defaultValue: 'Failed to load articles' }));
    } finally {
      setIsLoadingArticles(false);
    }
  }, [currentPage, pageSize, filters]);

  const isArticleOpen = Boolean(openArticleId);

  // Closing an article refetches the list, whichever link or button closed it.
  useEffect(() => {
    if (!isArticleOpen) void fetchArticles();
  }, [fetchArticles, listKey, isArticleOpen]);

  useEffect(() => {
    let isMounted = true;

    const loadCategories = async () => {
      try {
        const result = await getKnowledgeBaseCategories();
        if (isActionPermissionError(result) || isActionMessageError(result)) {
          toast.error(getErrorMessage(result));
          return;
        }

        if (isMounted) {
          setCategories(result);
        }
      } catch (error) {
        handleError(error, tRef.current('page.feedback.categoryLoadError', { defaultValue: 'Failed to load categories' }));
      }
    };

    loadCategories();

    return () => {
      isMounted = false;
    };
  }, []);

  const handlePageChange = useCallback((page: number) => {
    setCurrentPage(page);
  }, []);

  const handlePageSizeChange = useCallback((size: number) => {
    setPageSize(size);
    setCurrentPage(1);
  }, []);

  const handleRefresh = useCallback(() => {
    setListKey((k) => k + 1);
  }, []);

  // Load user on mount
  React.useEffect(() => {
    const loadUser = async () => {
      try {
        const user = await getCurrentUser();
        if (user?.user_id) {
          setUserId(user.user_id);
          const nameParts = [user.first_name, user.last_name].filter(Boolean);
          setUserName(nameParts.join(' ').trim() || user.email || tCommon('documents.fallbackUserName', {
            defaultValue: 'User',
          }));
          setTenantId(user.tenant ?? '');
        } else {
          setUserLoadError(t('page.feedback.userLoadError', { defaultValue: 'Failed to load user. Article editing is unavailable.' }));
        }
      } catch (error) {
        console.error('Failed to get user:', error);
        setUserLoadError(t('page.feedback.userLoadError', { defaultValue: 'Failed to load user. Article editing is unavailable.' }));
      }
    };
    loadUser();
  }, [t]);

  const handleTabChange = useCallback((tab: string) => {
    if (tab === 'review') {
      router.push(`${KB_BASE_PATH}/review`);
    } else {
      router.push(KB_BASE_PATH);
    }
  }, [router]);

  const handleCreateNew = useCallback(async () => {
    try {
      const result = await createArticle({
        title: t('page.newArticleTitle', { defaultValue: 'New article' }),
        articleType: 'how_to',
        audience: 'internal',
      });

      if (isActionPermissionError(result) || isActionMessageError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }

      editOpenedFromReadingRef.current = null;
      router.push(articleUrl(result.article_id, 'edit'), { scroll: false });
    } catch (error) {
      handleError(error, t('page.feedback.createError', { defaultValue: 'Failed to create article' }));
    }
  }, [t, router]);

  const handleOpen = useCallback((article: IKBArticleWithDocument) => {
    router.push(articleUrl(article.article_id));
  }, [router]);

  const handleEdit = useCallback((article: IKBArticleWithDocument) => {
    editOpenedFromReadingRef.current = null;
    router.push(articleUrl(article.article_id, 'edit'));
  }, [router]);

  const handleEditFromReading = () => {
    if (!openArticleId) return;
    if (userLoadError) {
      toast.error(userLoadError);
      return;
    }
    editOpenedFromReadingRef.current = openArticleId;
    router.push(articleUrl(openArticleId, 'edit'));
  };

  const handleLiveDocumentChange = (documentId: string | null) => {
    liveEditRef.current = openArticleId && documentId ? { articleId: openArticleId, documentId } : null;
  };

  const handleEditDenied = () => {
    if (openArticleId) router.replace(articleUrl(openArticleId));
  };

  const handleDone = () => {
    if (!openArticleId) return;
    liveEditRef.current = null; // everything is stored already
    // The reading view is the previous history entry when Edit was pressed on
    // it; going back keeps the browser's Back button from returning to editing.
    if (editOpenedFromReadingRef.current === openArticleId) router.back();
    else router.replace(articleUrl(openArticleId));
  };

  // Browser Back or a link closes the editor without Done. The live server
  // stores the text a moment later, so the reading view first asks for it to be
  // stored now. A failure is not an error here: the room is already closed and
  // its text stored, or the text on record is the newest there is.
  const storeEditsLeftBehind = () => {
    const liveEdit = liveEditRef.current;
    if (liveEdit && liveEdit.articleId === openArticleId) {
      liveEditRef.current = null;
      pendingStoreRef.current = Promise.race([
        syncCollabSnapshot(liveEdit.documentId).catch((error) => {
          console.warn('[KnowledgeBasePage] Could not store live edits before reading:', error);
        }),
        new Promise((resolve) => setTimeout(resolve, PENDING_EDITS_TIMEOUT_MS)),
      ]).finally(() => {
        pendingStoreRef.current = null;
      });
    }
    return pendingStoreRef.current;
  };

  const handleBack = useCallback(() => {
    router.push(KB_BASE_PATH);
  }, [router]);

  const handleClearFilters = useCallback(() => {
    setFilters({});
  }, []);

  if (openArticleId && isEditMode && !userLoadError) {
    if (!userId) {
      return (
        <div className="flex items-center justify-center h-64">
          <Spinner size="sm" />
        </div>
      );
    }
    return (
      <TranslatedUnsavedChangesProvider>
        <KBArticleEditor
          key={openArticleId}
          articleId={openArticleId}
          userId={userId}
          userName={userName}
          tenantId={tenantId}
          aiAssistantEnabled={aiAssistantEnabled}
          onBack={handleBack}
          onDone={handleDone}
          onEditDenied={handleEditDenied}
          onLiveDocumentChange={handleLiveDocumentChange}
          categories={categories}
        />
      </TranslatedUnsavedChangesProvider>
    );
  }

  if (openArticleId) {
    return (
      <KBArticleReader
        articleId={openArticleId}
        categories={categories}
        onBack={handleBack}
        onEdit={handleEditFromReading}
        beforeLoad={storeEditsLeftBehind}
      />
    );
  }

  return (
    <ListPage>
      {/* Header */}
      <ListPageHeading
        title={t('page.title', { defaultValue: 'Knowledge base' })}
        summary={activeTab === 'articles' && t('list.countSummary', { defaultValue: '{{count}} article(s)', count: total })}
        actions={activeTab === 'articles' && permissions?.canCreate && (
          <ListPageActions
            id="kb-page"
            secondary={[{
              id: 'kb-import-articles',
              label: t('page.actions.import', { defaultValue: 'Import' }),
              icon: Download,
              onSelect: () => setImportDialogOpen(true),
              disabled: !userId,
            }]}
            primary={
              <CreateButton id="kb-new-article" onClick={handleCreateNew} disabled={!userId} label={t('page.actions.newArticle', { defaultValue: 'New article' })} />
            }
          />
        )}
      />

      {userLoadError && (
        <div className="mb-block p-tile rounded-md bg-destructive/10 text-destructive text-sm">
          {userLoadError}
        </div>
      )}

      {/* Tabs */}
      <Tabs value={activeTab} onValueChange={handleTabChange}>
        <TabsList className="mb-head">
          <TabsTrigger value="articles">
            <BookOpen className="w-4 h-4 mr-toolbar" />
            {t('page.tabs.articles', { defaultValue: 'Articles' })}
          </TabsTrigger>
          <TabsTrigger value="review">
            <Clock className="w-4 h-4 mr-toolbar" />
            {t('page.tabs.reviewDashboard', { defaultValue: 'Review dashboard' })}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {activeTab === 'articles' && (
        <div className="flex gap-block">
          {/* Filters Sidebar */}
          <div className="w-64 flex-shrink-0">
            <KBArticleFilters
              filters={filters}
              onFiltersChange={(f) => { setFilters(f); setCurrentPage(1); }}
              onClearFilters={handleClearFilters}
              categories={categories}
              availableTags={availableTags}
            />
          </div>

          {/* Article List */}
          <div className="flex-1 min-w-0">
            <KBArticleList
              key={listKey}
              articles={articles}
              total={total}
              totalPages={totalPages}
              articleTags={articleTags}
              articleClients={articleClients}
              articleSources={articleSources}
              currentPage={currentPage}
              pageSize={pageSize}
              isLoading={isLoadingArticles}
              onPageChange={handlePageChange}
              onPageSizeChange={handlePageSizeChange}
              onRefresh={handleRefresh}
              permissions={permissions}
              onOpen={handleOpen}
              onEdit={handleEdit}
              onCreateNew={permissions?.canCreate ? handleCreateNew : undefined}
            />
          </div>
        </div>
      )}

      {activeTab === 'review' && (
        <KBReviewDashboard
          onEditArticle={handleOpen}
          onReviewArticle={handleOpen}
        />
      )}

      <KBImportDialog
        isOpen={importDialogOpen}
        onClose={() => setImportDialogOpen(false)}
        onImportComplete={() => setListKey((k) => k + 1)}
      />
    </ListPage>
  );
}
