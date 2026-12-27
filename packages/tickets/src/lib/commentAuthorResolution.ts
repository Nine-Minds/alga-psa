import type { IComment } from '@alga-psa/types';
import { isClientUserType, isInteractiveUserType } from '@alga-psa/types';

export interface CommentUserAuthor {
  user_id: string;
  first_name: string;
  last_name: string;
  email?: string;
  user_type: string;
  avatarUrl: string | null;
}

export interface CommentContactAuthor {
  contact_id: string;
  full_name: string;
  email?: string;
  avatarUrl: string | null;
}

export interface ResolvedCommentAuthor {
  source: 'user' | 'contact' | 'collaborator' | 'system' | 'unknown';
  /** Author kind: 'service' is a named non-human (non-interactive) user, never a client/contact. */
  authorKind?: 'internal' | 'client' | 'service';
  displayName: string;
  email?: string;
  userId?: string;
  contactId?: string;
  userType?: string;
  avatarKind: 'user' | 'contact' | 'service' | 'system' | 'unknown';
  avatarUrl: string | null;
  avatarName?: string;
}

const UNKNOWN_AUTHOR: ResolvedCommentAuthor = {
  source: 'unknown',
  displayName: 'Unknown user',
  avatarKind: 'unknown',
  avatarUrl: null,
};

type CommentAuthorFields = Pick<IComment, 'user_id' | 'contact_id' | 'is_system_generated' | 'actor_reference_id' | 'actor_display_name' | 'actor_organization_name' | 'portal_author'>;

/** Partial or malformed foreign attribution must not trigger a local lookup. */
export function hasCommentCollaborationAttribution(comment: CommentAuthorFields): boolean {
  return [comment.actor_reference_id, comment.actor_display_name, comment.actor_organization_name].some(value => value != null);
}

const SYSTEM_AUTHOR: ResolvedCommentAuthor = {
  source: 'system',
  displayName: 'System',
  avatarKind: 'system',
  avatarUrl: null,
};

export function resolveCommentAuthor(
  comment: CommentAuthorFields,
  options: {
    userMap: Record<string, CommentUserAuthor>;
    contactMap?: Record<string, CommentContactAuthor>;
  }
): ResolvedCommentAuthor {
  // Collaboration attribution is an author category in its own right. In
  // portal DTOs the foreign reference is removed, while the safe display name
  // remains available on portal_author.
  if (comment.portal_author?.role === 'collaborator') {
    return {
      source: 'collaborator',
      displayName: comment.portal_author.name,
      avatarName: comment.portal_author.name.split(' (')[0],
      avatarKind: 'user',
      avatarUrl: comment.portal_author.avatarUrl ?? null,
    };
  }
  if (hasCommentCollaborationAttribution(comment)) {
    // Never resolve foreign authors through local user/contact maps.
    if (comment.user_id || comment.contact_id || typeof comment.actor_reference_id !== 'string' || !comment.actor_reference_id.trim() ||
        typeof comment.actor_display_name !== 'string' || !comment.actor_display_name.trim() ||
        (comment.actor_organization_name != null && (typeof comment.actor_organization_name !== 'string' || !comment.actor_organization_name.trim()))) return { ...UNKNOWN_AUTHOR, source: 'collaborator' };
    const displayName = comment.actor_organization_name == null
      ? comment.actor_display_name : `${comment.actor_display_name} (${comment.actor_organization_name})`;
    return { source: 'collaborator', displayName,
      avatarName: comment.actor_display_name, avatarKind: 'user', avatarUrl: null };
  }
  if (comment.portal_author) {
    const role = comment.portal_author.role;
    return {
      source: role === 'system' ? 'system' : role === 'contact' ? 'contact' : 'user',
      displayName: comment.portal_author.name,
      ...(role === 'staff' ? { authorKind: 'internal' as const, userType: 'internal' } :
        role === 'client' ? { authorKind: 'client' as const, userType: 'client' } :
        role === 'service' ? { authorKind: 'service' as const } :
        role === 'contact' ? { authorKind: 'client' as const } : {}),
      avatarKind: role === 'staff' ? 'user' : role === 'system' ? 'system' : role === 'service' ? 'service' : 'contact',
      avatarUrl: comment.portal_author.avatarUrl ?? null,
    };
  }
  if (comment.user_id) {
    const user = options.userMap[comment.user_id];
    if (user) {
      const displayName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || 'Unknown user';
      return {
        source: 'user',
        displayName,
        email: user.email,
        userId: user.user_id,
        userType: user.user_type,
        authorKind: isInteractiveUserType(user.user_type)
          ? (isClientUserType(user.user_type) ? 'client' : 'internal')
          : 'service',
        avatarKind: user.user_type === 'internal' ? 'user' : isInteractiveUserType(user.user_type) ? 'contact' : 'service',
        avatarUrl: user.avatarUrl,
      };
    }
  }

  if (comment.contact_id && options.contactMap) {
    const contact = options.contactMap[comment.contact_id];
    if (contact) {
      return {
        source: 'contact',
        displayName: contact.full_name || 'Unknown user',
        email: contact.email,
        contactId: contact.contact_id,
        avatarKind: 'contact',
        avatarUrl: contact.avatarUrl,
      };
    }
  }

  if (comment.is_system_generated) {
    return SYSTEM_AUTHOR;
  }

  return UNKNOWN_AUTHOR;
}
