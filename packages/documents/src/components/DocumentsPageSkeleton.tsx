'use client';

import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { ListPage } from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/**
 * DocumentSkeletonCard - A skeleton loading component for document cards
 */
export function DocumentSkeletonCard({ id }: { id: string }): React.JSX.Element {
  const { t } = useTranslation('features/documents');

  return (
    <ReflectionContainer id={id} label={t('skeleton.cardLabel')}>
      <div className="bg-[rgb(var(--color-card))] rounded-lg border border-[rgb(var(--color-border-200))] card-elevated p-card h-full flex flex-col">
        <div className="flex-1">
          {/* Document header with icon and title */}
          <div className="flex items-start justify-between mb-head">
            <div className="flex-1 min-w-0 mr-toolbar">
              <div className="flex items-center space-x-toolbar">
                {/* Icon skeleton */}
                <div className="w-6 h-6 skeleton-fill rounded-md animate-pulse"></div>
                {/* Title skeleton */}
                <div className="h-5 skeleton-fill rounded-md w-3/4 animate-pulse"></div>
              </div>
              {/* Author and date skeleton */}
              <div className="mt-fact h-3 skeleton-fill rounded-md w-2/3 animate-pulse"></div>
              {/* Type skeleton */}
              <div className="mt-fact h-3 skeleton-fill rounded-md w-1/2 animate-pulse"></div>
            </div>
          </div>

          {/* Document metadata */}
          <div className="space-y-fact">
            {/* Mime type skeleton */}
            <div className="h-3 skeleton-fill rounded-md w-1/3 animate-pulse"></div>
            {/* File size skeleton */}
            <div className="h-3 skeleton-fill rounded-md w-1/4 animate-pulse"></div>
          </div>

          {/* Preview content skeleton */}
          <div className="mt-block preview-container">
            <div
              className="skeleton-fill rounded-md animate-pulse"
              style={{ height: '150px', width: '100%' }}
            ></div>
          </div>
        </div>

        {/* Action buttons skeleton */}
        <div className="mt-block pt-block flex flex-col space-y-fact items-end border-t border-[rgb(var(--color-border-100))]">
          {/* Download button skeleton */}
          <div className="h-control skeleton-fill rounded-md w-24 animate-pulse"></div>
          {/* Delete button skeleton */}
          <div className="h-control skeleton-fill rounded-md w-20 animate-pulse"></div>
        </div>
      </div>
    </ReflectionContainer>
  );
}

/**
 * DocumentsGridSkeleton - A skeleton loading component for the documents grid
 */
export function DocumentsGridSkeleton({
  count = 6,
  gridColumns = 3
}: {
  count?: number,
  gridColumns?: 3 | 4
}): React.JSX.Element {
  const gridColumnsClass = gridColumns === 4
    ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4'
    : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3';

  return (
    <div className={`grid ${gridColumnsClass} gap-block`}>
      {Array.from({ length: count }).map((_, index) => (
        <div key={`skeleton-${index}`} className="h-full">
          <DocumentSkeletonCard id={`document-skeleton-${index}`} />
        </div>
      ))}
    </div>
  );
}

/**
 * DocumentsPageSkeleton - A skeleton loading component for the entire Documents page
 */
export default function DocumentsPageSkeleton(): React.JSX.Element {
  return (
    <ListPage>
      {/* Skeleton for page header */}
      <div className="mb-page-head flex h-control items-center">
        <div className="h-6 w-48 skeleton-fill rounded-md animate-pulse"></div>
      </div>
      
      <div className="flex gap-block">
        {/* Skeleton for filters sidebar */}
        <div className="w-80">
          <div className="bg-[rgb(var(--color-card))] rounded-lg border border-[rgb(var(--color-border-200))] card-elevated p-card">
            <div className="space-y-block">
              {/* Search input skeleton */}
              <div>
                <div className="h-5 w-32 skeleton-fill rounded-md animate-pulse mb-label"></div>
                <div className="h-control w-full skeleton-fill rounded-md animate-pulse"></div>
              </div>
              
              {/* Document type filter skeleton */}
              <div>
                <div className="h-5 w-32 skeleton-fill rounded-md animate-pulse mb-label"></div>
                <div className="h-control w-full skeleton-fill rounded-md animate-pulse"></div>
              </div>
              
              {/* Entity type filter skeleton */}
              <div>
                <div className="h-5 w-40 skeleton-fill rounded-md animate-pulse mb-label"></div>
                <div className="h-control w-full skeleton-fill rounded-md animate-pulse"></div>
              </div>
              
              {/* User filter skeleton */}
              <div>
                <div className="h-5 w-28 skeleton-fill rounded-md animate-pulse mb-label"></div>
                <div className="h-control w-full skeleton-fill rounded-md animate-pulse"></div>
              </div>
              
              {/* Date filter skeletons */}
              <div>
                <div className="h-5 w-36 skeleton-fill rounded-md animate-pulse mb-label"></div>
                <div className="h-control w-full skeleton-fill rounded-md animate-pulse"></div>
              </div>
              
              <div>
                <div className="h-5 w-36 skeleton-fill rounded-md animate-pulse mb-label"></div>
                <div className="h-control w-full skeleton-fill rounded-md animate-pulse"></div>
              </div>
              
              {/* Sort filter skeleton */}
              <div>
                <div className="h-5 w-20 skeleton-fill rounded-md animate-pulse mb-label"></div>
                <div className="flex items-center gap-toolbar">
                  <div className="h-control flex-1 skeleton-fill rounded-md animate-pulse"></div>
                  <div className="h-control w-control skeleton-fill rounded-md animate-pulse"></div>
                </div>
              </div>
              
              {/* Clear filters button skeleton */}
              <div className="pt-label">
                <div className="h-control w-full skeleton-fill rounded-md animate-pulse"></div>
              </div>
            </div>
          </div>
        </div>
        
        {/* Skeleton for documents content */}
        <div className="flex-1">
          <div className="bg-[rgb(var(--color-card))] rounded-lg border border-[rgb(var(--color-border-200))] card-elevated p-card">
            <DocumentsGridSkeleton />
          </div>
        </div>
      </div>
    </ListPage>
  );
}
