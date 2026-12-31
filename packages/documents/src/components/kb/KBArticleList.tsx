'use client';

import React, { useState, useCallback, useRef } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { BulkActionBar, type BulkActionBarAction } from '@alga-psa/ui/components/BulkActionBar';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@alga-psa/ui/components/DropdownMenu';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import Pagination from '@alga-psa/ui/components/Pagination';
import { toast } from 'react-hot-toast';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import {
  useFormatArticleAudience,
  useFormatArticleStatus,
  useFormatArticleType,
} from '@alga-psa/ui/hooks/useKnowledgeBaseEnumOptions';
import {
  MoreVertical,
  Pencil,
  Send,
  CheckCircle,
  Archive,
  BookOpen,
  Eye,
  ThumbsUp,
  ThumbsDown,
  AlertCircle,
  Trash2,
} from 'lucide-react';
import {
  archiveArticle,
  deleteArticle,
  IKBArticleWithDocument,
  ArticleStatus,
  ArticleAudience,
  ArticleType,
} from '../../actions/kbArticleActions';
import { TagManager } from '@alga-psa/tags/components';
import type { IKnowledgeBasePermissions, ITag } from '@alga-psa/types';

const STATUS_COLORS: Record<ArticleStatus, string> = {
  draft: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
  review: 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/40 dark:text-yellow-300',
  published: 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300',
  archived: 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300',
};

// Mirrors the server rule in deleteArticle: published and in-review articles
// have to be archived before they can be removed.
const isDeletable = (article: IKBArticleWithDocument): boolean =>
  article.status === 'draft' || article.status === 'archived';

const AUDIENCE_COLORS: Record<ArticleAudience, string> = {
  internal: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  client: 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300',
  public: 'bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300',
};

interface KBArticleListProps {
  articles: IKBArticleWithDocument[];
  total: number;
  totalPages: number;
  articleTags: Record<string, ITag[]>;
  /** Per article: the clients a RESTRICTED article is visible to, named. Absent for an unrestricted one. */
  articleClients?: Record<string, Array<{ client_id: string; client_name: string }>>;
  /** Per article: the external system it was imported from, and whether that source has gone. */
  articleSources?: Record<string, { integration: string; url: string | null; stale: boolean }>;
  currentPage: number;
  pageSize: number;
  isLoading: boolean;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  onRefresh: () => void;
  /** What the current user may do, from the server. Without it only reading is offered. */
  permissions?: IKnowledgeBasePermissions | null;
  onOpen?: (article: IKBArticleWithDocument) => void;
  onEdit?: (article: IKBArticleWithDocument) => void;
  /** Drives the empty-state create affordance only; the page header owns the primary "New Article" button. */
  onCreateNew?: () => void;
  onSubmitForReview?: (article: IKBArticleWithDocument) => void;
  onPublish?: (article: IKBArticleWithDocument) => void;
}

export default function KBArticleList({
  articles,
  total,
  totalPages,
  articleTags: initialArticleTags,
  articleClients,
  articleSources,
  currentPage,
  pageSize,
  isLoading,
  onPageChange,
  onPageSizeChange,
  onRefresh,
  permissions,
  onOpen,
  onEdit,
  onCreateNew,
  onSubmitForReview,
  onPublish,
}: KBArticleListProps) {
  const { t } = useTranslation('msp/knowledge-base');
  const { formatDate } = useFormatters();

  const [selectedArticles, setSelectedArticles] = useState<Set<string>>(new Set());
  const rangeSelect = useRangeSelection<IKBArticleWithDocument>({
    items: articles,
    getId: (article) => article.article_id,
    selectedIds: selectedArticles,
    onSelectedIdsChange: setSelectedArticles,
  });

  /**
   * A restricted article says so in the list, with its clients named in the
   * tooltip. A restricted article with NO client is called out: it is visible to
   * nobody, which is easy to arrive at by accident and invisible otherwise.
   */
  const restrictionClients = useCallback(
    (articleId: string) => articleClients?.[articleId] ?? [],
    [articleClients]
  );
  const restrictionLabel = useCallback(
    (articleId: string) => {
      const clients = restrictionClients(articleId);
      if (clients.length === 0) {
        return t('list.clientScope.none', { defaultValue: 'No client' });
      }
      if (clients.length === 1) {
        return clients[0].client_name || t('list.clientScope.oneClient', { defaultValue: '1 selected client' });
      }
      return t('list.clientScope.clientCount', { count: clients.length, defaultValue: '{{count}} clients' });
    },
    [restrictionClients, t]
  );
  const restrictionTooltip = useCallback(
    (articleId: string) => {
      const clients = restrictionClients(articleId);
      return clients.length === 0
        ? t('list.clientScope.noneTooltip', {
            defaultValue: 'Limited to selected clients, but none is selected, so no client can see it.',
          })
        : t('list.clientScope.tooltip', {
            defaultValue: 'Only these clients can see this article: {{clients}}',
            clients: clients.map((client) => client.client_name).join(', '),
          });
    },
    [restrictionClients, t]
  );

  // Local tags ref for optimistic updates from TagManager
  const articleTagsRef = useRef<Record<string, ITag[]>>(initialArticleTags);
  const [tagsVersion, setTagsVersion] = useState(0);

  // Sync ref when parent data changes
  React.useEffect(() => {
    articleTagsRef.current = initialArticleTags;
    setTagsVersion((v) => v + 1);
  }, [initialArticleTags]);

  // Archive confirmation dialog state — holds one article for the row menu, or
  // the whole selection for the bulk action bar.
  const [archiveDialogOpen, setArchiveDialogOpen] = useState(false);
  const [articlesToArchive, setArticlesToArchive] = useState<IKBArticleWithDocument[]>([]);
  const [isArchiving, setIsArchiving] = useState(false);

  // Delete confirmation dialog state — only ever holds deletable articles;
  // anything the server would refuse is counted in skippedDeleteCount instead.
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [articlesToDelete, setArticlesToDelete] = useState<IKBArticleWithDocument[]>([]);
  const [skippedDeleteCount, setSkippedDeleteCount] = useState(0);
  const [isDeleting, setIsDeleting] = useState(false);

  const getStatusLabel = useFormatArticleStatus();
  const getAudienceLabel = useFormatArticleAudience();
  const getTypeLabel = useFormatArticleType();

  const handleTagsChange = useCallback((articleId: string, tags: ITag[]) => {
    articleTagsRef.current[articleId] = tags;
    setTagsVersion((v) => v + 1);
  }, []);

  const handleArchive = async () => {
    if (articlesToArchive.length === 0) return;

    setIsArchiving(true);
    // Each article is archived on its own request, so a rejection partway
    // through must not hide the ones that already succeeded.
    const archivedIds = new Set<string>();
    let failed = 0;
    try {
      for (const article of articlesToArchive) {
        try {
          const result = await archiveArticle(article.article_id);
          if (isActionPermissionError(result) || isActionMessageError(result)) failed += 1;
          else archivedIds.add(article.article_id);
        } catch {
          failed += 1;
        }
      }

      if (failed === 0 && articlesToArchive.length === 1) {
        toast.success(t('list.feedback.archiveSuccess', { defaultValue: 'Article archived' }));
      } else if (failed === 0) {
        toast.success(t('list.feedback.bulkArchiveSuccess', {
          defaultValue: '{{count}} article(s) archived',
          count: archivedIds.size,
        }));
      } else if (archivedIds.size > 0) {
        toast.error(t('list.feedback.bulkArchivePartial', {
          defaultValue: 'Archived {{count}} article(s); {{failed}} could not be archived',
          count: archivedIds.size,
          failed,
        }));
      } else {
        toast.error(failed === 1
          ? t('list.feedback.archiveError', { defaultValue: 'Failed to archive article' })
          : t('list.feedback.bulkArchiveError', {
              defaultValue: 'Failed to archive {{count}} article(s)',
              count: failed,
            }));
      }
    } finally {
      // Keep whatever was not archived selected so it can be retried, and
      // always refresh: the list is stale for every article that did change.
      setSelectedArticles((previous) => new Set([...previous].filter((id) => !archivedIds.has(id))));
      setIsArchiving(false);
      setArchiveDialogOpen(false);
      setArticlesToArchive([]);
      onRefresh();
    }
  };

  const confirmArchive = (articlesToConfirm: IKBArticleWithDocument[]) => {
    if (articlesToConfirm.length === 0) return;
    setArticlesToArchive(articlesToConfirm);
    setArchiveDialogOpen(true);
  };

  const confirmDelete = (articlesToConfirm: IKBArticleWithDocument[]) => {
    if (articlesToConfirm.length === 0) return;

    // The server only deletes drafts and archived articles and rejects the
    // rest. Filtering here keeps a published article in the selection from
    // aborting the loop after earlier drafts are already gone for good.
    const deletable = articlesToConfirm.filter(isDeletable);
    const skipped = articlesToConfirm.length - deletable.length;

    if (deletable.length === 0) {
      toast.error(t('list.feedback.deleteNotAllowed', {
        defaultValue: 'Published or in-review articles must be archived before they can be deleted',
        count: skipped,
      }));
      return;
    }

    setArticlesToDelete(deletable);
    setSkippedDeleteCount(skipped);
    setDeleteDialogOpen(true);
  };

  const handleDelete = async () => {
    if (articlesToDelete.length === 0) return;

    setIsDeleting(true);
    // Deletions are permanent and issued one request at a time, so every
    // outcome is tallied individually: a rejection midway must neither stop
    // the remaining articles nor let the report claim nothing happened.
    const deletedIds = new Set<string>();
    let failed = 0;
    try {
      for (const article of articlesToDelete) {
        try {
          const result = await deleteArticle(article.article_id);
          if (isActionPermissionError(result) || isActionMessageError(result)) failed += 1;
          else deletedIds.add(article.article_id);
        } catch {
          failed += 1;
        }
      }

      if (failed === 0 && articlesToDelete.length === 1) {
        toast.success(t('list.feedback.deleteSuccess', { defaultValue: 'Article deleted permanently' }));
      } else if (failed === 0) {
        toast.success(t('list.feedback.bulkDeleteSuccess', {
          defaultValue: '{{count}} article(s) deleted permanently',
          count: deletedIds.size,
        }));
      } else if (deletedIds.size > 0) {
        toast.error(t('list.feedback.bulkDeletePartial', {
          defaultValue: 'Deleted {{count}} article(s); {{failed}} could not be deleted',
          count: deletedIds.size,
          failed,
        }));
      } else {
        toast.error(failed === 1
          ? t('list.feedback.deleteError', { defaultValue: 'Failed to delete article' })
          : t('list.feedback.bulkDeleteError', {
              defaultValue: 'Failed to delete {{count}} article(s)',
              count: failed,
            }));
      }
    } finally {
      // Only drop what is actually gone: skipped and failed articles stay
      // selected, and the list refreshes even when part of the batch failed.
      setSelectedArticles((previous) => new Set([...previous].filter((id) => !deletedIds.has(id))));
      setIsDeleting(false);
      setDeleteDialogOpen(false);
      setArticlesToDelete([]);
      setSkippedDeleteCount(0);
      onRefresh();
    }
  };

  const selectedArticleList = articles.filter((article) => selectedArticles.has(article.article_id));

  const bulkActions: BulkActionBarAction[] = [
    ...(permissions?.canUpdate
      ? [{
          id: 'archive',
          label: t('list.bulk.actionBar.archive', { defaultValue: 'Archive' }),
          icon: <Archive className="w-4 h-4" />,
          onClick: () => confirmArchive(selectedArticleList),
        }]
      : []),
    ...(permissions?.canDelete
      ? [{
          id: 'delete',
          label: t('list.bulk.actionBar.delete', { defaultValue: 'Delete' }),
          icon: <Trash2 className="w-4 h-4" />,
          onClick: () => confirmDelete(selectedArticleList),
          destructive: true,
        }]
      : []),
  ];
  // Selecting serves only the bulk actions.
  const isSelectable = bulkActions.length > 0;

  const toggleSelectAll = () => {
    if (selectedArticles.size === articles.length) {
      setSelectedArticles(new Set());
    } else {
      setSelectedArticles(new Set(articles.map((a) => a.article_id)));
    }
  };

  const isStale = (article: IKBArticleWithDocument): boolean => {
    if (!article.next_review_due) return false;
    return new Date(article.next_review_due) < new Date();
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-32">
        <Spinner size="sm" />
      </div>
    );
  }

  return (
    <div className="space-y-block">
      {/* Table */}
      {articles.length === 0 ? (
        <Card>
          <CardContent className="p-empty text-center">
            <BookOpen className="w-12 h-12 mx-auto mb-head text-muted-foreground opacity-50" />
            <p className="text-muted-foreground mb-block">{t('list.empty', { defaultValue: 'No articles found' })}</p>
            {onCreateNew && (
              <CreateButton id="kb-list-create-empty" onClick={onCreateNew} variant="outline" label={t('page.actions.newArticle', { defaultValue: 'New article' })} />
            )}
          </CardContent>
        </Card>
      ) : (
        <div className="border border-gray-200 dark:border-[rgb(var(--color-border-200))] rounded-lg overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow>
                {isSelectable && (
                  <TableHead className="w-12">
                    <Checkbox
                      id="kb-select-all"
                      checked={selectedArticles.size === articles.length && articles.length > 0}
                      onChange={toggleSelectAll}
                    />
                  </TableHead>
                )}
                <TableHead>{t('list.table.title', { defaultValue: 'Title' })}</TableHead>
                <TableHead>{t('list.table.type', { defaultValue: 'Type' })}</TableHead>
                <TableHead>{t('list.table.audience', { defaultValue: 'Audience' })}</TableHead>
                <TableHead>{t('list.table.status', { defaultValue: 'Status' })}</TableHead>
                <TableHead>{t('list.table.tags', { defaultValue: 'Tags' })}</TableHead>
                <TableHead>{t('list.table.stats', { defaultValue: 'Stats' })}</TableHead>
                <TableHead>{t('list.table.updated', { defaultValue: 'Updated' })}</TableHead>
                <TableHead className="w-16">{t('list.table.actions', { defaultValue: 'Actions' })}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {articles.map((article) => (
                <TableRow
                  key={article.article_id}
                  className="cursor-pointer hover:bg-gray-50 dark:hover:bg-[rgb(var(--color-border-100))]"
                  onClick={() => onOpen?.(article)}
                >
                  {isSelectable && (
                    <TableCell onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        id={`kb-checkbox-${article.article_id}`}
                        checked={rangeSelect.isSelected(article.article_id)}
                        onClick={(event: React.MouseEvent<HTMLInputElement>) => {
                          event.stopPropagation();
                          const isChecked = rangeSelect.isSelected(article.article_id);
                          rangeSelect.handleSelect(article.article_id, {
                            shiftKey: event.shiftKey,
                            selected: !isChecked,
                          });
                        }}
                        onChange={() => { /* controlled via onClick for shift-range support */ }}
                      />
                    </TableCell>
                  )}
                  <TableCell>
                    <div className="flex items-center gap-toolbar">
                      <BookOpen className="w-4 h-4 text-gray-400" />
                      <span className="font-medium">{article.document_name || article.slug}</span>
                      {isStale(article) && (
                        <span title={t('list.stale.reviewOverdue', { defaultValue: 'Review overdue' })}>
                          <AlertCircle className="w-4 h-4 text-orange-500" />
                        </span>
                      )}
                      {articleSources?.[article.article_id]?.stale && (
                        <Badge
                          variant="default-muted"
                          title={t('list.externalSource.staleTooltip', {
                            defaultValue:
                              'The {{integration}} article this was imported from is archived or gone. Nothing was deleted here; the content is no longer being updated.',
                            integration: articleSources[article.article_id].integration,
                          })}
                        >
                          {t('list.externalSource.stale', { defaultValue: 'Source gone' })}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <span className="text-sm text-muted-foreground">
                      {getTypeLabel(article.article_type)}
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col items-start gap-fact">
                      <Badge className={AUDIENCE_COLORS[article.audience]}>
                        {getAudienceLabel(article.audience)}
                      </Badge>
                      {article.client_scope === 'restricted' && (
                        <Badge
                          variant="warning"
                          title={restrictionTooltip(article.article_id)}
                        >
                          {restrictionLabel(article.article_id)}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge className={STATUS_COLORS[article.status]}>
                      {getStatusLabel(article.status)}
                    </Badge>
                  </TableCell>
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <TagManager
                      entityId={article.article_id}
                      entityType="knowledge_base_article"
                      initialTags={articleTagsRef.current[article.article_id] || []}
                      onTagsChange={(tags) => handleTagsChange(article.article_id, tags)}
                    />
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-block text-sm text-muted-foreground">
                      <span className="flex items-center gap-1" title={t('list.stats.views', { defaultValue: 'Views' })}>
                        <Eye className="w-3 h-3" />
                        {article.view_count}
                      </span>
                      <span className="flex items-center gap-1" title={t('list.stats.helpful', { defaultValue: 'Helpful' })}>
                        <ThumbsUp className="w-3 h-3" />
                        {article.helpful_count}
                      </span>
                      <span className="flex items-center gap-1" title={t('list.stats.notHelpful', { defaultValue: 'Not helpful' })}>
                        <ThumbsDown className="w-3 h-3" />
                        {article.not_helpful_count}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {article.updated_at ? formatDate(article.updated_at) : t('shared.fallbacks.emptyDate', { defaultValue: '-' })}
                  </TableCell>
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button id={`kb-article-menu-${article.article_id}`} variant="ghost" size="sm" className="h-control w-control p-0">
                          <MoreVertical className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {onOpen && (
                          <DropdownMenuItem id={`kb-article-open-${article.article_id}`} onClick={() => onOpen(article)}>
                            <Eye className="w-4 h-4 mr-toolbar" />
                            {t('list.actions.open', { defaultValue: 'Open' })}
                          </DropdownMenuItem>
                        )}
                        {permissions?.canUpdate && onEdit && (
                          <DropdownMenuItem id={`kb-article-edit-${article.article_id}`} onClick={() => onEdit(article)}>
                            <Pencil className="w-4 h-4 mr-toolbar" />
                            {t('list.actions.edit', { defaultValue: 'Edit' })}
                          </DropdownMenuItem>
                        )}
                        {article.status === 'draft' && onSubmitForReview && (
                          <DropdownMenuItem onClick={() => onSubmitForReview(article)}>
                            <Send className="w-4 h-4 mr-toolbar" />
                            {t('list.actions.submitForReview', { defaultValue: 'Submit for review' })}
                          </DropdownMenuItem>
                        )}
                        {(article.status === 'draft' || article.status === 'review') && onPublish && (
                          <DropdownMenuItem onClick={() => onPublish(article)}>
                            <CheckCircle className="w-4 h-4 mr-toolbar" />
                            {t('list.actions.publish', { defaultValue: 'Publish' })}
                          </DropdownMenuItem>
                        )}
                        {permissions?.canUpdate && article.status !== 'archived' && (
                          <DropdownMenuItem
                            id={`kb-article-archive-${article.article_id}`}
                            onClick={() => confirmArchive([article])}
                            className="text-destructive focus:text-destructive"
                          >
                            <Archive className="w-4 h-4 mr-toolbar" />
                            {t('list.actions.archive', { defaultValue: 'Archive' })}
                          </DropdownMenuItem>
                        )}
                        {permissions?.canDelete && isDeletable(article) && (
                          <DropdownMenuItem
                            id={`kb-article-delete-${article.article_id}`}
                            onClick={() => confirmDelete([article])}
                            className="text-destructive focus:text-destructive"
                          >
                            <Trash2 className="w-4 h-4 mr-toolbar" />
                            {t('list.actions.delete', { defaultValue: 'Delete permanently' })}
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {/* Pagination */}
      <Pagination
        id="kb-article-list-pagination"
        currentPage={currentPage}
        totalItems={total}
        itemsPerPage={pageSize}
        onPageChange={onPageChange}
        onItemsPerPageChange={(size) => {
          onPageSizeChange(size);
        }}
        itemsPerPageOptions={[
          { value: '10', label: t('list.pagination.itemsPerPage.10', { defaultValue: '10 items/page' }) },
          { value: '20', label: t('list.pagination.itemsPerPage.20', { defaultValue: '20 items/page' }) },
          { value: '50', label: t('list.pagination.itemsPerPage.50', { defaultValue: '50 items/page' }) },
        ]}
        variant="clients"
        itemLabel={t('list.itemLabel', { defaultValue: 'articles' })}
      />

      {/* Archive Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={archiveDialogOpen}
        onClose={() => {
          setArchiveDialogOpen(false);
          setArticlesToArchive([]);
        }}
        onConfirm={handleArchive}
        title={articlesToArchive.length > 1
          ? t('list.dialogs.archive.titleMultiple', {
              defaultValue: 'Archive {{count}} article(s)',
              count: articlesToArchive.length,
            })
          : t('list.dialogs.archive.title', { defaultValue: 'Archive article' })}
        message={articlesToArchive.length > 1
          ? t('list.dialogs.archive.messageMultiple', {
              defaultValue: 'Are you sure you want to archive {{count}} article(s)? This will remove them from client visibility.',
              count: articlesToArchive.length,
            })
          : t('list.dialogs.archive.message', {
              defaultValue: 'Are you sure you want to archive "{{title}}"? This will remove it from client visibility.',
              title: articlesToArchive[0]?.document_name || articlesToArchive[0]?.slug || '',
            })}
        confirmLabel={t('list.actions.archive', { defaultValue: 'Archive' })}
        isConfirming={isArchiving}
      />

      {/* Delete Confirmation Dialog */}
      <ConfirmationDialog
        id="kb-article-delete-dialog"
        isOpen={deleteDialogOpen}
        onClose={() => {
          setDeleteDialogOpen(false);
          setArticlesToDelete([]);
          setSkippedDeleteCount(0);
        }}
        onConfirm={handleDelete}
        title={articlesToDelete.length > 1
          ? t('list.dialogs.delete.titleMultiple', {
              defaultValue: 'Delete {{count}} article(s)',
              count: articlesToDelete.length,
            })
          : t('list.dialogs.delete.title', { defaultValue: 'Delete article' })}
        message={`${articlesToDelete.length > 1
          ? t('list.dialogs.delete.messageMultiple', {
              defaultValue:
                'Are you sure you want to permanently delete {{count}} article(s)? This will remove the articles and their content, and cannot be undone.',
              count: articlesToDelete.length,
            })
          : t('list.dialogs.delete.message', {
              defaultValue:
                'Are you sure you want to permanently delete "{{title}}"? This will remove the article and its content, and cannot be undone.',
              title: articlesToDelete[0]?.document_name || articlesToDelete[0]?.slug || '',
            })}${skippedDeleteCount > 0
          ? ` ${t('list.dialogs.delete.skippedNotice', {
              defaultValue:
                '{{count}} selected article(s) are published or in review and will be skipped — archive them first.',
              count: skippedDeleteCount,
            })}`
          : ''}`}
        confirmLabel={t('list.actions.delete', { defaultValue: 'Delete permanently' })}
        isConfirming={isDeleting}
      />

      <BulkActionBar
        idPrefix="kb-bulk-action-bar"
        count={selectedArticleList.length}
        selectedLabel={t('list.bulk.actionBar.selectedCount', {
          defaultValue: '{{count}} selected',
          count: selectedArticleList.length,
        })}
        actions={bulkActions}
        onClear={() => setSelectedArticles(new Set())}
        clearLabel={t('list.bulk.actionBar.clear', { defaultValue: 'Clear' })}
      />
    </div>
  );
}
