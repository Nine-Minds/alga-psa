'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition } from '@alga-psa/types';
import { listCoManagedAssignedTasksAction, listCoManagedSharedProjectsAction } from '@/lib/actions/coManagedProjectTaskActions';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';

type TaskPage = NonNullable<Awaited<ReturnType<typeof listCoManagedAssignedTasksAction>>>;
type ProjectPage = NonNullable<Awaited<ReturnType<typeof listCoManagedSharedProjectsAction>>>;
type TaskRow = TaskPage['rows'][number];
type ProjectRow = ProjectPage['rows'][number];
const PAGE_SIZE = 25;
const part = encodeURIComponent;

/**
 * Shared Tasks: the tasks of customers' projects this technician (or their teams) works on, and the
 * projects customers have shared. Every row is re-admitted server-side on each load; names only.
 */
export default function CoManagedProjectTaskQueue() {
  const { t } = useTranslation('msp/licensing');
  const list = useListController({
    id: 'co-managed-shared-tasks',
    filters: [
      selectFilter({
        key: 'assigned',
        name: t('coManaged.sharedTasks.filter', { defaultValue: 'Show' }),
        defaultValue: 'me',
        options: [
          { value: 'me', label: t('coManaged.sharedTasks.filterMe', { defaultValue: 'Assigned to me' }) },
          { value: 'my_teams', label: t('coManaged.sharedTasks.filterTeams', { defaultValue: 'Assigned to my teams' }) },
          { value: 'any', label: t('coManaged.sharedTasks.filterAny', { defaultValue: 'All shared tasks' }) },
        ],
      }),
    ],
  });
  const { assigned } = list.query.values;
  const [tasks, setTasks] = useState<TaskRow[] | null>(null);
  const [taskNext, setTaskNext] = useState<TaskPage['next']>(null);
  const [projects, setProjects] = useState<ProjectRow[] | null>(null);
  const [projectNext, setProjectNext] = useState<ProjectPage['next']>(null);
  const [error, setError] = useState(false);
  const generation = useRef(0);

  const loadTasks = useCallback((after?: TaskPage['next']) => {
    const current = ++generation.current;
    return listCoManagedAssignedTasksAction({ assigned, limit: PAGE_SIZE, ...(after ? { after } : {}) }).then(
      page => {
        if (generation.current !== current) return;
        setTasks(previous => [...(after && previous ? previous : []), ...(page?.rows ?? [])]);
        setTaskNext(page?.next ?? null); setError(false);
      },
      () => { if (generation.current === current) setError(true); });
  }, [assigned]);

  useEffect(() => { setTasks(null); void loadTasks(); return () => { generation.current += 1; }; }, [loadTasks]);
  useEffect(() => {
    let live = true;
    void listCoManagedSharedProjectsAction({ limit: PAGE_SIZE }).then(
      page => { if (live) { setProjects(page?.rows ?? []); setProjectNext(page?.next ?? null); } },
      () => { if (live) setError(true); });
    return () => { live = false; };
  }, []);
  const moreProjects = () => {
    if (!projectNext) return;
    void listCoManagedSharedProjectsAction({ limit: PAGE_SIZE, after: projectNext }).then(
      page => { setProjects(previous => [...(previous ?? []), ...(page?.rows ?? [])]); setProjectNext(page?.next ?? null); },
      () => setError(true));
  };

  const dash = (value: string | null) => value || '—';
  const taskColumns: ColumnDefinition<TaskRow>[] = [
    { title: t('coManaged.sharedTasks.task', { defaultValue: 'Task' }), dataIndex: 'taskName', kind: 'name', sortable: false,
      render: (_v, row) => <Link id={`co-managed-task-${row.taskId}`} href={`/msp/co-management/tasks/${part(row.customerTenant)}/${part(row.relationshipId)}/${part(row.taskId)}`}
        className="font-semibold text-[rgb(var(--color-primary-700))] hover:underline">{dash(row.taskName)}</Link> },
    { title: t('coManaged.sharedTasks.project', { defaultValue: 'Project' }), dataIndex: 'projectName', kind: 'text', keep: 1, sortable: false, render: (_v, row) => dash(row.projectName) },
    { title: t('coManaged.sharedTasks.organization', { defaultValue: 'Organization' }), dataIndex: 'organizationName', kind: 'text', keep: 2, sortable: false, render: (_v, row) => dash(row.organizationName) },
    { title: t('coManaged.sharedTasks.assignee', { defaultValue: 'Assigned to' }), dataIndex: 'assigneeName', kind: 'person', keep: 3, sortable: false,
      render: (_v, row) => row.assignedToMe && row.assigneeName ? t('coManaged.sharedTasks.you', { defaultValue: '{{name}} (you)', name: row.assigneeName })
        : row.assigneeName || (row.isAssigned ? t('coManaged.sharedTasks.assignedHidden', { defaultValue: 'Assigned (name hidden)' }) : dash(null)) },
  ];
  const projectColumns: ColumnDefinition<ProjectRow>[] = [
    { title: t('coManaged.sharedTasks.project', { defaultValue: 'Project' }), dataIndex: 'projectName', kind: 'name', sortable: false,
      render: (_v, row) => <Link id={`co-managed-project-${row.projectId}`} href={`/msp/co-management/projects/${part(row.customerTenant)}/${part(row.relationshipId)}/${part(row.projectId)}`}
        className="font-semibold text-[rgb(var(--color-primary-700))] hover:underline">{dash(row.projectName)}</Link> },
    { title: t('coManaged.sharedTasks.organization', { defaultValue: 'Organization' }), dataIndex: 'organizationName', kind: 'text', keep: 1, sortable: false, render: (_v, row) => dash(row.organizationName) },
    { title: t('coManaged.sharedTasks.access', { defaultValue: 'Access' }), dataIndex: 'canCollaborate', kind: 'status', keep: 2, sortable: false,
      render: (_v, row) => row.canCollaborate ? t('coManaged.sharedTasks.collaborate', { defaultValue: 'Collaborate' }) : t('coManaged.sharedTasks.viewOnly', { defaultValue: 'View only' }) },
  ];

  return <ListPage id="co-managed-shared-tasks">
    <ListPageHeading
      title={t('coManaged.sharedTasks.heading', { defaultValue: 'Shared tasks' })}
      subtitle={t('coManaged.sharedTasks.description', { defaultValue: 'Tasks on projects your co-managed customers have shared with you.' })}
    />
    {error && <Alert variant="destructive" className="mb-block"><AlertDescription id="co-managed-shared-tasks-error">
      {t('coManaged.sharedTasks.loadError', { defaultValue: 'Could not load shared tasks.' })}</AlertDescription></Alert>}
    <ListCard className="mb-block">
      <ListToolbarSurface>
        <ListFilterToolbar controller={list} />
      </ListToolbarSurface>
      <ListCardBody>
        {!tasks && !error && <p role="status">{t('coManaged.loading')}</p>}
        {tasks && tasks.length === 0 && <p id="co-managed-shared-tasks-empty">{t('coManaged.sharedTasks.empty', { defaultValue: 'No shared tasks match right now.' })}</p>}
        {tasks && tasks.length > 0 && <DataTable id="co-managed-shared-tasks-table" data={tasks} columns={taskColumns} pagination={false} />}
        {taskNext && <Button id="co-managed-shared-tasks-more" variant="outline" size="sm" onClick={() => void loadTasks(taskNext)}>
          {t('coManaged.sharedTasks.loadMore', { defaultValue: 'Load more' })}</Button>}
      </ListCardBody>
    </ListCard>
    <ListCard>
      <ListToolbarSurface>
        <h2 className="text-xl font-semibold text-[rgb(var(--color-text-900))]">{t('coManaged.sharedTasks.projects', { defaultValue: 'Shared projects' })}</h2>
      </ListToolbarSurface>
      <ListCardBody>
        {projects && projects.length === 0 && <p id="co-managed-shared-projects-empty">{t('coManaged.sharedTasks.noProjects', { defaultValue: 'No projects are shared with you right now.' })}</p>}
        {projects && projects.length > 0 && <DataTable id="co-managed-shared-projects-table" data={projects} columns={projectColumns} pagination={false} />}
        {projectNext && <Button id="co-managed-shared-projects-more" variant="outline" size="sm" onClick={moreProjects}>
          {t('coManaged.sharedTasks.loadMore', { defaultValue: 'Load more' })}</Button>}
      </ListCardBody>
    </ListCard>
  </ListPage>;
}
