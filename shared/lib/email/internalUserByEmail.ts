/**
 * The internal user an inbound sender address belongs to, oldest first. `db` is a
 * tenant-scoped builder, so a caller can run the lookup on its own transaction.
 */
export function findInternalUserByEmail(db: any, normalizedEmail: string): Promise<any> {
  return db.table('users')
    .select('user_id', 'first_name', 'last_name', 'email', 'is_inactive')
    .where({ user_type: 'internal' })
    .andWhereRaw('lower(email) = ?', [normalizedEmail])
    .orderBy('created_at', 'asc')
    .first();
}
