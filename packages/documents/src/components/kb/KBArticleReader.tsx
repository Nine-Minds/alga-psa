'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'react-hot-toast';
import {
  AlertCircle,
  Archive,
  Calendar,
  CheckCircle,
  Eye,
  Pencil,
  Send,
  Tags,
  ThumbsDown,
  ThumbsUp,
  Trash2,
} from 'lucide-react';
import type { IKBArticleWithDocument, ArticleStatus, ITag } from '@alga-psa/types';
import BackNav from '@alga-psa/ui/components/BackNav';
import { BentoBoard, BentoTile, BentoTileEmpty } from '@alga-psa/ui/components/bento';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { PageActions, RecordHeading, RecordPage, type PageAction } from '@alga-psa/ui/components/RecordPage';
import Spinner from '@alga-psa/ui/components/Spinner';
import { TagList } from '@alga-psa/ui/components/tags';
import {
  useFormatArticleAudience,
  useFormatArticleStatus,
  useFormatArticleType,
} from '@alga-psa/ui/hooks/useKnowledgeBaseEnumOptions';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { findTagsByEntityId, isTagActionError } from '@alga-psa/tags';
import {
  deleteArticle,
  getArticle,
  publishArticle,
  updateArticle,
  type IKBArticleCategory,
} from '../../actions/kbArticleActions';
import { DocumentViewer } from '../DocumentViewer';

const STATUS_VARIANTS: Record<ArticleStatus, BadgeVariant> = {
  draft: 'default-muted',
  review: 'warning',
  published: 'success',
  archived: 'error',
};

// The cycles the editor offers; the API accepts any number of days.
const NAMED_REVIEW_CYCLES = [30, 60, 90, 180, 365];

// The typography of the editor, so Edit does not make the text jump.
const CONTENT_CLASS_NAME = 'prose prose-sm sm:prose-base max-w-none dark:prose-invert';

interface KBArticleReaderProps {
  articleId: string;
  categories?: IKBArticleCategory[];
  onBack: () => void;
  onEdit: () => void;
  /**
   * Awaited before the article is first read. Lets the page finish storing live
   * edits that were left behind, so the text shown here is the newest one.
   */
  beforeLoad?: () => Promise<unknown> | null;
}

/** An article as a page to read: no editor, no live connection, nothing written by looking at it. */
export default function KBArticleReader({
  articleId,
  categories = [],
  onBack,
  onEdit,
  beforeLoad,
}: KBArticleReaderProps) {
  const { t } = useTranslation('msp/knowledge-base');
  const { formatDate } = useFormatters();
  const formatStatus = useFormatArticleStatus();
  const formatType = useFormatArticleType();
  const formatAudience = useFormatArticleAudience();
  const tRef = useRef(t);
  tRef.current = t;
  const beforeLoadRef = useRef(beforeLoad);
  beforeLoadRef.current = beforeLoad;

  const [article, setArticle] = useState<IKBArticleWithDocument | null>(null);
  const [articleTags, setArticleTags] = useState<ITag[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isChanging, setIsChanging] = useState(false);
  const [archiveDialogOpen, setArchiveDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  // The article a pending answer must still belong to when it arrives.
  const currentArticleIdRef = useRef<string | null>(null);

  const loadArticle = useCallback(async () => {
    const isCurrent = () => currentArticleIdRef.current === articleId;
    try {
      const result = await getArticle(articleId);
      if (!isCurrent()) return;
      if (isActionPermissionError(result) || isActionMessageError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      setArticle(result);
      if (!result) return;

      const tags = await findTagsByEntityId(result.article_id, 'knowledge_base_article');
      if (!isCurrent()) return;
      if (isTagActionError(tags)) {
        handleError(tags);
        return;
      }
      setArticleTags(tags);
    } catch (error) {
      handleError(error, tRef.current('editor.feedback.loadError', { defaultValue: 'Failed to load article' }));
    }
  }, [articleId]);

  useEffect(() => {
    currentArticleIdRef.current = articleId;
    setArticle(null);
    setArticleTags([]);
    setIsLoading(true);
    void (async () => {
      await beforeLoadRef.current?.();
      if (currentArticleIdRef.current !== articleId) return;
      await loadArticle();
      if (currentArticleIdRef.current === articleId) setIsLoading(false);
    })();
    return () => {
      currentArticleIdRef.current = null;
    };
  }, [articleId, loadArticle]);

  const handleStatusChange = async (newStatus: 'review' | 'published' | 'archived') => {
    if (!article) return;
    setIsChanging(true);
    try {
      const publishing = newStatus === 'published';
      const result = publishing
        ? await publishArticle(article.article_id)
        : await updateArticle(article.article_id, { status: newStatus });
      if (isActionPermissionError(result) || isActionMessageError(result)) {
        toast.error(publishing
          ? t('editor.feedback.publishError', { defaultValue: 'Failed to publish article' })
          : t('editor.feedback.statusChangeError', { defaultValue: 'Failed to change article status' }));
        return;
      }
      toast.success(publishing
        ? t('editor.feedback.publishSuccess', { defaultValue: 'Article published' })
        : newStatus === 'review'
          ? t('editor.feedback.submitForReviewSuccess', { defaultValue: 'Article submitted for review' })
          : t('editor.feedback.archiveSuccess', { defaultValue: 'Article archived' }));
      await loadArticle();
    } catch (error) {
      handleError(error, t('editor.feedback.statusChangeError', { defaultValue: 'Failed to change article status' }));
    } finally {
      setIsChanging(false);
    }
  };

  const handleArchive = async () => {
    setArchiveDialogOpen(false);
    await handleStatusChange('archived');
  };

  const handleDelete = async () => {
    if (!article) return;
    setIsChanging(true);
    try {
      const result = await deleteArticle(article.article_id);
      if (isActionPermissionError(result) || isActionMessageError(result)) {
        toast.error(t('editor.feedback.deleteError', { defaultValue: 'Failed to delete article' }));
        return;
      }
      toast.success(t('editor.feedback.deleteSuccess', { defaultValue: 'Article deleted permanently' }));
      // Close the dialog before navigating so Radix focus-trap doesn't swallow the route change.
      setDeleteDialogOpen(false);
      setTimeout(onBack, 0);
    } catch (error) {
      handleError(error, t('editor.feedback.deleteError', { defaultValue: 'Failed to delete article' }));
    } finally {
      setIsChanging(false);
    }
  };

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
        <BackNav id="kb-article-back" onBack={onBack} backTo="knowledgeBase" />
        <div className="flex-1 text-center py-empty">
          <p className="text-muted-foreground">{t('editor.feedback.notFound', { defaultValue: 'Article not found' })}</p>
        </div>
      </div>
    );
  }

  const { permissions, status } = article;
  const articleName = article.document_name || t('editor.header.untitled', { defaultValue: 'Untitled article' });
  const isStale = Boolean(article.next_review_due && new Date(article.next_review_due) < new Date());

  const actions: PageAction[] = [];
  if (permissions?.canDelete && (status === 'draft' || status === 'archived')) {
    actions.push({
      id: 'kb-article-delete',
      label: t('editor.actions.delete', { defaultValue: 'Delete permanently' }),
      icon: Trash2,
      onSelect: () => setDeleteDialogOpen(true),
      disabled: isChanging,
      destructive: true,
    });
  }
  if (permissions?.canChangeStatus) {
    if (status === 'draft') {
      actions.push({
        id: 'kb-article-submit-review',
        label: t('editor.actions.submitForReview', { defaultValue: 'Submit for review' }),
        icon: Send,
        onSelect: () => void handleStatusChange('review'),
        disabled: isChanging,
      });
    }
    if (status === 'draft' || status === 'review') {
      actions.push({
        id: 'kb-article-publish',
        label: t('editor.actions.publish', { defaultValue: 'Publish' }),
        icon: CheckCircle,
        onSelect: () => void handleStatusChange('published'),
        disabled: isChanging,
      });
    }
    if (status === 'published') {
      actions.push({
        id: 'kb-article-archive',
        label: t('editor.actions.archive', { defaultValue: 'Archive' }),
        icon: Archive,
        onSelect: () => setArchiveDialogOpen(true),
        disabled: isChanging,
      });
    }
  }

  const category = categories.find((option) =>
    option.id === article.category_id || (article.category_id && option.aliasIds?.includes(article.category_id))
  );
  const visibleTo = article.client_scope !== 'restricted'
    ? t('editor.metadata.fields.clientScopeAll', { defaultValue: 'All clients' })
    : article.clients?.length
      ? article.clients.map((client) => client.client_name).join(', ')
      : t('editor.metadata.fields.clientScopeEmpty', {
          defaultValue: 'With no client selected, no client can see this article.',
        });

  const cycleDays = article.review_cycle_days;
  const reviewCycle = !cycleDays
    ? t('shared.reviewCycleOptions.none', { defaultValue: 'No review cycle' })
    : NAMED_REVIEW_CYCLES.includes(cycleDays)
      ? t(`shared.reviewCycleOptions.${cycleDays}`, { defaultValue: `${cycleDays} days` })
      : t('reader.reviewCycleDays', { defaultValue: '{{days}} days', days: cycleDays });

  const details: Array<{ id: string; label: string; value: React.ReactNode }> = [
    { id: 'slug', label: t('editor.metadata.fields.slug', { defaultValue: 'URL slug' }), value: article.slug },
    {
      id: 'type',
      label: t('editor.metadata.fields.articleType', { defaultValue: 'Article type' }),
      value: formatType(article.article_type),
    },
    {
      id: 'audience',
      label: t('editor.metadata.fields.audience', { defaultValue: 'Audience' }),
      value: formatAudience(article.audience),
    },
    // A public article cannot be limited to particular clients.
    ...(article.audience !== 'public'
      ? [{ id: 'visible-to', label: t('editor.metadata.fields.clientScope', { defaultValue: 'Visible to' }), value: visibleTo }]
      : []),
    // An id without a name yet (still loading, or a category the user cannot list) says nothing useful.
    ...(category || !article.category_id
      ? [{
          id: 'category',
          label: t('editor.metadata.fields.category', { defaultValue: 'Category' }),
          value: category?.name ?? t('editor.metadata.fields.noCategory', { defaultValue: 'No category' }),
        }]
      : []),
    {
      id: 'review-cycle',
      label: t('editor.metadata.fields.reviewCycle', { defaultValue: 'Review cycle' }),
      value: reviewCycle,
    },
    ...(article.next_review_due
      ? [{
          id: 'next-review',
          label: t('editor.metadata.fields.nextReview', { defaultValue: 'Next review' }),
          value: formatDate(article.next_review_due),
        }]
      : []),
  ];

  const statistics = [
    { icon: Eye, label: t('editor.stats.views', { defaultValue: 'Views' }), value: article.view_count },
    { icon: ThumbsUp, label: t('editor.stats.helpful', { defaultValue: 'Helpful' }), value: article.helpful_count },
    { icon: ThumbsDown, label: t('editor.stats.notHelpful', { defaultValue: 'Not helpful' }), value: article.not_helpful_count },
    ...(article.published_at
      ? [{ icon: Calendar, label: t('editor.stats.published', { defaultValue: 'Published' }), value: formatDate(article.published_at) }]
      : []),
  ];

  return (
    <RecordPage>
      <RecordHeading
        back={<BackNav id="kb-article-back" onBack={onBack} backTo="knowledgeBase" />}
        title={articleName}
        crumb={articleName}
        badges={
          <>
            <Badge variant={STATUS_VARIANTS[status]}>{formatStatus(status)}</Badge>
            {isStale && (
              <Badge variant="warning" className="gap-fact">
                <AlertCircle className="w-3 h-3" />
                {t('editor.badges.reviewOverdue', { defaultValue: 'Review overdue' })}
              </Badge>
            )}
          </>
        }
        actions={
          <PageActions
            id="kb-article"
            secondary={actions}
            primary={permissions?.canEdit && (
              <Button id="kb-article-edit" onClick={onEdit} disabled={isChanging}>
                <Pencil className="w-4 h-4 mr-toolbar" />
                {t('common:actions.edit', { defaultValue: 'Edit' })}
              </Button>
            )}
          />
        }
      />

      <BentoBoard
        id="kb-article-board"
        main={
          <BentoTile id="kb-article-content">
            <DocumentViewer content={article.block_data} className={CONTENT_CLASS_NAME} />
          </BentoTile>
        }
        tiles={[
          {
            key: 'statistics',
            zone: 'end',
            rank: 1,
            node: (
              <BentoTile id="kb-article-statistics" title={t('editor.stats.title', { defaultValue: 'Statistics' })}>
                <dl className="space-y-fact text-sm">
                  {statistics.map(({ icon: Icon, label, value }) => (
                    <div key={label} className="flex items-center justify-between">
                      <dt className="flex items-center gap-toolbar text-muted-foreground">
                        <Icon className="w-4 h-4" />
                        {label}
                      </dt>
                      <dd className="font-medium">{value}</dd>
                    </div>
                  ))}
                </dl>
              </BentoTile>
            ),
          },
          {
            key: 'details',
            zone: 'end',
            rank: 2,
            node: (
              <BentoTile id="kb-article-details" title={t('reader.details', { defaultValue: 'Details' })}>
                <dl className="space-y-field text-sm">
                  {details.map(({ id, label, value }) => (
                    <div key={id}>
                      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
                      <dd id={`kb-article-detail-${id}`} className="break-words">{value}</dd>
                    </div>
                  ))}
                </dl>
              </BentoTile>
            ),
          },
          {
            key: 'tags',
            zone: 'end',
            rank: 3,
            node: (
              <BentoTile
                id="kb-article-tags"
                title={t('editor.tags.title', { defaultValue: 'Tags' })}
                icon={<Tags className="w-4 h-4" />}
              >
                {articleTags.length > 0
                  ? <TagList tags={articleTags} size="sm" readOnly />
                  : <BentoTileEmpty id="kb-article-no-tags">{t('reader.noTags', { defaultValue: 'No tags' })}</BentoTileEmpty>}
              </BentoTile>
            ),
          },
        ]}
      />

      <ConfirmationDialog
        id="kb-article-archive-dialog"
        isOpen={archiveDialogOpen}
        onClose={() => setArchiveDialogOpen(false)}
        onConfirm={handleArchive}
        title={t('editor.dialogs.archive.title', { defaultValue: 'Archive article' })}
        message={t('editor.dialogs.archive.message', {
          defaultValue:
            'Are you sure you want to archive "{{title}}"? Archived articles are hidden from the client portal and can be deleted permanently later.',
          title: articleName,
        })}
        confirmLabel={t('editor.actions.archive', { defaultValue: 'Archive' })}
        isConfirming={isChanging}
      />
      <ConfirmationDialog
        id="kb-article-delete-dialog"
        isOpen={deleteDialogOpen}
        onClose={() => setDeleteDialogOpen(false)}
        onConfirm={handleDelete}
        title={t('editor.dialogs.delete.title', { defaultValue: 'Delete article' })}
        message={t('editor.dialogs.delete.message', {
          defaultValue:
            'Are you sure you want to permanently delete "{{title}}"? This will remove the article and its content, and cannot be undone.',
          title: articleName,
        })}
        confirmLabel={t('editor.actions.delete', { defaultValue: 'Delete permanently' })}
        isConfirming={isChanging}
      />
    </RecordPage>
  );
}
