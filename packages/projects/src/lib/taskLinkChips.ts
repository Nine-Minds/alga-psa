import { EXTERNAL_LINK_IDENTITY_RELATIONSHIPS, type IExternalEntityLink } from '@alga-psa/types';
import type { ExternalLinkView } from '@alga-psa/shared/services/externalLinks/externalLinkPersistence';

/** What a task card or row shows of a link. */
export type TaskLinkChip =
  Pick<IExternalEntityLink, 'link_id' | 'system' | 'external_id' | 'title' | 'external_status'>
  & { realm: string | null; display: Pick<ExternalLinkView['display'], 'label' | 'icon' | 'href'> };

type ChipSource = TaskLinkChip & Pick<IExternalEntityLink, 'entity_type' | 'relationship'>;

/** The outside records that are the task itself, its origin first. References and comment links are not among them. */
export function toTaskLinkChips(links: readonly ChipSource[]): TaskLinkChip[] {
  return EXTERNAL_LINK_IDENTITY_RELATIONSHIPS.flatMap((relationship) =>
    links
      .filter((link) => link.entity_type === 'project_task' && link.relationship === relationship)
      .map(({ link_id, system, external_id, realm, title, external_status, display: { label, icon, href } }) => ({
        link_id, system, external_id, realm, title, external_status, display: { label, icon, href },
      })));
}
