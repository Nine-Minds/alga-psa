'use server';

import {
  getUserWithRoles as getUserWithRolesCore,
  getUserWithRolesByEmail as getUserWithRolesByEmailCore,
} from './getUserWithRolesCore';

// Keep the server-action entry point; workers import the database library.
export async function getUserWithRoles(...args: Parameters<typeof getUserWithRolesCore>) {
  return getUserWithRolesCore(...args);
}

export async function getUserWithRolesByEmail(...args: Parameters<typeof getUserWithRolesByEmailCore>) {
  return getUserWithRolesByEmailCore(...args);
}
