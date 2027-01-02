import type {
  ExternalEntityLinkEntityType,
  ExternalLinkRelationship,
  ExternalSystemActor,
  ExternalSystemOption,
} from '@alga-psa/types';
import type { ActionMessageError, ActionPermissionError } from '../../lib/errorHandling';

/** What a chip shows of a link. */
export interface ExternalLinkChipItem {
  link_id: string;
  system: string;
  external_id: string;
  realm: string | null;
  title?: string | null;
  external_status: string | null;
  display: { label: string; icon: string; href: string | null };
}

/** A link as the ticket and project link actions return it. */
export interface ExternalLinkItem extends ExternalLinkChipItem {
  entity_type: ExternalEntityLinkEntityType;
  url: string | null;
  relationship: ExternalLinkRelationship;
  actor: ExternalSystemActor | null;
  portal_visible?: boolean;
}

/** `portal_visible` is sent only by a section that offers the choice. */
export interface ExternalLinkPatch {
  relationship: ExternalLinkRelationship;
  portal_visible?: boolean;
  url: string | null;
  title: string | null;
  actor: ExternalSystemActor | null;
}

export interface NewExternalLink extends ExternalLinkPatch {
  system: string;
  external_id: string;
  realm: string | null;
}

export type ExternalLinkResult<T> = Promise<T | ActionMessageError | ActionPermissionError>;

/** The actions of the record the links belong to. Its owner checks permissions. */
export interface ExternalLinksDataSource<Link extends ExternalLinkItem = ExternalLinkItem> {
  /** Every link of the record; the section shows its own level and reports all of them. */
  list: () => ExternalLinkResult<Link[]>;
  add: (link: NewExternalLink) => ExternalLinkResult<unknown>;
  update: (linkId: string, patch: ExternalLinkPatch) => ExternalLinkResult<unknown>;
  remove: (linkId: string) => ExternalLinkResult<unknown>;
  listSystems: () => ExternalLinkResult<ExternalSystemOption[]>;
}

/** The sentences that name the record, already translated. */
export interface ExternalLinksCopy {
  relationshipDescription: Record<ExternalLinkRelationship, string>;
  originExistsHint: string;
  removeMessage: string;
  /** Shown with the client portal choice. */
  visibilityHelp?: string;
}
