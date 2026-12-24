import type { IProject } from '@alga-psa/types';

/** A client label is always sourced from the authorized project projection. Client records add picker actions only. */
export function projectClientPresentation(project: Pick<IProject, 'client_id'> & { client_name?: string | null }, clients: Array<{
  client_id: string;
  client_name: string | null;
  logoUrl?: string | null;
}>): { clientName: string | null; logoUrl: string | null; visibleClientId: string | null } {
  const clientName = project.client_name ?? null;
  const client = clientName ? clients.find((candidate) => candidate.client_id === project.client_id && candidate.client_name) : undefined;
  return {
    clientName,
    logoUrl: client ? client.logoUrl ?? null : null,
    visibleClientId: client ? client.client_id : null,
  };
}

/** Only a visible project identity can request table decoration. */
export function projectTableClientIds(
  projects: ReadonlyArray<{ client_id?: string | null; client_name?: string | null }>,
): string[] {
  return [...new Set(projects.flatMap(({ client_id, client_name }) => client_id && client_name ? [client_id] : []))];
}
