'use client';

import { memo } from 'react';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';

const TimeEntrySkeletons = memo(function TimeEntrySkeletons() {
  return (
    <div className="space-y-block">
      {[1, 2].map((i) => (
        <div key={`skeleton-${i}`} className="border p-tile rounded">
          <div className="space-y-block">
            <div className="grid grid-cols-2 gap-block">
              <Skeleton className="h-control w-full" />
              <Skeleton className="h-control w-full" />
            </div>
            <div className="grid grid-cols-2 gap-block">
              <Skeleton className="h-control w-full" />
              <Skeleton className="h-control w-full" />
            </div>
            <Skeleton className="h-control w-full" />
            <Skeleton className="h-control w-full" />
          </div>
        </div>
      ))}
    </div>
  );
});

export default TimeEntrySkeletons;