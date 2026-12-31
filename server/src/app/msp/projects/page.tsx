import Projects from '@alga-psa/projects/components/Projects';
import { getProjects } from '@alga-psa/projects/actions/projectActions';
import { findTagsByEntityIds, findAllTagsByType, isTagActionError } from '@alga-psa/tags/actions';
import type { IProject, ITag } from '@alga-psa/types';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { PROJECT_LIST_ADDRESS, PROJECT_LIST_PARAMS } from '@alga-psa/projects/lib/projectListAddress';
import { addressedListView, type ProjectListViewFilters } from '@alga-psa/list-views';
import { loadInitialListView } from '@alga-psa/list-views/lib/loadInitialListView';
import { toListAddress } from '@alga-psa/ui/lib/listAddress';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';
import { getSmartSearchAvailability } from '@enterprise/lib/actions/smartSearchActions';
import { getCurrentProductPrincipal } from '@/lib/productAccess';
import { CO_MANAGED_SEAT_SURFACE } from '@shared/services/productSurfaceKinds';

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

  // What the address asks for: a saved view, or the filters the list keeps there. With neither, the
  // user's default view opens.
  const requestedView = addressedListView(toListAddress(await searchParams), PROJECT_LIST_PARAMS, PROJECT_LIST_ADDRESS);

  const [projectsResult, initialListViews, smartSearchAvailable, principal] = await Promise.all([
    getProjects(),
    loadInitialListView<ProjectListViewFilters>('projects', requestedView ?? undefined, requestedView === undefined),
    // Decided on the server so the Smart search affordance is right on first
    // paint. The CE stub answers false; any failure hides it.
    getSmartSearchAvailability('project')
      .then((result) => result?.available === true)
      .catch(() => false),
    getCurrentProductPrincipal(),
  ]);

  const projectsData: IProject[] = isActionPermissionError(projectsResult) ? [] : projectsResult;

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

  return (
    <Projects
      initialProjects={projectsData}
      initialListViews={initialListViews}
      initialProjectTags={initialProjectTags}
      initialAllUniqueTags={allProjectTags}
      canCreateProjects={principal.surfaceKind !== CO_MANAGED_SEAT_SURFACE}
      smartSearchAvailable={smartSearchAvailable}
    />
  );
}

export const dynamic = "force-dynamic";
