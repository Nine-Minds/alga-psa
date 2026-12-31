'use client';

import React, { useState, useCallback, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { AsyncClientPicker } from '@alga-psa/ui/components/AsyncClientPicker';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { RecordHeading, RecordPage } from '@alga-psa/ui/components/RecordPage';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  Save,
  Eye,
  ThumbsUp,
  ThumbsDown,
  AlertCircle,
  Calendar,
  Tags,
  Send,
  CheckCircle,
  Archive,
  Trash2,
} from 'lucide-react';
import { CollaborativeEditor } from '../CollaborativeEditor';
import type { CollaborativeEditorHandle } from '../CollaborativeEditor';
import { DocumentEditor } from '../DocumentEditor';
import { syncCollabSnapshot } from '../../actions/collaborativeEditingActions';
import { updateBlockContent } from '../../actions/documentBlockContentActions';
import { searchUsersForMentions } from '@alga-psa/user-composition/actions';
import {
  getArticle,
  updateArticle,
  publishArticle,
  deleteArticle,
  IKBArticleWithDocument,
  IUpdateArticleInput,
  IKBArticleCategory,
  ArticleType,
  ArticleAudience,
  ArticleStatus,
} from '../../actions/kbArticleActions';
import type { KbArticleClientScopeValue } from '@alga-psa/types';
import { TagManager, findTagsByEntityId, isTagActionError } from '@alga-psa/tags';
import type { ITag } from '@alga-psa/types';
import {
  useArticleAudienceOptions,
  useArticleTypeOptions,
  useFormatArticleStatus,
} from '@alga-psa/ui/hooks/useKnowledgeBaseEnumOptions';

const isDocumentActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionPermissionError(value) || isActionMessageError(value);

const STATUS_COLORS: Record<ArticleStatus, string> = {
  draft: 'bg-gray-100 text-gray-700',
  review: 'bg-yellow-100 text-yellow-700',
  published: 'bg-green-100 text-green-700',
  archived: 'bg-red-100 text-red-700',
};

const REVIEW_CYCLE_OPTION_DEFAULTS: SelectOption[] = [
  { value: '', label: 'No review cycle' },
  { value: '30', label: '30 days' },
  { value: '60', label: '60 days' },
  { value: '90', label: '90 days' },
  { value: '180', label: '180 days' },
  { value: '365', label: '1 year' },
];

interface KBArticleEditorProps {
  articleId: string;
  userId: string;
  userName?: string;
  tenantId?: string;
  aiAssistantEnabled?: boolean;
  onBack?: () => void;
  categories?: IKBArticleCategory[];
}

export default function KBArticleEditor({
  articleId,
  userId,
  userName,
  tenantId,
  aiAssistantEnabled = false,
  onBack,
  categories = [],
}: KBArticleEditorProps) {
  const { t } = useTranslation('msp/knowledge-base');
  const { formatDate } = useFormatters();
  const router = useRouter();
  const tRef = useRef(t);
  tRef.current = t;

  const [article, setArticle] = useState<IKBArticleWithDocument | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [hasUnsavedMetadata, setHasUnsavedMetadata] = useState(false);
  const [articleTags, setArticleTags] = useState<ITag[]>([]);
  const [isFallbackMode, setIsFallbackMode] = useState(!userName || !tenantId);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [archiveDialogOpen, setArchiveDialogOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // Explicit "save now" for collaborative content. Live edits autosave
  // server-side (Hocuspocus persistence extension); this forces an immediate
  // flush + preview refresh.
  const collabEditorRef = useRef<CollaborativeEditorHandle | null>(null);
  const isSavingContentRef = useRef(false);
  const [isSavingContent, setIsSavingContent] = useState(false);

  // Auto-fallback if CollaborativeEditor can't connect within 5 seconds
  const collabConnectedRef = useRef(false);
  useEffect(() => {
    if (isFallbackMode) return;
    const timer = setTimeout(() => {
      if (!collabConnectedRef.current) {
        console.warn('[KBArticleEditor] Collab connection timeout, switching to fallback editor');
        setIsFallbackMode(true);
      }
    }, 2000);
    return () => clearTimeout(timer);
  }, [isFallbackMode]);

  // Form state for metadata
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [articleType, setArticleType] = useState<ArticleType>('how_to');
  const [audience, setAudience] = useState<ArticleAudience>('internal');
  const [categoryId, setCategoryId] = useState<string>('');
  const [reviewCycleDays, setReviewCycleDays] = useState<string>('');
  // The optional per-client restriction. Only meaningful for the `client`
  // audience: internal staff always see every article and `public` means the
  // whole internet, which a client list cannot narrow.
  const [clientScope, setClientScope] = useState<KbArticleClientScopeValue>('all');
  const [restrictedClientIds, setRestrictedClientIds] = useState<string[]>([]);

  const formatStatus = useFormatArticleStatus();
  const typeOptions: SelectOption[] = useArticleTypeOptions();
  const audienceOptions: SelectOption[] = useArticleAudienceOptions();

  const clientScopeOptions: SelectOption[] = [
    { value: 'all', label: t('editor.metadata.fields.clientScopeAll', { defaultValue: 'All clients' }) },
    { value: 'restricted', label: t('editor.metadata.fields.clientScopeRestricted', { defaultValue: 'Selected clients' }) },
  ];

  const reviewCycleOptions: SelectOption[] = REVIEW_CYCLE_OPTION_DEFAULTS.map((option) => ({
    ...option,
    label: t(
      option.value ? `shared.reviewCycleOptions.${option.value}` : 'shared.reviewCycleOptions.none',
      { defaultValue: option.label }
    ),
  }));

  const categoryOptions: SelectOption[] = [
    { value: '', label: t('editor.metadata.fields.noCategory', { defaultValue: 'No category' }) },
    ...categories.map((cat) => ({ value: cat.id, label: cat.name })),
  ];
  // Resolve only the displayed option. Loading or saving other metadata must preserve the
  // article's board-owned category id even if another board becomes the representative.
  const displayedCategoryId = categories.find(cat =>
    cat.id === categoryId || cat.aliasIds?.includes(categoryId)
  )?.id ?? categoryId;

  const loadArticle = useCallback(async () => {
    setIsLoading(true);
    try {
      const result = await getArticle(articleId);
      if (isDocumentActionError(result)) {
        toast.error(tRef.current('editor.feedback.permissionDenied', { defaultValue: 'Permission denied' }));
        return;
      }
      const articleData = result as IKBArticleWithDocument | null;
      if (!articleData) {
        toast.error(tRef.current('editor.feedback.notFound', { defaultValue: 'Article not found' }));
        return;
      }
      setArticle(articleData);
      setTitle(articleData.document_name || '');
      setSlug(articleData.slug || '');
      setArticleType(articleData.article_type);
      setAudience(articleData.audience);
      setCategoryId(articleData.category_id || '');
      setReviewCycleDays(articleData.review_cycle_days?.toString() || '');
      setClientScope(articleData.client_scope === 'restricted' ? 'restricted' : 'all');
      setRestrictedClientIds(articleData.client_ids ?? []);

      // Load tags for the article
      try {
        const tags = await findTagsByEntityId(articleData.article_id, 'knowledge_base_article');
        if (isTagActionError(tags)) {
          handleError(tags);
          return;
        }
        setArticleTags(tags);
      } catch (tagError) {
        console.error('Failed to load article tags:', tagError);
      }
    } catch (error) {
      handleError(error, tRef.current('editor.feedback.loadError', { defaultValue: 'Failed to load article' }));
    } finally {
      setIsLoading(false);
    }
  }, [articleId]);

  useEffect(() => {
    loadArticle();
  }, [loadArticle]);

  const handleSaveMetadata = async () => {
    if (!article) return;

    setIsSaving(true);
    try {
      const updates: IUpdateArticleInput = {};

      if (title !== article.document_name) {
        updates.title = title;
      }
      if (slug !== article.slug) {
        updates.slug = slug;
      }
      if (articleType !== article.article_type) {
        updates.articleType = articleType;
      }
      if (audience !== article.audience) {
        updates.audience = audience;
      }
      if ((categoryId || null) !== article.category_id) {
        updates.categoryId = categoryId || null;
      }
      const newReviewCycleDays = reviewCycleDays ? parseInt(reviewCycleDays, 10) : null;
      if (newReviewCycleDays !== article.review_cycle_days) {
        updates.reviewCycleDays = newReviewCycleDays;
      }
      // A public article cannot be restricted, so moving to `public` sends the
      // restriction off in the same call rather than letting the server refuse.
      const nextScope: KbArticleClientScopeValue = audience === 'public' ? 'all' : clientScope;
      const storedClientIds = article.client_ids ?? [];
      const clientIdsChanged =
        nextScope === 'restricted' &&
        (restrictedClientIds.length !== storedClientIds.length ||
          restrictedClientIds.some((id) => !storedClientIds.includes(id)));
      if (nextScope !== (article.client_scope ?? 'all') || clientIdsChanged) {
        updates.clientScope = nextScope;
        updates.clientIds = nextScope === 'restricted' ? restrictedClientIds : [];
      }

      if (Object.keys(updates).length === 0) {
        toast.success(t('editor.feedback.noChanges', { defaultValue: 'No changes to save' }));
        return;
      }

      const result = await updateArticle(article.article_id, updates);
      if (isDocumentActionError(result)) {
        toast.error(t('editor.feedback.saveError', { defaultValue: 'Failed to save article' }));
        return;
      }
      toast.success(t('editor.feedback.saveSuccess', { defaultValue: 'Article metadata saved' }));
      setHasUnsavedMetadata(false);
      // Reload article to get updated data while keeping the editor open.
      await loadArticle();
    } catch (error) {
      handleError(error, t('editor.feedback.saveError', { defaultValue: 'Failed to save article' }));
    } finally {
      setIsSaving(false);
    }
  };

  const handleMetadataChange = () => {
    setHasUnsavedMetadata(true);
  };

  const documentId = article?.document_id;

  // Force an immediate save of the collaborative content. Live edits are
  // autosaved server-side by the Hocuspocus persistence extension (~2s
  // debounce + on disconnect); this is an explicit "save now" that also
  // refreshes the document preview immediately.
  const saveContent = useCallback(async (): Promise<void> => {
    if (!documentId || isFallbackMode || isSavingContentRef.current) return;
    isSavingContentRef.current = true;
    setIsSavingContent(true);
    try {
      const result = await syncCollabSnapshot(documentId);
      if (!result || !('success' in result) || !result.success) {
        // Fallback: write the client-side editor JSON directly.
        const json = collabEditorRef.current?.getJSON();
        if (!json) {
          const message =
            result && 'message' in result && result.message
              ? result.message
              : t('editor.feedback.snapshotSyncFailed', { defaultValue: 'Snapshot sync failed' });
          throw new Error(message);
        }
        const contentResult = await updateBlockContent(documentId, {
          block_data: JSON.stringify(json),
          user_id: userId,
        });
        if (isDocumentActionError(contentResult)) {
          throw new Error(getErrorMessage(contentResult));
        }
      }
      toast.success(
        tRef.current('editor.feedback.contentSaveSuccess', {
          defaultValue: 'Article content saved',
        })
      );
    } catch (error) {
      handleError(
        error,
        tRef.current('editor.feedback.contentSaveError', {
          defaultValue: 'Failed to save article content',
        })
      );
    } finally {
      isSavingContentRef.current = false;
      setIsSavingContent(false);
    }
  }, [documentId, isFallbackMode, userId]);

  const handleStatusChange = async (newStatus: 'review' | 'published' | 'archived') => {
    if (!article) return;

    setIsSaving(true);
    try {
      if (newStatus === 'published') {
        const result = await publishArticle(article.article_id);
        if (isDocumentActionError(result)) {
          toast.error(t('editor.feedback.publishError', { defaultValue: 'Failed to publish article' }));
          return;
        }
        toast.success(t('editor.feedback.publishSuccess', { defaultValue: 'Article published' }));
      } else {
        const result = await updateArticle(article.article_id, { status: newStatus });
        if (isDocumentActionError(result)) {
          toast.error(t('editor.feedback.statusChangeError', { defaultValue: 'Failed to change article status' }));
          return;
        }
        toast.success(
          newStatus === 'review'
            ? t('editor.feedback.submitForReviewSuccess', { defaultValue: 'Article submitted for review' })
            : t('editor.feedback.archiveSuccess', { defaultValue: 'Article archived' })
        );
      }
      await loadArticle();
    } catch (error) {
      handleError(error, t('editor.feedback.statusChangeError', { defaultValue: 'Failed to change article status' }));
    } finally {
      setIsSaving(false);
    }
  };

  const handleArchive = async () => {
    setArchiveDialogOpen(false);
    await handleStatusChange('archived');
  };

  const handleDelete = async () => {
    if (!article) return;
    setIsDeleting(true);
    try {
      const result = await deleteArticle(article.article_id);
      if (isDocumentActionError(result)) {
        toast.error(t('editor.feedback.deleteError', { defaultValue: 'Failed to delete article' }));
        setIsDeleting(false);
        return;
      }
      toast.success(t('editor.feedback.deleteSuccess', { defaultValue: 'Article deleted permanently' }));
      // Close the dialog before navigating so Radix focus-trap doesn't swallow the route change.
      setDeleteDialogOpen(false);
      setArticle(null);
      setTimeout(() => {
        if (onBack) {
          onBack();
          return;
        }
        router.push('/msp/knowledge-base');
        router.refresh();
      }, 0);
    } catch (error) {
      handleError(error, t('editor.feedback.deleteError', { defaultValue: 'Failed to delete article' }));
      setIsDeleting(false);
    }
  };

  const isStale = article?.next_review_due && new Date(article.next_review_due) < new Date();

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Spinner size="sm" />
      </div>
    );
  }

  if (!article) {
    return (
      <div className="flex items-start gap-toolbar">
        {onBack && (
          <BackNav id="kb-editor-back" onBack={onBack} backTo="knowledgeBase" />
        )}
        <div className="flex-1 text-center py-empty">
          <p className="text-muted-foreground">{t('editor.feedback.notFound', { defaultValue: 'Article not found' })}</p>
        </div>
      </div>
    );
  }

  const articleName = title || t('editor.header.untitled', { defaultValue: 'Untitled article' });

  return (
    <RecordPage>
      <RecordHeading
        back={onBack && <BackNav id="kb-editor-back-nav" onBack={onBack} backTo="knowledgeBase" />}
        title={articleName}
        crumb={articleName}
        badges={
          <>
            <Badge className={STATUS_COLORS[article.status]}>
              {formatStatus(article.status)}
            </Badge>
            {isStale && (
              <Badge className="bg-orange-100 text-orange-700">
                <AlertCircle className="w-3 h-3 mr-1" />
                {t('editor.badges.reviewOverdue', { defaultValue: 'Review overdue' })}
              </Badge>
            )}
          </>
        }
        actions={
          <>
            {(article.status === 'draft' || article.status === 'archived') && (
              <Button
                id="kb-editor-delete"
                variant="destructive"
                onClick={() => setDeleteDialogOpen(true)}
                disabled={isSaving || isDeleting}
              >
                <Trash2 className="w-4 h-4 mr-toolbar" />
                {t('editor.actions.delete', { defaultValue: 'Delete permanently' })}
              </Button>
            )}
            {!isFallbackMode && (
              <Button
                id="kb-editor-save-content"
                variant="outline"
                onClick={() => void saveContent()}
                disabled={isSavingContent}
              >
                <Save className="w-4 h-4 mr-toolbar" />
                {isSavingContent
                  ? t('common:actions.saving')
                  : t('common:actions.saveChanges')}
              </Button>
            )}
            {article.status === 'draft' && (
              <>
                <Button
                  id="kb-editor-submit-review"
                  variant="outline"
                  onClick={() => handleStatusChange('review')}
                  disabled={isSaving}
                >
                  <Send className="w-4 h-4 mr-toolbar" />
                  {t('editor.actions.submitForReview', { defaultValue: 'Submit for review' })}
                </Button>
                <Button
                  id="kb-editor-publish"
                  onClick={() => handleStatusChange('published')}
                  disabled={isSaving}
                >
                  <CheckCircle className="w-4 h-4 mr-toolbar" />
                  {t('editor.actions.publish', { defaultValue: 'Publish' })}
                </Button>
              </>
            )}
            {article.status === 'review' && (
              <Button
                id="kb-editor-publish"
                onClick={() => handleStatusChange('published')}
                disabled={isSaving}
              >
                <CheckCircle className="w-4 h-4 mr-toolbar" />
                {t('editor.actions.publish', { defaultValue: 'Publish' })}
              </Button>
            )}
            {article.status === 'published' && (
              <Button
                id="kb-editor-archive"
                variant="outline"
                onClick={() => setArchiveDialogOpen(true)}
                disabled={isSaving}
              >
                <Archive className="w-4 h-4 mr-toolbar" />
                {t('editor.actions.archive', { defaultValue: 'Archive' })}
              </Button>
            )}
          </>
        }
      />

      <div className="flex flex-col gap-block lg:flex-row">
        {/* Main Editor */}
        <div className="min-w-0 flex-1">
          {/* Document Editor */}
          {isFallbackMode ? (
            <DocumentEditor
              documentId={article.document_id}
              userId={userId}
              initialContent={article.block_data ?? null}
              imageNamePrefix={article.slug}
            />
          ) : (
            <CollaborativeEditor
              documentId={article.document_id}
              tenantId={tenantId || article.tenant || ''}
              userId={userId}
              userName={userName || userId}
              editorRef={collabEditorRef}
              searchMentions={searchUsersForMentions}
              aiAssistantEnabled={aiAssistantEnabled}
              initialContent={article.block_data ?? undefined}
              imageNamePrefix={article.slug}
              onConnectionStatusChange={(status) => {
                if (status === 'connected') collabConnectedRef.current = true;
                if (status === 'disconnected') setIsFallbackMode(true);
              }}
            />
          )}
        </div>

        {/* Metadata Sidebar */}
        <div className="w-full lg:w-80 space-y-block">
          {/* Article Stats */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">{t('editor.stats.title', { defaultValue: 'Statistics' })}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <div className="flex items-center justify-between text-sm">
                <span className="flex items-center gap-toolbar text-muted-foreground">
                  <Eye className="w-4 h-4" />
                  {t('editor.stats.views', { defaultValue: 'Views' })}
                </span>
                <span className="font-medium">{article.view_count}</span>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="flex items-center gap-toolbar text-muted-foreground">
                  <ThumbsUp className="w-4 h-4" />
                  {t('editor.stats.helpful', { defaultValue: 'Helpful' })}
                </span>
                <span className="font-medium">{article.helpful_count}</span>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="flex items-center gap-toolbar text-muted-foreground">
                  <ThumbsDown className="w-4 h-4" />
                  {t('editor.stats.notHelpful', { defaultValue: 'Not helpful' })}
                </span>
                <span className="font-medium">{article.not_helpful_count}</span>
              </div>
              {article.published_at && (
                <div className="flex items-center justify-between text-sm">
                  <span className="flex items-center gap-toolbar text-muted-foreground">
                    <Calendar className="w-4 h-4" />
                    {t('editor.stats.published', { defaultValue: 'Published' })}
                  </span>
                  <span className="font-medium">{formatDate(article.published_at)}</span>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Metadata Form */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">{t('editor.metadata.title', { defaultValue: 'Metadata' })}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-field">
              {/* Title */}
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-label block">
                  {t('editor.metadata.fields.title', { defaultValue: 'Title' })}
                </label>
                <Input
                  type="text"
                  value={title}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                    setTitle(e.target.value);
                    handleMetadataChange();
                  }}
                />
              </div>

              {/* Slug */}
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-label block">
                  {t('editor.metadata.fields.slug', { defaultValue: 'URL slug' })}
                </label>
                <Input
                  type="text"
                  value={slug}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                    setSlug(e.target.value);
                    handleMetadataChange();
                  }}
                />
              </div>

              {/* Article Type */}
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-label block">
                  {t('editor.metadata.fields.articleType', { defaultValue: 'Article type' })}
                </label>
                <CustomSelect
                  options={typeOptions}
                  value={articleType}
                  onValueChange={(value) => {
                    setArticleType(value as ArticleType);
                    handleMetadataChange();
                  }}
                />
              </div>

              {/* Audience */}
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-label block">
                  {t('editor.metadata.fields.audience', { defaultValue: 'Audience' })}
                </label>
                <CustomSelect
                  options={audienceOptions}
                  value={audience}
                  onValueChange={(value) => {
                    setAudience(value as ArticleAudience);
                    handleMetadataChange();
                  }}
                />
              </div>

              {/* Client restriction — every audience a per-client list can narrow.
                  Not `public` (the whole internet; the save path forces `all`
                  there), but internal counts: it is what a co-managed seat
                  technician reads, and a Hudu-imported article is internal and
                  restricted, so hiding it here left that article's restriction
                  invisible to the person editing it. */}
              {audience !== 'public' && (
                <div>
                  <label className="text-xs font-medium text-muted-foreground mb-label block">
                    {t('editor.metadata.fields.clientScope', { defaultValue: 'Visible to' })}
                  </label>
                  <CustomSelect
                    id="kb-editor-client-scope"
                    options={clientScopeOptions}
                    value={clientScope}
                    onValueChange={(value) => {
                      setClientScope(value as KbArticleClientScopeValue);
                      handleMetadataChange();
                    }}
                  />
                  {clientScope === 'restricted' && (
                    <div className="mt-2">
                      <AsyncClientPicker
                        id="kb-editor-client-restriction"
                        selectedClientIds={restrictedClientIds}
                        onSelectedClientIdsChange={(ids) => {
                          setRestrictedClientIds(ids);
                          handleMetadataChange();
                        }}
                        placeholder={t('editor.metadata.fields.clientScopePlaceholder', {
                          defaultValue: 'Select clients...',
                        })}
                      />
                      {restrictedClientIds.length === 0 && (
                        <p className="mt-help text-xs text-[rgb(var(--color-status-warning))]">
                          {t('editor.metadata.fields.clientScopeEmpty', {
                            defaultValue: 'With no client selected, no client can see this article.',
                          })}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
              {audience === 'public' && (article.client_scope === 'restricted' || clientScope === 'restricted') && (
                <p className="text-xs text-[rgb(var(--color-status-warning))]">
                  {t('editor.metadata.fields.clientScopePublicConflict', {
                    defaultValue: 'A public article cannot be limited to particular clients. Saving will remove the restriction.',
                  })}
                </p>
              )}

              {/* Category */}
              {categories.length > 0 && (
                <div>
                  <label className="text-xs font-medium text-muted-foreground mb-label block">
                    {t('editor.metadata.fields.category', { defaultValue: 'Category' })}
                  </label>
                  <CustomSelect
                    id="kb-editor-category"
                    options={categoryOptions}
                    value={displayedCategoryId}
                    onValueChange={(value) => {
                      setCategoryId(value);
                      handleMetadataChange();
                    }}
                  />
                </div>
              )}

              {/* Review Cycle */}
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-label block">
                  {t('editor.metadata.fields.reviewCycle', { defaultValue: 'Review cycle' })}
                </label>
                <CustomSelect
                  options={reviewCycleOptions}
                  value={reviewCycleDays}
                  onValueChange={(value) => {
                    setReviewCycleDays(value);
                    handleMetadataChange();
                  }}
                />
                {article.next_review_due && (
                  <p className={`text-xs mt-help ${isStale ? 'text-orange-600' : 'text-muted-foreground'}`}>
                    {t('editor.metadata.fields.nextReview', { defaultValue: 'Next review' })}: {formatDate(article.next_review_due)}
                  </p>
                )}
              </div>

              {/* Save Button */}
              <Button
                id="kb-editor-save"
                onClick={handleSaveMetadata}
                disabled={!hasUnsavedMetadata || isSaving}
                className="w-full"
              >
                <Save className="w-4 h-4 mr-toolbar" />
                {isSaving
                  ? t('common:actions.saving')
                  : t('editor.actions.saveMetadata', { defaultValue: 'Save metadata' })}
              </Button>
            </CardContent>
          </Card>

          {/* Tags */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium flex items-center gap-toolbar">
                <Tags className="w-4 h-4" />
                {t('editor.tags.title', { defaultValue: 'Tags' })}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <TagManager
                id={`kb-article-tags-${article.article_id}`}
                entityId={article.article_id}
                entityType="knowledge_base_article"
                initialTags={articleTags}
                onTagsChange={setArticleTags}
                size="sm"
                useInlineInput
              />
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Archive Confirmation Dialog */}
      <ConfirmationDialog
        id="kb-editor-archive-dialog"
        isOpen={archiveDialogOpen}
        onClose={() => setArchiveDialogOpen(false)}
        onConfirm={handleArchive}
        title={t('editor.dialogs.archive.title', { defaultValue: 'Archive article' })}
        message={t('editor.dialogs.archive.message', {
          defaultValue:
            'Are you sure you want to archive "{{title}}"? Archived articles are hidden from the client portal and can be deleted permanently later.',
          title: article.document_name || article.slug,
        })}
        confirmLabel={t('editor.actions.archive', { defaultValue: 'Archive' })}
        isConfirming={isSaving}
      />

      {/* Delete Confirmation Dialog */}
      <ConfirmationDialog
        id="kb-editor-delete-dialog"
        isOpen={deleteDialogOpen}
        onClose={() => setDeleteDialogOpen(false)}
        onConfirm={handleDelete}
        title={t('editor.dialogs.delete.title', { defaultValue: 'Delete article' })}
        message={t('editor.dialogs.delete.message', {
          defaultValue:
            'Are you sure you want to permanently delete "{{title}}"? This will remove the article and its content, and cannot be undone.',
          title: article.document_name || article.slug,
        })}
        confirmLabel={t('editor.actions.delete', { defaultValue: 'Delete permanently' })}
        isConfirming={isDeleting}
      />
    </RecordPage>
  );
}
