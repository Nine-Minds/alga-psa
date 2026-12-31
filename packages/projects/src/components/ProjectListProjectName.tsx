import Link from 'next/link';
import type { IProject } from '@alga-psa/types';

export function projectNameMatchesSearch(project: IProject, search: string): boolean {
  const query = search.toLowerCase();
  return (project.project_name ?? '').toLowerCase().includes(query) ||
    (project.project_number ?? '').toLowerCase().includes(query);
}

export function compareProjectsByName(a: IProject, b: IProject): number {
  const aName = typeof a.project_name === 'string' ? a.project_name : '';
  const bName = typeof b.project_name === 'string' ? b.project_name : '';
  return aName.localeCompare(bName, undefined, { numeric: true, sensitivity: 'base' }) ||
    String(a.project_id ?? '').localeCompare(String(b.project_id ?? ''));
}

export function ProjectListProjectName({
  project,
  fallback,
  recordHref,
}: {
  project: IProject;
  fallback: string;
  /** Adds the way back to the list as it is now. */
  recordHref: (href: string) => string;
}) {
  const name = project.project_name || fallback;
  return project.project_id
    ? <Link href={recordHref(`/msp/projects/${project.project_id}`)} className="text-[rgb(var(--color-primary-600))] hover:text-[rgb(var(--color-primary-700))] block whitespace-normal break-words">{name}</Link>
    : <span>{name}</span>;
}
