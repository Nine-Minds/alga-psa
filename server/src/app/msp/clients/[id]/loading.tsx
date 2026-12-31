import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { BentoBoard, BentoTileSkeleton } from '@alga-psa/ui/components/bento';
import { RecordPage } from '@alga-psa/ui/components/RecordPage';

// Same frame, canvas and spans as ClientDetails and ClientCommandCenter, so tiles don't jump when the
// real data streams in.
const SPAN_FULL = '@[400px]:col-span-2 @[520px]:col-span-4 @[720px]:col-span-6';
const SPAN_HERO = '@[400px]:col-span-2 @[520px]:col-span-4 @[720px]:col-span-4';
const SPAN_HALF = '@[520px]:col-span-2 @[720px]:col-span-3';
const SPAN_THIRD = '@[520px]:col-span-2 @[720px]:col-span-2';

export default function ClientDetailsLoading() {
  return (
    <RecordPage id="client-details-loading" aria-busy="true" aria-live="polite">
      {/* First row: back, logo, name, actions */}
      <div className="mb-page-head flex items-center gap-block">
        <Skeleton className="h-control w-control" />
        <Skeleton className="h-control w-control rounded-lg" />
        <Skeleton className="h-control w-64" />
        <div className="ml-auto flex items-center gap-toolbar">
          <Skeleton className="h-control w-28" />
          <Skeleton className="h-control w-24" />
        </div>
      </div>

      {/* Identity line and quick links */}
      <div className="mb-head flex flex-wrap items-center gap-x-block gap-y-fact">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-5 w-24" />
      </div>
      <div className="mb-block flex flex-wrap items-center gap-toolbar">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-control-xs w-20" />
        ))}
      </div>

      <BentoBoard
        id="client-details-loading-board"
        main={
          <div className="@container">
            <div className="grid grid-cols-1 gap-block @[400px]:grid-cols-2 @[520px]:grid-cols-4 @[720px]:grid-cols-6">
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
          </div>
        }
        tiles={[{ key: 'timeline', zone: 'end', rank: 10, node: <BentoTileSkeleton id="skeleton-timeline" lines={6} /> }]}
      />
    </RecordPage>
  );
}
