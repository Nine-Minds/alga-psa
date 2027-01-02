'use client';

import { useCallback, useEffect, useState } from 'react';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { IProjectExternalLinkView } from '../actions/externalLinks/externalLinkActions';
import { loadProjectTaskLinkChips } from '../lib/externalLinkSource';
import { toTaskLinkChips, type TaskLinkChip } from '../lib/taskLinkChips';

/** The origin and mirror links of every task in the project, by task; an open task reports its own changes. */
export function useTaskLinkChips(projectId: string, enabled: boolean) {
  const [chips, setChips] = useState<Record<string, TaskLinkChip[]>>({});

  useEffect(() => {
    setChips({});
    if (!enabled) return;
    let stale = false;
    loadProjectTaskLinkChips(projectId)
      .then((loaded) => {
        if (stale || isActionMessageError(loaded) || isActionPermissionError(loaded)) return;
        setChips((changed) => ({ ...loaded, ...changed }));
      })
      .catch((error) => {
        if (!stale) console.error('Error fetching task external links:', error);
      });
    return () => { stale = true; };
  }, [projectId, enabled]);

  const onTaskLinksChanged = useCallback((taskId: string, links: IProjectExternalLinkView[]) => {
    setChips((prev) => ({ ...prev, [taskId]: toTaskLinkChips(links) }));
  }, []);

  return [chips, onTaskLinksChanged] as const;
}
