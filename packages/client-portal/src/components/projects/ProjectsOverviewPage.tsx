'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { getClientProjects } from '@alga-psa/client-portal/actions';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Button } from '@alga-psa/ui/components/Button';
import { XCircle, ExternalLink } from 'lucide-react';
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
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';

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
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [totalItems, setTotalItems] = useState(0);
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  
  // Define columns for the DataTable
  const columns: ColumnDefinition<IProject>[] = [
    {
      title: t('fields.projectNumber'),
      dataIndex: 'project_number',
      keep: 4,
      width: '10%',
      render: (value, record) => (
        <Link
          href={`/client-portal/projects/${record.project_id}`}
          className="font-mono text-sm hover:text-[rgb(var(--color-secondary-600))]"
          onClick={(e) => e.stopPropagation()}
        >
          {value || '-'}
        </Link>
      )
    },
    {
      title: t('fields.projectName'),
      dataIndex: 'project_name',
      keep: 'always',
      width: '35%',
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
      keep: 1,
      width: '15%',
      render: (value) => (
        <span className="px-2 py-1 rounded-full text-xs font-medium bg-gray-100 text-gray-800">
          {value || t('projectList.statusUnknown', { defaultValue: 'Unknown' })}
        </span>
      )
    },
    {
      title: t('fields.startDate'),
      dataIndex: 'start_date',
      keep: 3,
      width: '15%',
      render: (value) => value ? formatDateOnly(new Date(value)) : t('projectList.notAvailable', { defaultValue: 'N/A' })
    },
    {
      title: t('fields.endDate'),
      dataIndex: 'end_date',
      keep: 2,
      width: '15%',
      render: (value) => value ? formatDateOnly(new Date(value)) : t('projectList.notAvailable', { defaultValue: 'N/A' })
    },
    {
      title: t('details'),
      dataIndex: 'project_id',
      keep: 'always',
      width: '10%',
      render: (_, record) => {
        return (
          <Link
            id={`view-project-${record.project_id}`}
            href={`/client-portal/projects/${record.project_id}`}
            className="inline-flex items-center justify-center h-8 w-8 rounded-md hover:bg-gray-100"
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
    async function loadProjects() {
      setLoading(true);
      setError(null);
      try {
        const result = await getClientProjects({
          page,
          pageSize,
          status: statusFilter !== 'all' ? statusFilter : undefined,
          search: searchQuery || undefined
        });
        if (isReturnedActionError(result)) {
          setProjects([]);
          setTotalItems(0);
          setError(getErrorMessage(result));
          return;
        }
        
        setProjects(result.projects);
        setTotalItems(result.total);
      } catch (error) {
        console.error('Error loading projects:', error);
        setError(t('loadError', 'Failed to load projects'));
      } finally {
        setLoading(false);
      }
    }
    
    loadProjects();
  }, [page, statusFilter, searchQuery]);
  
  const handleResetFilters = () => {
    setStatusFilter('all');
    setSearchQuery('');
  };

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
          <ListToolbarRow>
            <div className="relative w-64 shrink-0">
              <SearchInput
                id="project-search-input"
                placeholder={t('searchPlaceholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onClear={() => setSearchQuery('')}
                className="w-full text-sm"
              />
            </div>

            <select
              id="project-status-filter"
              className="border border-gray-300 rounded-md px-3 h-control text-sm shrink-0"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">{t('allStatuses')}</option>
              <option value="open">{t('allOpenProjects', { defaultValue: 'All open projects' })}</option>
              <option value="closed">{t('allClosedProjects', { defaultValue: 'All closed projects' })}</option>
              <option value="planning">{t('status.planning', { defaultValue: 'Planning' })}</option>
              <option value="in progress">{t('status.inProgress', { defaultValue: 'In progress' })}</option>
              <option value="on hold">{t('status.onHold', { defaultValue: 'On hold' })}</option>
              <option value="completed">{t('status.completed', { defaultValue: 'Completed' })}</option>
              <option value="cancelled">{t('status.cancelled', { defaultValue: 'Cancelled' })}</option>
            </select>

            <Button
              id="reset-filters-button"
              variant="ghost"
              onClick={handleResetFilters}
              className={`shrink-0 flex items-center gap-label ${(searchQuery || statusFilter !== 'all') ? 'text-gray-500 hover:text-gray-700' : 'invisible'}`}
              disabled={!(searchQuery || statusFilter !== 'all')}
            >
              <XCircle className="h-4 w-4" />
              {t('resetFilters')}
            </Button>
          </ListToolbarRow>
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
            currentPage={page}
            onPageChange={setPage}
            pageSize={pageSize}
            onItemsPerPageChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
            totalItems={totalItems}
            onRowClick={handleViewProject}
          />
        </ListCardBody>
      </ListCard>
    </ListPage>
  );
}
