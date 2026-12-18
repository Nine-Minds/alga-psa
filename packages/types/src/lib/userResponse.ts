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

/** Fields returned to user and team pickers; credentials and unrelated profile data stay private. */
export type PublicUserPicker = Pick<IUserWithRoles,
  'user_id' | 'username' | 'first_name' | 'last_name' | 'email' | 'icon' |
  'is_inactive' | 'tenant' | 'user_type' | 'reports_to'
>;

const USER_PICKER_FIELDS = [
  'user_id', 'username', 'first_name', 'last_name', 'email', 'icon',
  'is_inactive', 'tenant', 'user_type', 'reports_to'
] as const satisfies readonly (keyof PublicUserPicker)[];

export function projectUserForPicker(user: Record<string, unknown>): PublicUserPicker {
  const projected: Record<string, unknown> = {};
  for (const field of USER_PICKER_FIELDS) {
    if (field in user) projected[field] = user[field];
  }
  return projected as PublicUserPicker;
}

export type PublicTicketPageUser = Pick<IUserWithRoles, 'user_id' | 'first_name' | 'last_name' | 'email' | 'tenant'>;

export function projectUserForTicketPage(user: PublicTicketPageUser): PublicTicketPageUser {
  return {
    user_id: user.user_id,
    first_name: user.first_name,
    last_name: user.last_name,
    email: user.email,
    tenant: user.tenant,
  };
}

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

export type { SensitiveUserField };
