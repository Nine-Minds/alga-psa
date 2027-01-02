'use client';

/**
 * Documents page "Hudu" tab (F233, FR15): cross-company article list mirroring
 * Hudu's fixed 25-item pages — server-side search passthrough, prev/next paging, resolved Alga client names with
 * an "Unmapped" badge fallback, and per-article deep-links. Read-only: nothing
 * here writes to Hudu.
 *
 * Phase 3 adds an "Imported" badge for articles the KB sync has already pulled
 * into an in-app document, so a technician can tell at a glance which rows
 * already exist on the Documents page.
 */

import React, { useEffect, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { BookOpen, ChevronLeft, ChevronRight, ExternalLink } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { listHuduArticlesAcrossCompanies } from '../../../lib/actions/integrations/huduGlobalDocsActions';
import type { HuduGlobalArticlesResult } from '../../../lib/actions/integrations/huduGlobalDocsActions';
import { listImportedHuduArticleIds } from '../../../lib/actions/integrations/huduKbSyncActions';

export function HuduDocumentsTab() {
  const { t } = useTranslation('msp/integrations');

  const list = useListController({
    id: 'hudu-docs',
    search: {
      placeholder: t('integrations.hudu.documentsTab.searchPlaceholder', {
        defaultValue: 'Search Hudu articles...',
      }),
    },
    filters: [],
    // Another tab of the page has a list of its own.
    address: { prefix: 'hudu.' },
  });
  const { query, setPage } = list;
  const { page } = query;
  const search = query.search.trim();
  const [result, setResult] = useState<HuduGlobalArticlesResult | null>(null);
  const [importedIds, setImportedIds] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    (async () => {
      try {
        const next = await listHuduArticlesAcrossCompanies({
          page,
          ...(search ? { search } : {}),
        });
        if (!cancelled) setResult(next);
      } catch (error) {
        if (!cancelled) {
          setResult({
            state: 'error',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [page, search]);

  // Imported ids are fetched once (not per page): the set is small and a stale
  // badge after a background sync is cheaper than a request per paging click.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const imported = await listImportedHuduArticleIds();
        if (!cancelled && imported.success) {
          setImportedIds(new Set(imported.data.articleIds));
        }
      } catch {
        // A missing badge is not worth surfacing an error for.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const hasMore = result?.state === 'ok' && result.hasMore;

  return (
    <div id="hudu-docs-tab" className="space-y-block">
      <ListFilterToolbar
        controller={list}
        end={(
          <div id="hudu-docs-attribution" className="flex items-center gap-toolbar text-sm text-gray-500">
            <BookOpen className="h-4 w-4 shrink-0" />
            <span>{t('integrations.hudu.documentsTab.source', { defaultValue: 'Source: Hudu' })}</span>
          </div>
        )}
      />

      {isLoading && (
        <p id="hudu-docs-loading" className="text-sm text-gray-500">
          {t('integrations.hudu.documentsTab.loading', { defaultValue: 'Loading Hudu articles...' })}
        </p>
      )}

      {!isLoading && result?.state === 'disconnected' && (
        <Alert id="hudu-docs-disconnected">
          <AlertDescription>
            {t('integrations.hudu.documentsTab.notConnected', {
              defaultValue:
                'Hudu is not connected. An administrator can connect it under Settings → Integrations.',
            })}
          </AlertDescription>
        </Alert>
      )}

      {!isLoading && result?.state === 'error' && (
        <Alert id="hudu-docs-error" variant="destructive">
          <AlertDescription>
            {t('integrations.hudu.documentsTab.unreachable', {
              defaultValue: 'Hudu could not be reached. Try again later.',
            })}
          </AlertDescription>
        </Alert>
      )}

      {!isLoading && result?.state === 'ok' && (
        <Card id="hudu-docs-list">
          <CardHeader>
            <CardTitle className="flex items-center gap-toolbar text-base">
              <BookOpen className="h-4 w-4 shrink-0" />
              {t('integrations.hudu.documentsTab.title', { defaultValue: 'Hudu articles' })}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {result.articles.length === 0 ? (
              <p id="hudu-docs-empty" className="text-sm text-gray-500">
                {t('integrations.hudu.documentsTab.empty', {
                  defaultValue: 'No Hudu articles found.',
                })}
              </p>
            ) : (
              <table id="hudu-docs-table" className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs uppercase text-gray-500">
                    <th className="py-list-row pr-cell-x font-medium">
                      {t('integrations.hudu.documentsTab.articleColumn', { defaultValue: 'Article' })}
                    </th>
                    <th className="py-list-row pr-cell-x font-medium">
                      {t('integrations.hudu.documentsTab.clientColumn', { defaultValue: 'Client' })}
                    </th>
                    <th className="py-list-row pr-cell-x font-medium">
                      {t('integrations.hudu.documentsTab.companyColumn', {
                        defaultValue: 'Hudu company',
                      })}
                    </th>
                    <th className="py-list-row font-medium">
                      {t('integrations.hudu.documentsTab.updatedColumn', { defaultValue: 'Updated' })}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {result.articles.map((article) => (
                    <tr key={article.id} id={`hudu-docs-row-${article.id}`}>
                      <td className="py-list-row pr-cell-x">
                        {article.url ? (
                          <a
                            id={`hudu-docs-link-${article.id}`}
                            href={article.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-toolbar font-medium text-[rgb(var(--color-primary-600))] hover:underline"
                          >
                            {article.name}
                            <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                          </a>
                        ) : (
                          <span
                            id={`hudu-docs-link-${article.id}`}
                            className="font-medium text-gray-900"
                          >
                            {article.name}
                          </span>
                        )}
                        {importedIds.has(String(article.id)) && (
                          <Badge
                            id={`hudu-docs-imported-${article.id}`}
                            variant="success"
                            className="ml-toolbar"
                          >
                            {t('integrations.hudu.documentsTab.imported', {
                              defaultValue: 'Imported',
                            })}
                          </Badge>
                        )}
                      </td>
                      <td className="py-list-row pr-cell-x">
                        {article.client_name ? (
                          <span id={`hudu-docs-client-${article.id}`}>{article.client_name}</span>
                        ) : (
                          <Badge id={`hudu-docs-unmapped-${article.id}`} variant="secondary">
                            {t('integrations.hudu.documentsTab.unmapped', {
                              defaultValue: 'Unmapped',
                            })}
                          </Badge>
                        )}
                      </td>
                      <td id={`hudu-docs-company-${article.id}`} className="py-list-row pr-cell-x text-gray-500">
                        {article.company_name ?? '—'}
                      </td>
                      <td id={`hudu-docs-updated-${article.id}`} className="py-list-row text-gray-500">
                        {article.updated_at
                          ? new Date(article.updated_at).toLocaleDateString()
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
      )}

      <div className="flex items-center justify-end gap-toolbar">
        <Button
          id="hudu-docs-prev"
          variant="outline"
          size="sm"
          onClick={() => setPage(Math.max(1, page - 1))}
          disabled={isLoading || page <= 1}
        >
          <ChevronLeft className="h-4 w-4" />
          {t('integrations.hudu.documentsTab.previous', { defaultValue: 'Previous' })}
        </Button>
        <span id="hudu-docs-page" className="text-sm text-gray-500">
          {t('integrations.hudu.documentsTab.pageLabel', { defaultValue: 'Page' })} {page}
        </span>
        <Button
          id="hudu-docs-next"
          variant="outline"
          size="sm"
          onClick={() => setPage(page + 1)}
          disabled={isLoading || !hasMore}
        >
          {t('integrations.hudu.documentsTab.next', { defaultValue: 'Next' })}
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

export default HuduDocumentsTab;
