import { Skeleton } from '@alga-psa/ui/components/Skeleton';

const CARD_CLASS = 'bg-white p-6 rounded-lg shadow-sm';

function DetailCardSkeleton({ rows }: { rows: number }) {
  return (
    <div className={CARD_CLASS}>
      <Skeleton className="h-6 w-40 mb-4" />
      <div className="space-y-4">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="space-y-2">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-10 w-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

export default function ClientDetailsLoading() {
  return (
    <div id="client-details-loading" aria-busy="true" aria-live="polite">
      {/* Header: back nav, logo, name, actions */}
      <div className="flex items-center space-x-5 mb-4 pt-2">
        <Skeleton className="h-9 w-36" />
        <Skeleton className="h-12 w-12 rounded-lg" />
        <div className="flex-1 flex items-center justify-between">
          <Skeleton className="h-8 w-64" />
          <div className="flex items-center gap-2 mr-8">
            <Skeleton className="h-9 w-28" />
            <Skeleton className="h-9 w-24" />
            <Skeleton className="h-9 w-24" />
          </div>
        </div>
      </div>

      {/* Tab bar */}
      <div className="flex items-center gap-6 border-b border-gray-200 mb-6 pb-3">
        {Array.from({ length: 7 }).map((_, i) => (
          <Skeleton key={i} className="h-5 w-20" />
        ))}
      </div>

      {/* Details tab cards */}
      <div className="space-y-6">
        <DetailCardSkeleton rows={4} />
        <DetailCardSkeleton rows={3} />
        <DetailCardSkeleton rows={2} />
      </div>
    </div>
  );
}
