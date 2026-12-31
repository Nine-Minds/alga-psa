'use client';

import { useState, useEffect } from 'react';
import { useParams } from 'next/navigation';
import { FileX } from 'lucide-react';
import type { IProjectTemplateWithDetails } from '@alga-psa/types';
import { getTemplateWithDetails } from '@alga-psa/projects/actions/projectTemplateActions';
import TemplateEditor from '@alga-psa/projects/components/project-templates/TemplateEditor';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Card } from '@alga-psa/ui/components/Card';
import KanbanBoardSkeleton from '@alga-psa/ui/components/skeletons/KanbanBoardSkeleton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

function TemplateEditorSkeleton() {
  return (
    <div className="h-full flex flex-col">
      {/* Header skeleton */}
      <div className="mb-block">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-toolbar">
            <div className="h-control w-control skeleton-fill rounded animate-pulse" />
            <div className="flex items-center gap-block">
              <div className="h-control w-24 bg-[rgb(var(--color-primary-100))] rounded-full animate-pulse" />
              <div className="h-control w-48 skeleton-fill rounded animate-pulse" />
            </div>
          </div>
          <div className="flex gap-toolbar">
            <div className="h-control w-32 skeleton-fill rounded animate-pulse" />
            <div className="h-control w-28 skeleton-fill rounded animate-pulse" />
            <div className="h-control w-24 skeleton-fill rounded animate-pulse" />
          </div>
        </div>
        <div className="mt-block flex gap-block">
          <div className="h-4 w-64 skeleton-fill rounded animate-pulse" />
          <div className="h-4 w-32 skeleton-fill rounded animate-pulse" />
        </div>
      </div>

      {/* Main content skeleton */}
      <div className="flex-1 flex gap-block">
        {/* Left sidebar - Phases */}
        <div className="w-64 flex-shrink-0">
          <Card className="p-card">
            <div className="flex items-center justify-between mb-head">
              <div className="h-5 w-28 skeleton-fill rounded animate-pulse" />
              <div className="h-control w-control skeleton-fill rounded animate-pulse" />
            </div>
            <div className="space-y-fact">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-control skeleton-fill rounded animate-pulse" />
              ))}
            </div>
          </Card>
        </div>

        {/* Main content - Kanban board skeleton */}
        <div className="flex-1 overflow-x-auto">
          <KanbanBoardSkeleton />
        </div>
      </div>
    </div>
  );
}

export default function TemplateDetailPage() {
  const { t } = useTranslation('common');
  const params = useParams();
  const templateId = params?.templateId as string;

  const [template, setTemplate] = useState<IProjectTemplateWithDetails | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (templateId) {
      loadTemplate();
    }
  }, [templateId]);

  async function loadTemplate() {
    try {
      setLoading(true);
      const data = await getTemplateWithDetails(templateId);
      setTemplate(data);
    } catch (error) {
      console.error('Error loading template:', error);
    } finally {
      setLoading(false);
    }
  }

  if (loading) {
    return (
      <div className="h-full relative">
        <TemplateEditorSkeleton />
        <div className="absolute inset-0 flex items-center justify-center bg-[rgb(var(--color-card))]/50">
          <Spinner size="lg" />
        </div>
      </div>
    );
  }

  if (!template) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-empty">
        <div className="text-gray-400 mb-head">
          <FileX className="h-16 w-16" strokeWidth={1.5} />
        </div>
        <h2 className="text-xl font-semibold text-gray-700 mb-title">{t('pages.errors.templateNotFound')}</h2>
        <p className="text-gray-500">{t('pages.errors.templateNotFoundDetail', { defaultValue: "The template you're looking for doesn't exist or has been deleted." })}</p>
      </div>
    );
  }

  return <TemplateEditor template={template} onTemplateUpdated={loadTemplate} />;
}
