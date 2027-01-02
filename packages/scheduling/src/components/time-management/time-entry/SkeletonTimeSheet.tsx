import { Skeleton } from '@alga-psa/ui/components/Skeleton';

export function SkeletonTimeSheet() {
  return (
    <div className="space-y-block">
      {/* Header skeleton */}
      <div className="flex justify-between items-center mb-head">
        <Skeleton className="h-control w-48" />
        <Skeleton className="h-control w-24" />
      </div>

      {/* Time periods skeleton */}
      {Array.from({ length: 3 }).map((_, i): React.JSX.Element => (
        <div key={i} className="flex items-center space-x-toolbar p-tile border rounded-lg">
          <Skeleton className="h-16 w-full" />
        </div>
      ))}
    </div>
  );
}
