import React from 'react';

/** Stands in for the ticket list, so it takes the same named steps. */
export default function TicketListSkeleton() {
  return (
    <div id="ticket-list-skeleton" className="animate-pulse">
      {/* Heading row skeleton */}
      <div className="flex justify-between items-center mb-page-head">
        <div className="h-control bg-gray-200 rounded w-1/4"></div>
        <div className="h-control bg-gray-200 rounded w-32"></div>
      </div>

      <div className="bg-white shadow rounded-lg px-list-x py-list-y">
        {/* Toolbar skeleton */}
        <div className="flex items-center gap-toolbar flex-nowrap mb-head overflow-x-auto">
          {Array(6).fill(0).map((_, i) => (
            <div key={i} className="h-control bg-gray-200 rounded w-40 flex-shrink-0"></div>
          ))}
        </div>

        {/* Table header skeleton */}
        <div className="h-control bg-gray-200 rounded w-full mb-head"></div>

        {/* Table rows skeleton */}
        {Array(5).fill(0).map((_, i) => (
          <div key={i} className="h-control-lg bg-gray-200 rounded w-full mb-head"></div>
        ))}
      </div>
    </div>
  );
}
