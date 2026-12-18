import Projects from '@alga-psa/projects/components/Projects';
import { getAllClientsForProjects, getProjects } from '@alga-psa/projects/actions/projectActions';
import { findTagsByEntityIds, findAllTagsByType, isTagActionError } from '@alga-psa/tags/actions';
import type { IProject, ITag } from '@alga-psa/types';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import type { ProjectListFilters } from '@alga-psa/projects/components/Projects';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';
import CoManagedProjectTaskQueueLink from '@/components/co-managed/CoManagedProjectTaskQueueLink';
import { getSmartSearchAvailability } from '@enterprise/lib/actions/smartSearchActions';
import { getCurrentProductPrincipal } from '@/lib/productAccess';
import { CO_MANAGED_SEAT_SURFACE } from '@shared/services/productSurfaceKinds';
import { projectClientListsForPage } from '@alga-psa/projects/lib/projectClientPresentation';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.projects.title', { defaultValue: 'Projects' }),
  };
}

interface ProjectsPageProps {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}

export default async function ProjectsPage({ searchParams }: ProjectsPageProps) {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/projects', scope: 'msp' });
  if (boundary) {
    return boundary;
  }

  const [projectsResult, clientsData, params, smartSearchAvailable, principal] = await Promise.all([
    getProjects(),
    getAllClientsForProjects(),
    searchParams,
    // Decided on the server so the Smart search affordance is right on first
    // paint. The CE stub answers false; any failure hides it.
    getSmartSearchAvailability('project')
      .then((result) => result?.available === true)
      .catch(() => false),
    getCurrentProductPrincipal(),
  ]);

  const projectsData: IProject[] = isActionPermissionError(projectsResult) ? [] : projectsResult;
  const { pickerClients, tableMetadata } = projectClientListsForPage(projectsData, clientsData);

  // Fetch tags alongside projects so URL-based tag filters work on the first render.
  // Without this, `findTagsByEntityIds` runs in a client `useEffect` and the filter
  // applied before tags load matches nothing (breaks bookmarked/pasted tag filter URLs).
  const projectIds = projectsData
    .map(project => project.project_id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  const [projectTagsResult, allProjectTagsResult] = await Promise.all([
    projectIds.length > 0
      ? findTagsByEntityIds(projectIds, 'project').catch(() => [] as ITag[])
      : Promise.resolve([] as ITag[]),
    findAllTagsByType('project').catch(() => [] as ITag[]),
  ]);
  const projectTagsList = isTagActionError(projectTagsResult) ? [] : projectTagsResult;
  const allProjectTags = isTagActionError(allProjectTagsResult) ? [] : allProjectTagsResult;
  if (isTagActionError(projectTagsResult)) {
    console.error('[ProjectsPage] Failed to load project tags:', projectTagsResult);
  }
  if (isTagActionError(allProjectTagsResult)) {
    console.error('[ProjectsPage] Failed to load all project tags:', allProjectTagsResult);
  }

  const initialProjectTags: Record<string, ITag[]> = {};
  for (const tag of projectTagsList) {
    if (!initialProjectTags[tag.tagged_id]) {
      initialProjectTags[tag.tagged_id] = [];
    }
    initialProjectTags[tag.tagged_id].push(tag);
  }

  // Parse search parameters into initial filter values
  const initialFilters: Partial<ProjectListFilters> = {};

  if (params?.searchQuery && typeof params.searchQuery === 'string') {
    initialFilters.searchQuery = params.searchQuery;
  }
  if (params?.status && typeof params.status === 'string') {
    if (params.status === 'all' || params.status === 'active' || params.status === 'inactive') {
      initialFilters.status = params.status;
    }
  }
  if (params?.projectStatus && typeof params.projectStatus === 'string') {
    initialFilters.projectStatus = params.projectStatus;
  }
  if (params?.clientId && typeof params.clientId === 'string') {
    initialFilters.clientId = params.clientId;
  }
  if (params?.contactId && typeof params.contactId === 'string') {
    initialFilters.contactId = params.contactId;
  }
  if (params?.managerId && typeof params.managerId === 'string') {
    initialFilters.managerId = params.managerId;
  }
  if (params?.tags) {
    const normalizeTags = (raw: string | string[]) => {
      const values = Array.isArray(raw) ? raw : raw.split(',');
      const decoded = values
        .map(tag => (typeof tag === 'string' ? decodeURIComponent(tag) : String(tag)).trim())
        .filter(tag => tag.length > 0);
      return Array.from(new Set(decoded));
    };
    initialFilters.tags = normalizeTags(params.tags);
  }
  if (params?.deadlineType && typeof params.deadlineType === 'string') {
    const allowedTypes = ['before', 'after', 'on', 'between'] as const;
    if ((allowedTypes as readonly string[]).includes(params.deadlineType)) {
      initialFilters.deadlineType = params.deadlineType as ProjectListFilters['deadlineType'];
      if (params.deadlineDate && typeof params.deadlineDate === 'string') {
        initialFilters.deadlineDate = params.deadlineDate;
      }
      if (params.deadlineEndDate && typeof params.deadlineEndDate === 'string') {
        initialFilters.deadlineEndDate = params.deadlineEndDate;
      }
    }
  }

  // Parse pagination
  const page = params?.page && typeof params.page === 'string' ? parseInt(params.page, 10) : undefined;
  const pageSize = params?.pageSize && typeof params.pageSize === 'string' ? parseInt(params.pageSize, 10) : undefined;
  if (page && Number.isFinite(page) && page > 0) {
    initialFilters.page = page;
  }
  if (pageSize && Number.isFinite(pageSize) && pageSize > 0) {
    initialFilters.pageSize = pageSize;
  }

  return (
    <>
    <CoManagedProjectTaskQueueLink />
    <Projects
      initialProjects={projectsData}
      clients={pickerClients}
      projectClientMetadata={tableMetadata}
      initialFilters={initialFilters}
      initialProjectTags={initialProjectTags}
      initialAllUniqueTags={allProjectTags}
      canCreateProjects={principal.surfaceKind !== CO_MANAGED_SEAT_SURFACE}
      smartSearchAvailable={smartSearchAvailable}
    />
    </>
  );
}

export const dynamic = "force-dynamic";
