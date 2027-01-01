'use client';

import { getAuthorizedProjectTagSuggestions } from '../actions/projectActions';
import { useProjectDataSource } from '../context/ProjectDataSourceContext';
import { RecordPage } from '@alga-psa/ui/components/RecordPage';
import ProjectInfo from './ProjectInfo';
import ProjectDetail from './ProjectDetail';
import { TaskShareActionsProvider } from './TaskShareActionsContext';
import { TaskSelectionProvider } from './TaskSelectionContext';
import { useEffect, useState, useCallback } from 'react';
import { useSearchParams, usePathname } from 'next/navigation';
import type { IProject, IProjectPhase, IProjectTask, IProjectTicketLinkWithDetails, ITag, IUserWithRoles, ProjectStatus } from '@alga-psa/types';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from 'react-i18next';

interface ProjectMetadata {
  project: IProject;
  phases: IProjectPhase[];
  statuses: ProjectStatus[];
  users: IUserWithRoles[];
  contact?: { full_name: string };
  assignedUser?: IUserWithRoles | null;
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export default function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { t } = useTranslation('features/projects');
  const projectSource = useProjectDataSource();
  const screen = projectSource.screen;
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const taskIdFromUrl = searchParams?.get('taskId') ?? null;
  const phaseIdFromUrl = searchParams?.get('phaseId') ?? null;
  const viewFromUrlRaw = searchParams?.get('view') ?? null;
  const viewFromUrl = viewFromUrlRaw === 'kanban' || viewFromUrlRaw === 'list' || viewFromUrlRaw === 'billing' || viewFromUrlRaw === 'gantt'
    ? viewFromUrlRaw
    : null;
  const [projectId, setProjectId] = useState<string | null>(null);
  const [projectMetadata, setProjectMetadata] = useState<ProjectMetadata | null>(null);
  const [metadataAccess, setMetadataAccess] = useState<{ projectId: string | null; status: 'loading' | 'ready' | 'denied' }>({
    projectId: null,
    status: 'loading',
  });
  const [projectTags, setProjectTags] = useState<ITag[]>([]);
  const [allTagTexts, setAllTagTexts] = useState<string[]>([]);
  const [authorizedProjectTagSuggestions, setAuthorizedProjectTagSuggestions] = useState<ITag[]>([]);
  // The edit drawer deletes status columns (moving their tasks) without the
  // board knowing; this counter is how it asks the board to re-read.
  const [statusRefreshKey, setStatusRefreshKey] = useState(0);

  useEffect(() => {
    let active = true;
    const initializeParams = async () => {
      const resolvedParams = await params;
      if (active) setProjectId(resolvedParams.id);
    };
    void initializeParams();
    return () => { active = false; };
  }, [params]);

  useEffect(() => {
    if (!projectId) return;
    let active = true;
    setProjectMetadata(null);
    setMetadataAccess({ projectId, status: 'loading' });

    // A shared project is read through another tenant's source; the viewer's own tag suggestions do not apply.
    if (projectSource.kind === 'native') {
      getAuthorizedProjectTagSuggestions().then(setAuthorizedProjectTagSuggestions).catch(() => setAuthorizedProjectTagSuggestions([]));
    } else {
      setAuthorizedProjectTagSuggestions([]);
    }

    const fetchProjectMetadata = async () => {
      const metadata = await projectSource.project.metadata(projectId);
      if (!active) return;
      if (isReturnedActionError(metadata)) {
        if (isActionPermissionError(metadata) || getErrorMessage(metadata).toLowerCase().includes('permission denied')) {
          setProjectMetadata(null);
          setMetadataAccess({ projectId, status: 'denied' });
          return;
        }
        handleError(getErrorMessage(metadata));
        setProjectMetadata(null);
        setMetadataAccess({ projectId, status: 'denied' });
        return;
      }
      setProjectMetadata(metadata);
      setMetadataAccess({ projectId, status: 'ready' });
    };
    void fetchProjectMetadata().catch((error) => {
      if (!active) return;
      if (error instanceof Error && error.message.toLowerCase().includes('permission denied')) {
        setProjectMetadata(null);
        setMetadataAccess({ projectId, status: 'denied' });
        return;
      }
      handleError(getErrorMessage(error));
      setProjectMetadata(null);
      setMetadataAccess({ projectId, status: 'denied' });
    });
    return () => { active = false; };
  }, [projectId, projectSource]);

  const handleAssignedUserChange = async (userId: string | null) => {
    if (!projectId) return;

    try {
      const result = await projectSource.project.update(projectId, {
        assigned_to: userId
      });
      if (isReturnedActionError(result)) {
        handleError(getErrorMessage(result));
        return;
      }
      // Refresh project metadata after update
      const updatedMetadata = await projectSource.project.metadata(projectId);
      if (isReturnedActionError(updatedMetadata)) {
        setProjectMetadata(null);
        setMetadataAccess({ projectId, status: 'denied' });
        handleError(getErrorMessage(updatedMetadata));
        return;
      }
      setProjectMetadata(updatedMetadata);
    } catch (error) {
      console.error('Error updating assigned user:', error);
    }
  };

  const handleContactChange = async (contactId: string | null) => {
    if (!projectId) return;

    try {
      const result = await projectSource.project.update(projectId, {
        contact_name_id: contactId
      });
      if (isReturnedActionError(result)) {
        handleError(getErrorMessage(result));
        return;
      }
      // Refresh project metadata after update
      const updatedMetadata = await projectSource.project.metadata(projectId);
      if (isReturnedActionError(updatedMetadata)) {
        setProjectMetadata(null);
        setMetadataAccess({ projectId, status: 'denied' });
        handleError(getErrorMessage(updatedMetadata));
        return;
      }
      setProjectMetadata(updatedMetadata);
    } catch (error) {
      console.error('Error updating contact:', error);
    }
  };

  const handleProjectUpdate = async () => {
    if (!projectId) return;

    try {
      const updatedMetadata = await projectSource.project.metadata(projectId);
      if (isReturnedActionError(updatedMetadata)) {
        setProjectMetadata(null);
        setMetadataAccess({ projectId, status: 'denied' });
        handleError(getErrorMessage(updatedMetadata));
        return;
      }
      setProjectMetadata(updatedMetadata);
    } catch (error) {
      console.error('Error updating project:', error);
    }
  };
  
  const handleStatusesChanged = useCallback(() => {
    setStatusRefreshKey(key => key + 1);
  }, []);

  const handleTagsUpdate = (tags: ITag[], allTags: string[]) => {
    setProjectTags(tags);
    setAllTagTexts(allTags);
  };

  // Update URL when phase or task selection changes
  // Uses history.replaceState to avoid triggering a Next.js soft navigation
  // (which would re-fetch the RSC payload and potentially block state updates)
  const handleUrlUpdate = useCallback((phaseId: string | null, taskId: string | null) => {
    // The other parameters stay: the task filters, and the way back to the project list.
    const params = new URLSearchParams(window.location.search);
    ['phaseId', 'taskId', 'view'].forEach((name) => params.delete(name));
    if (phaseId) {
      params.set('phaseId', phaseId);
    }
    if (taskId) {
      params.set('taskId', taskId);
    }
    const queryString = params.toString();
    const shouldPreserveCommentHash =
      taskId &&
      taskId === taskIdFromUrl &&
      typeof window !== 'undefined' &&
      window.location.hash.startsWith('#comment-');
    const hash = shouldPreserveCommentHash ? window.location.hash : '';
    const newUrl = `${queryString ? `${pathname}?${queryString}` : pathname}${hash}`;
    window.history.replaceState(null, '', newUrl);
  }, [pathname, taskIdFromUrl]);

  if (metadataAccess.projectId === projectId && metadataAccess.status === 'denied') {
    return <div role="alert">{t('projectDetail.permissionDenied', { defaultValue: 'You do not have permission to view this project.' })}</div>;
  }
  if (!projectId || metadataAccess.projectId !== projectId || metadataAccess.status === 'loading' || !projectMetadata) {
    return <div>{t('projectDetail.loading')}</div>;
  }

  return (
    <TaskShareActionsProvider>
    <TaskSelectionProvider>
    <RecordPage>
      <ProjectInfo
        project={projectMetadata.project}
        phases={projectMetadata.phases}
        contact={projectMetadata.contact}
        assignedUser={projectMetadata.assignedUser || undefined}
        users={projectMetadata.users}
        onAssignedUserChange={handleAssignedUserChange}
        onContactChange={handleContactChange}
        onProjectUpdate={handleProjectUpdate}
        onStatusesChanged={handleStatusesChanged}
        projectTags={projectTags}
        allTagTexts={allTagTexts}
        availableProjectTags={authorizedProjectTagSuggestions}
        onTagsChange={setProjectTags}
        freezeProjectEdit={screen.freezeProjectEdit}
      />
      <ProjectDetail
        project={projectMetadata.project}
        phases={projectMetadata.phases}
        statuses={projectMetadata.statuses}
        users={projectMetadata.users}
        onTagsUpdate={handleTagsUpdate}
        initialTaskId={taskIdFromUrl}
        initialPhaseId={phaseIdFromUrl}
        initialViewMode={viewFromUrl}
        onUrlUpdate={handleUrlUpdate}
        statusRefreshKey={statusRefreshKey}
      />
    </RecordPage>
    </TaskSelectionProvider>
    </TaskShareActionsProvider>
  );
}
