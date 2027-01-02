'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { getClientProjects } from '@alga-psa/client-portal/actions';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ExternalLink } from 'lucide-react';
import { IProject } from '@alga-psa/types';
import { ColumnDefinition } from '@alga-psa/types';
import { formatDateOnly } from '@alga-psa/core';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useListController } from '@alga-psa/ui/hooks/useListController';

const isReturnedActionError = (
  value: unknown
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

export default function ProjectsOverviewPage() {
  const { t } = useTranslation('features/projects');
  const { t: tPortal } = useTranslation('client-portal');
  const router = useRouter();
  const [projects, setProjects] = useState<IProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [totalItems, setTotalItems] = useState(0);
  const [error, setError] = useState<string | null>(null);
  
  const list = useListController({
    id: 'client-portal-projects',
    search: { placeholder: t('searchPlaceholder') },
    filters: [
      selectFilter({
        key: 'status',
        name: t('fields.status'),
        all: 'all',
        options: [
          { value: 'all', label: t('allStatuses') },
          { value: 'open', label: t('allOpenProjects', { defaultValue: 'All open projects' }) },
          { value: 'closed', label: t('allClosedProjects', { defaultValue: 'All closed projects' }) },
          { value: 'planning', label: t('status.planning', { defaultValue: 'Planning' }) },
          { value: 'in progress', label: t('status.inProgress', { defaultValue: 'In progress' }) },
          { value: 'on hold', label: t('status.onHold', { defaultValue: 'On hold' }) },
          { value: 'completed', label: t('status.completed', { defaultValue: 'Completed' }) },
          { value: 'cancelled', label: t('status.cancelled', { defaultValue: 'Cancelled' }) },
        ],
      }),
    ],
  });
  const { query } = list;

  // Define columns for the DataTable
  const columns: ColumnDefinition<IProject>[] = [
    {
      title: t('fields.projectNumber'),
      dataIndex: 'project_number',
      kind: 'identifier',
      keep: 4,
      render: (value, record) => (
        <Link
          href={`/client-portal/projects/${record.project_id}`}
          className="font-identifier text-sm hover:text-[rgb(var(--color-secondary-600))]"
          onClick={(e) => e.stopPropagation()}
        >
          {value || '-'}
        </Link>
      )
    },
    {
      title: t('fields.projectName'),
      dataIndex: 'project_name',
      kind: 'name',
      keep: 'always',
      render: (value, record) => (
        <Link
          href={`/client-portal/projects/${record.project_id}`}
          className="font-medium hover:text-[rgb(var(--color-secondary-600))]"
          onClick={(e) => e.stopPropagation()}
        >
          {value}
        </Link>
      )
    },
    {
      title: t('fields.status'),
      dataIndex: 'status_name',
      kind: 'status',
      keep: 1,
      render: (value) => (
        <Badge variant="default-muted">
          {value || t('projectList.statusUnknown', { defaultValue: 'Unknown' })}
        </Badge>
      )
    },
    {
      title: t('fields.startDate'),
      dataIndex: 'start_date',
      kind: 'date',
      keep: 3,
      render: (value) => value ? formatDateOnly(new Date(value)) : t('projectList.notAvailable', { defaultValue: 'N/A' })
    },
    {
      title: t('fields.endDate'),
      dataIndex: 'end_date',
      kind: 'date',
      keep: 2,
      render: (value) => value ? formatDateOnly(new Date(value)) : t('projectList.notAvailable', { defaultValue: 'N/A' })
    },
    {
      title: t('details'),
      dataIndex: 'project_id',
      kind: 'actions',
      keep: 'always',
      render: (_, record) => {
        return (
          <Link
            id={`view-project-${record.project_id}`}
            href={`/client-portal/projects/${record.project_id}`}
            className="inline-flex items-center justify-center h-control w-control rounded-md hover:bg-gray-100"
            onClick={(e) => e.stopPropagation()}
          >
            <ExternalLink className="h-4 w-4" />
          </Link>
        );
      }
    }
  ];
  
  // Fetch projects on initial load and when filters change
  useEffect(() => {
    let cancelled = false;
    async function loadProjects() {
      setLoading(true);
      setError(null);
      try {
        const result = await getClientProjects({
          page: query.page,
          pageSize: query.pageSize,
          status: query.values.status !== 'all' ? query.values.status : undefined,
          search: query.search || undefined
        });
        if (cancelled) return;
        if (isReturnedActionError(result)) {
          setProjects([]);
          setTotalItems(0);
          setError(getErrorMessage(result));
          return;
        }
        
        setProjects(result.projects);
        setTotalItems(result.total);
      } catch (error) {
        if (cancelled) return;
        console.error('Error loading projects:', error);
        setError(t('loadError', 'Failed to load projects'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    
    loadProjects();
    return () => { cancelled = true; };
  }, [query]);
  
  const handleViewProject = (project: IProject) => {
    router.push(`/client-portal/projects/${project.project_id}`);
  };
  
  return (
    <ListPage edge="shell">
      <ListPageHeading
        title={tPortal('nav.projects', { defaultValue: 'Projects' })}
      />
      <ListCard>
        <ListToolbarSurface>
          <ListFilterToolbar controller={list} />
        </ListToolbarSurface>
        <ListCardBody>
          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 p-tile text-sm text-red-700">
              {error}
            </div>
          )}
          <DataTable
            id="client-portal-projects-table"
            data={projects}
            columns={columns}
            pagination={true}
            {...list.paging}
            totalItems={totalItems}
            onRowClick={handleViewProject}
          />
        </ListCardBody>
      </ListCard>
    </ListPage>
  );
}
