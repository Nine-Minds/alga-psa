import type { ExternalLinksDataSource } from '@alga-psa/ui/components/externalLinks';
import type { IProjectExternalLinkView } from '../actions/externalLinks/externalLinkActions';

// Loaded on first use, like the actions behind nativeProjectDataSource.
const actions = () => import('../actions/externalLinks/externalLinkActions');

export type ProjectLinksSource = ExternalLinksDataSource<IProjectExternalLinkView>;

const change: Pick<ProjectLinksSource, 'update' | 'remove' | 'listSystems'> = {
  update: async (linkId, patch) => (await actions()).updateProjectExternalLink(linkId, patch),
  remove: async (linkId) => (await actions()).removeProjectExternalLink(linkId),
  listSystems: async () => (await actions()).listProjectExternalSystems(),
};

/** The links on a project itself. */
export function projectLinksSource(projectId: string): ProjectLinksSource {
  return {
    ...change,
    list: async () => (await actions()).getProjectExternalLinks(projectId),
    add: async (link) => (await actions()).addProjectExternalLink({ ...link, project_id: projectId }),
  };
}

/** The links on a task; the list also has those on its comments. */
export function taskLinksSource(taskId: string): ProjectLinksSource {
  return {
    ...change,
    list: async () => (await actions()).getTaskExternalLinks(taskId),
    add: async (link) => (await actions()).addTaskExternalLink({ ...link, task_id: taskId }),
  };
}

export const loadProjectTaskLinkChips = async (projectId: string) => (await actions()).getProjectTaskLinkChips(projectId);
