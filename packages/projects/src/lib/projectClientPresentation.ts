import type { IProject } from '@alga-psa/types';

export interface ProjectClientPresentation {
  client_id: string;
  client_name: string;
  logoUrl: string | null;
}

/**
 * The client a project row may show, taken from the row itself. A masked projection deliberately has a null
 * client_name even when client_id remains visible, and then the row shows no client: the name and logo are never
 * rebuilt from a global client list.
 */
export function projectClientPresentation(project: IProject): ProjectClientPresentation | null {
  if (project.client_name == null || !project.client_id) return null;
  return { client_id: project.client_id, client_name: project.client_name, logoUrl: project.client_logo_url ?? null };
}
