import React from 'react';
import { ListCard, ListCardBody, ListPage, ListToolbarRow, ListToolbarSurface } from '@alga-psa/ui/components/ListToolbar';

const BAR = 'rounded bg-[rgb(var(--color-border-200))]';

/** Stands in for the contact list, on the same pieces, so nothing moves when the list arrives. */
export default function ContactsSkeleton() {
  return (
    <ListPage className="animate-pulse">
      <div className="mb-page-head flex h-control items-center justify-between">
        <div className={`h-6 w-1/4 ${BAR}`} />
        <div className={`h-control w-32 ${BAR}`} />
      </div>

      <ListCard>
        <ListToolbarSurface>
          <ListToolbarRow>
            <div className={`h-control w-64 ${BAR}`} />
            <div className={`h-control w-40 ${BAR}`} />
            <div className={`h-control w-40 ${BAR}`} />
          </ListToolbarRow>
        </ListToolbarSurface>
        <ListCardBody>
          {[...Array(10)].map((_, i) => (
            <div key={i} className={`h-control ${BAR}`} />
          ))}
        </ListCardBody>
      </ListCard>
    </ListPage>
  );
}
