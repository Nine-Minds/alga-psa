'use client';

import { useState, useEffect } from 'react';
import type { IProjectTemplate } from '@alga-psa/types';
import { getTemplates, getTemplateCategories } from '@alga-psa/projects/actions/projectTemplateActions';
import ProjectTemplatesList from '@alga-psa/projects/components/project-templates/ProjectTemplatesList';
import Spinner from '@alga-psa/ui/components/Spinner';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

function TemplatesListSkeleton() {
  return (
    <div className="pb-page-edge">
      {/* Header */}
      <div className="flex justify-between items-center mb-page-head">
        <div className="h-control w-48 skeleton-fill rounded animate-pulse" />
        <div className="flex gap-toolbar">
          <div className="h-control w-32 skeleton-fill rounded animate-pulse" />
          <div className="h-control w-40 skeleton-fill rounded animate-pulse" />
        </div>
      </div>

      {/* Filters */}
      <div className="flex gap-toolbar mb-head">
        <div className="h-control w-80 skeleton-fill rounded animate-pulse" />
        <div className="h-control w-64 skeleton-fill rounded animate-pulse" />
      </div>

      {/* Table skeleton */}
      <div className="border rounded-lg overflow-hidden">
        {/* Table header */}
        <div className="bg-muted border-b px-tile-x py-tile-y flex gap-block">
          <div className="h-4 w-32 skeleton-fill-strong rounded animate-pulse" />
          <div className="h-4 w-48 skeleton-fill-strong rounded animate-pulse flex-1" />
          <div className="h-4 w-24 skeleton-fill-strong rounded animate-pulse" />
          <div className="h-4 w-20 skeleton-fill-strong rounded animate-pulse" />
          <div className="h-4 w-24 skeleton-fill-strong rounded animate-pulse" />
          <div className="h-4 w-16 skeleton-fill-strong rounded animate-pulse" />
        </div>
        {/* Table rows */}
        {[1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="border-b px-tile-x py-list-row flex gap-block items-center">
            <div className="h-4 w-32 skeleton-fill rounded animate-pulse" />
            <div className="h-4 w-48 bg-[rgb(var(--color-border-100))] rounded animate-pulse flex-1" />
            <div className="h-4 w-24 bg-[rgb(var(--color-border-100))] rounded animate-pulse" />
            <div className="h-4 w-20 bg-[rgb(var(--color-border-100))] rounded animate-pulse" />
            <div className="h-4 w-24 bg-[rgb(var(--color-border-100))] rounded animate-pulse" />
            <div className="h-control w-control bg-[rgb(var(--color-border-100))] rounded animate-pulse" />
          </div>
        ))}
      </div>

      {/* Pagination skeleton */}
      <div className="flex justify-between items-center mt-block">
        <div className="h-4 w-32 skeleton-fill rounded animate-pulse" />
        <div className="flex gap-toolbar">
          <div className="h-control w-20 skeleton-fill rounded animate-pulse" />
          <div className="h-control w-control skeleton-fill rounded animate-pulse" />
          <div className="h-control w-control skeleton-fill rounded animate-pulse" />
          <div className="h-control w-20 skeleton-fill rounded animate-pulse" />
        </div>
      </div>
    </div>
  );
}

export default function ProjectTemplatesPage() {
  const [templates, setTemplates] = useState<IProjectTemplate[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetchData = async () => {
      try {
        const [templatesData, categoriesData] = await Promise.all([
          getTemplates(),
          getTemplateCategories()
        ]);

        setTemplates(templatesData);
        if (isReturnedActionError(categoriesData)) {
          handleError(getErrorMessage(categoriesData));
          return;
        }
        setCategories(categoriesData);
      } catch (error) {
        console.error('Error loading templates page:', error);
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, []);

  if (loading) {
    return (
      <div className="relative">
        <TemplatesListSkeleton />
        <div className="absolute inset-0 flex items-center justify-center bg-[rgb(var(--color-border-50))/0.5]">
          <Spinner size="lg" />
        </div>
      </div>
    );
  }

  return <ProjectTemplatesList initialTemplates={templates} initialCategories={categories} />;
}
