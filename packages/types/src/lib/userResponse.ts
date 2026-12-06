/**
 * Single source of truth for which `users` columns may leave the server in a response.
 *
 * Lives in @alga-psa/types (not @alga-psa/users) so lower-layer packages such as
 * @alga-psa/tickets can project and sanitize user rows without a dependency on
 * @alga-psa/users, which itself depends on @alga-psa/tickets. @alga-psa/users re-exports
 * this module unchanged.
 */
import type { IRole, IUserWithRoles } from '../interfaces/user.interfaces';

const USER_RESPONSE_FIELD_NAMES_TUPLE = [
  'user_id',
  'username',
  'first_name',
  'last_name',
  'email',
  'phone',
  'phone_extension',
  'timezone',
  'user_type',
  'contact_id',
  'icon',
  'created_at',
  'updated_at',
  'two_factor_enabled',
  'two_factor_required_new_device',
  'is_google_user',
  'is_inactive',
  'tenant',
  'reports_to',
  'last_login_at',
  'last_login_method'
] as const satisfies readonly (keyof IUserWithRoles)[];

export type AllowlistedUserField = (typeof USER_RESPONSE_FIELD_NAMES_TUPLE)[number];

export const USER_RESPONSE_FIELD_NAMES: AllowlistedUserField[] = [...USER_RESPONSE_FIELD_NAMES_TUPLE];

export const USER_RESPONSE_COLUMNS: string[] = USER_RESPONSE_FIELD_NAMES.map(
  (column) => `users.${column}`
);

export const API_USER_CONTEXT_COLUMNS: AllowlistedUserField[] = [...USER_RESPONSE_FIELD_NAMES];

export const SENSITIVE_USER_FIELDS = [
  'hashed_password',
  'password',
  'two_factor_secret',
  'mfa_secret',
  'totp_secret',
  'recovery_codes',
  'backup_codes',
  'password_reset_token',
  'reset_token',
  'verification_token',
  'api_key',
  'api_key_hash'
] as const;

type SensitiveUserField = typeof SENSITIVE_USER_FIELDS[number];

export type PublicUser = Pick<IUserWithRoles, AllowlistedUserField>;

export type PublicUserWithRoles = PublicUser & {
  roles: IRole[];
  avatarUrl?: string | null;
  clientId?: string;
};

// Compatibility name for existing API consumers.
export type SafeApiUser = PublicUserWithRoles;

/** Project fields explicitly: new database columns are private until allowlisted. */
export function sanitizeUserFields<T extends Record<string, any>>(user: T): PublicUser {
  const sanitized: Record<string, any> = {};
  for (const field of USER_RESPONSE_FIELD_NAMES) {
    if (field in user) {
      sanitized[field] = user[field];
    }
  }
  return sanitized as PublicUser;
}

export function sanitizeUserForResponse<T extends Record<string, any>>(
  user: T
): PublicUserWithRoles {
  const sanitized: PublicUserWithRoles = { ...sanitizeUserFields(user), roles: [] };
  if ('roles' in user && Array.isArray(user.roles)) {
    sanitized.roles = user.roles;
  }

  if ('avatarUrl' in user) {
    sanitized.avatarUrl = user.avatarUrl;
  }

  if ('clientId' in user) {
    sanitized.clientId = user.clientId;
  }

  return sanitized;
}

/**
 * Columns for `.returning(...)` on user mutations, so `returning('*')` can never put
 * hashed_password / two_factor_secret into an action result.
 */
export const USER_MUTATION_RETURNING_COLUMNS: AllowlistedUserField[] = [...USER_RESPONSE_FIELD_NAMES];

/** Project the first row of a user mutation result through the allow-list (defence in depth). */
export function projectUserMutationResult<T extends Record<string, any>>(
  rows: T | T[] | null | undefined
): PublicUser | null {
  const row = Array.isArray(rows) ? rows[0] : rows;
  return row ? sanitizeUserFields(row) : null;
}

export type { SensitiveUserField };
