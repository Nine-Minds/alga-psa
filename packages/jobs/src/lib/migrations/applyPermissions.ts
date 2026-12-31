/** These entities can be staged independently of catalog imports. */
export const MIGRATION_CREATE_RESOURCES = {
  contracts: 'billing',
  time_entries: 'time_entry',
} as const;
