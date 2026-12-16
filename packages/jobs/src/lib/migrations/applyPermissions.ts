/** These records can be imported without staging any catalog items. */
export const MIGRATION_CREATE_RESOURCES = {
  contracts: ['billing', 'client'],
  time_entries: ['time_entry'],
} as const;

export class MigrationPermissionError extends Error {
  constructor(resource: string, action: string) {
    super(`AMP_PERMISSION_DENIED:${resource}:${action}`);
  }
}
