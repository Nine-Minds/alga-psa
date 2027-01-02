'use client';

import React from 'react';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';

export function TicketDetailsSkeleton() {
  return (
    <div className="space-y-block">
      {/* Header skeleton */}
      <div className="flex items-center space-x-block mb-head">
        <Skeleton className="h-control w-control" /> {/* Back button */}
        <Skeleton className="h-6 w-20" /> {/* Ticket number */}
        <Skeleton className="h-control w-64" /> {/* Title */}
      </div>

      {/* Created/Updated info skeleton */}
      <div className="flex items-center space-x-block mb-head">
        <Skeleton className="h-5 w-40" /> {/* Created info */}
        <Skeleton className="h-5 w-40" /> {/* Updated info */}
      </div>

      <div className="flex gap-block">
        {/* Main content skeleton */}
        <div className="flex-grow col-span-2 space-y-block">
          {/* Ticket info skeleton */}
          <div className="bg-white rounded-lg shadow p-card space-y-block">
            <Skeleton className="h-control w-48 mb-head" /> {/* Title */}
            <div className="grid grid-cols-2 gap-block mb-block">
              <div>
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-control w-32" /> {/* Dropdown */}
              </div>
              <div>
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-control w-32" /> {/* Dropdown */}
              </div>
              <div>
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-control w-32" /> {/* Dropdown */}
              </div>
              <div>
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-control w-32" /> {/* Dropdown */}
              </div>
              <div className="col-span-2">
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-control w-48" /> {/* Category picker */}
              </div>
            </div>
            <div className="mb-block">
              <Skeleton className="h-6 w-32 mb-head" /> {/* Description label */}
              <Skeleton className="h-24 w-full" /> {/* Description content */}
            </div>
          </div>

          {/* Conversation skeleton */}
          <div className="bg-white rounded-lg shadow p-card space-y-block">
            <div className="flex justify-between items-center mb-head">
              <Skeleton className="h-control w-32" /> {/* Comments header */}
              <Skeleton className="h-control w-32" /> {/* Add comment button */}
            </div>
            <Skeleton className="h-control w-full mb-block" /> {/* Tabs */}
            <div className="space-y-block">
              {/* Comment items */}
              {[1, 2, 3].map((i) => (
                <div key={i} className="flex space-x-block">
                  <Skeleton className="h-control-lg w-control-lg rounded-full" /> {/* Avatar */}
                  <div className="flex-1 space-y-head">
                    <Skeleton className="h-5 w-48" /> {/* Name and date */}
                    <Skeleton className="h-20 w-full" /> {/* Comment content */}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Sidebar skeleton */}
        <div className="w-96 space-y-block">
          {/* Time entry skeleton */}
          <div className="bg-white rounded-lg shadow p-card space-y-block">
            <Skeleton className="h-6 w-32 mb-head" /> {/* Time entry header */}
            <Skeleton className="h-control w-full mb-block" /> {/* Timer display */}
            <div className="flex justify-center space-x-toolbar mb-head">
              <Skeleton className="h-control w-24" /> {/* Start/pause button */}
              <Skeleton className="h-control w-24" /> {/* Reset button */}
            </div>
            <Skeleton className="h-5 w-24 mb-head" /> {/* Description label */}
            <Skeleton className="h-control w-full mb-block" /> {/* Description input */}
            <Skeleton className="h-control w-full" /> {/* Add time entry button */}
          </div>

          {/* Contact info skeleton */}
          <div className="bg-white rounded-lg shadow p-card space-y-block">
            <Skeleton className="h-6 w-32 mb-head" /> {/* Contact info header */}
            <div className="space-y-block">
              <div>
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-5 w-48" /> {/* Contact name */}
              </div>
              <div>
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-5 w-48" /> {/* Created by */}
              </div>
              <div>
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-5 w-48" /> {/* Client */}
              </div>
              <div>
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-5 w-48" /> {/* Phone */}
              </div>
              <div>
                <Skeleton className="h-5 w-20 mb-head" /> {/* Label */}
                <Skeleton className="h-5 w-48" /> {/* Email */}
              </div>
            </div>
          </div>

          {/* Agent team skeleton */}
          <div className="bg-white rounded-lg shadow p-card space-y-block">
            <Skeleton className="h-6 w-32 mb-head" /> {/* Agent team header */}
            <div>
              <Skeleton className="h-5 w-32 mb-head" /> {/* Primary agent label */}
              <div className="flex items-center space-x-toolbar p-inset">
                <Skeleton className="h-control w-control rounded-full" /> {/* Avatar */}
                <div className="flex flex-col">
                  <Skeleton className="h-5 w-32" /> {/* Agent name */}
                  <Skeleton className="h-4 w-24 mt-fact" /> {/* Scheduled hours */}
                </div>
              </div>
            </div>
            <div>
              <div className="flex items-center justify-between mb-head">
                <Skeleton className="h-5 w-40" /> {/* Additional agents label */}
                <Skeleton className="h-control w-control" /> {/* Add button */}
              </div>
              {[1, 2].map((i) => (
                <div key={i} className="flex items-center justify-between p-inset">
                  <div className="flex items-center space-x-toolbar">
                    <Skeleton className="h-control w-control rounded-full" /> {/* Avatar */}
                    <div className="flex flex-col">
                      <Skeleton className="h-5 w-32" /> {/* Agent name */}
                      <Skeleton className="h-4 w-24 mt-fact" /> {/* Scheduled hours */}
                    </div>
                  </div>
                  <Skeleton className="h-control w-16" /> {/* Remove button */}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}