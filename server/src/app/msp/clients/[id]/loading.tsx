import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { BentoTileSkeleton } from '@alga-psa/ui/components/bento';

// Same 6-column bento canvas and spans as ClientCommandCenter, so tiles don't
// jump when the real data streams in.
const SPAN_FULL = 'sm:col-span-2 md:col-span-4 lg:col-span-6';
const SPAN_HERO = 'sm:col-span-2 md:col-span-4 lg:col-span-4';
const SPAN_HALF = 'sm:col-span-1 md:col-span-2 lg:col-span-3';
const SPAN_THIRD = 'sm:col-span-1 md:col-span-2 lg:col-span-2';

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

      {/* Identity line + quick-link pills */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 mb-3">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-24" />
      </div>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-7 w-20 rounded-full" />
        ))}
      </div>

      {/* Bento mosaic + timeline rail */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
        <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4">
          <BentoTileSkeleton id="skeleton-concerns" className={SPAN_FULL} />
          <BentoTileSkeleton id="skeleton-service" lines={3} className={SPAN_HERO} />
          <BentoTileSkeleton id="skeleton-record" lines={3} className={SPAN_THIRD} />
          <BentoTileSkeleton id="skeleton-money" lines={2} className={SPAN_HALF} />
          <BentoTileSkeleton id="skeleton-install" lines={2} className={SPAN_HALF} />
          <BentoTileSkeleton id="skeleton-software" lines={2} className={SPAN_HALF} />
          <BentoTileSkeleton id="skeleton-people" lines={2} className={SPAN_HALF} />
          <BentoTileSkeleton id="skeleton-locations" className={SPAN_HALF} />
          <BentoTileSkeleton id="skeleton-documents" className={SPAN_THIRD} />
          <BentoTileSkeleton id="skeleton-notes" className={SPAN_THIRD} />
        </div>
        <div className="lg:col-span-1 min-w-0">
          <BentoTileSkeleton id="skeleton-timeline" lines={6} />
        </div>
      </div>
    </div>
  );
}
