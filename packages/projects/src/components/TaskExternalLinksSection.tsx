'use client';

import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLinksSection, type ExternalLinksCopy } from '@alga-psa/ui/components/externalLinks';
import { ForceModalContext } from '@alga-psa/ui/components/ModalityContext';
import type { IProjectExternalLinkView } from '../actions/externalLinks/externalLinkActions';
import { taskLinksSource } from '../lib/externalLinkSource';
import { useProjectUpdatePermission } from './useProjectUpdatePermission';

interface TaskExternalLinksSectionProps {
  taskId: string;
  /** Every link of the task, those on its comments included. */
  onLinksChanged?: (links: IProjectExternalLinkView[]) => void;
  /** The screen is read-only. */
  disabled?: boolean;
}

/** The external links of a project task, with add, edit and remove for those who may change the project. */
export function TaskExternalLinksSection({ taskId, onLinksChanged, disabled = false }: TaskExternalLinksSectionProps) {
  const { t } = useTranslation('features/projects');
  const canUpdate = useProjectUpdatePermission(!disabled);
  const dataSource = useMemo(() => taskLinksSource(taskId), [taskId]);
  const copy: ExternalLinksCopy = {
    relationshipDescription: {
      origin: t('externalLinks.task.relationshipDescription.origin', 'Where this task started. Each task can have one origin link.'),
      mirror: t('externalLinks.task.relationshipDescription.mirror', 'Another record tracking the same work as this task.'),
      reference: t('externalLinks.task.relationshipDescription.reference', 'Supporting information for this task.'),
    },
    originExistsHint: t('externalLinks.task.originExistsHint', 'This task already has an origin link.'),
    removeMessage: t('externalLinks.task.removeMessage', 'Remove this external link from the task?'),
  };
  return (
    // A dialog inside the task's dialog is otherwise drawn inline, its form inside the task's form. The browser keeps the
    // submit of such a form from React and sends it itself, which reloads the page.
    <ForceModalContext.Provider value={true}>
      <ExternalLinksSection
        id="task-external-links"
        entityType="project_task"
        entityId={taskId}
        dataSource={dataSource}
        copy={copy}
        onLinksChanged={onLinksChanged}
        disabled={disabled || !canUpdate}
      />
    </ForceModalContext.Provider>
  );
}

export default TaskExternalLinksSection;
