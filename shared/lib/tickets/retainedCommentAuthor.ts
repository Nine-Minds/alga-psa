/** Retained writers have display attribution, never an invented local user. */
export function retainedCommentAuthorLabel(comment: {
  actor_display_name?: string | null;
  actor_organization_name?: string | null;
}): string | null {
  const name = comment.actor_display_name?.trim();
  if (!name) return null;
  const organization = comment.actor_organization_name?.trim();
  return organization ? `${name} (${organization})` : name;
}
