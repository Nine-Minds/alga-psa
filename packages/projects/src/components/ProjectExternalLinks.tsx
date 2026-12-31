'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions';
import { ExternalLinkChips, ExternalLinksSection, type ExternalLinksCopy } from '@alga-psa/ui/components/externalLinks';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { IProjectExternalLinkView } from '../actions/externalLinks/externalLinkActions';
import { projectLinksSource } from '../lib/externalLinkSource';

/** The links on the project itself, for the line of facts under its title. */
export function useProjectExternalLinks(projectId: string, enabled: boolean) {
  const [links, setLinks] = useState<IProjectExternalLinkView[]>([]);
  useEffect(() => {
    setLinks([]);
    if (!enabled) return;
    let cancelled = false;
    projectLinksSource(projectId).list()
      .then((result) => {
        if (!cancelled && !isActionMessageError(result) && !isActionPermissionError(result)) setLinks(result);
      })
      .catch((error) => {
        if (!cancelled) console.error('Error loading project external links:', error);
      });
    return () => { cancelled = true; };
  }, [projectId, enabled]);
  return [links, setLinks] as const;
}

export function ProjectExternalLinksFact({ links }: { links: IProjectExternalLinkView[] }) {
  const { t } = useTranslation('features/projects');
  if (links.length === 0) return null;
  return (
    <div className="flex min-w-0 max-w-full items-center gap-label">
      <span className="font-semibold">{t('projectInfo.externalLinksLabel', 'External links:')}</span>
      <ExternalLinkChips id="project-external-link" links={links} max={3} />
    </div>
  );
}

interface ProjectExternalLinksPanelProps {
  projectId: string;
  onLinksChanged: (links: IProjectExternalLinkView[]) => void;
  readOnly: boolean;
}

/** The side panel: every link on the project, with add, edit and remove for those who may change the project. */
export function ProjectExternalLinksPanel({ projectId, onLinksChanged, readOnly }: ProjectExternalLinksPanelProps) {
  const { t } = useTranslation('features/projects');
  const [canUpdate, setCanUpdate] = useState(false);
  const dataSource = useMemo(() => projectLinksSource(projectId), [projectId]);

  useEffect(() => {
    if (readOnly) return;
    let cancelled = false;
    checkCurrentUserPermissions([{ resource: 'project', action: 'update' }])
      .then(([check]) => { if (!cancelled) setCanUpdate(check?.granted === true); })
      .catch((error) => { if (!cancelled) console.error('Error checking project permission:', error); });
    return () => { cancelled = true; };
  }, [readOnly]);

  const copy: ExternalLinksCopy = {
    relationshipDescription: {
      origin: t('externalLinks.project.relationshipDescription.origin', 'Where this project started. Each project can have one origin link.'),
      mirror: t('externalLinks.project.relationshipDescription.mirror', 'Another record tracking the same work as this project.'),
      reference: t('externalLinks.project.relationshipDescription.reference', 'Supporting information for this project.'),
    },
    originExistsHint: t('externalLinks.project.originExistsHint', 'This project already has an origin link.'),
    removeMessage: t('externalLinks.project.removeMessage', 'Remove this external link from the project?'),
  };
  return (
    <ExternalLinksSection
      id="project-external-links"
      entityType="project"
      entityId={projectId}
      dataSource={dataSource}
      copy={copy}
      onLinksChanged={onLinksChanged}
      disabled={readOnly || !canUpdate}
    />
  );
}
