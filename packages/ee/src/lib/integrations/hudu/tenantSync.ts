/**
 * CE stub for the EE Hudu tenant-wide sync engine
 * (ee/server/src/lib/integrations/hudu/tenantSync.ts), resolved via the
 * edition-swapped `@enterprise` alias.
 *
 * Community Edition has no Hudu integration; the daily auto-sync handler is
 * EE-gated and returns before ever invoking these. They exist only so the CE
 * webpack build can statically resolve the handler's dynamic import.
 */

export interface HuduAutoSyncDesiredState {
  isActive: boolean;
  autoSyncEnabled: boolean;
}

export async function getHuduAutoSyncDesiredState(
  _tenant: string
): Promise<HuduAutoSyncDesiredState | null> {
  return null;
}

export async function listHuduAutoSyncTenants(_db: unknown): Promise<Array<{ tenant: string }>> {
  return [];
}

export interface HuduContactSyncCounts {
  created: number;
  updated: number;
  pushedCreated: number;
  pushedUpdated: number;
  skipped: number;
  entraSkipped: number;
  stale: number;
  conflicts: number;
  needsReview: number;
  failed: number;
}

export interface HuduKbSyncCounts {
  created: number;
  updated: number;
  pushedCreated: number;
  pushedUpdated: number;
  skipped: number;
  stale: number;
  conflicts: number;
  failed: number;
}

export interface HuduTenantSyncPhaseFlags {
  assets: boolean;
  contacts: boolean;
  kb: boolean;
}

export interface HuduTenantSyncSummary {
  sync_type: 'import' | 'sync';
  started_at: string;
  completed_at: string;
  clients: number;
  items_created: number;
  items_updated: number;
  items_skipped: number;
  items_failed: number;
  stale: number;
  errors: string[];
  contacts?: HuduContactSyncCounts;
  kb?: HuduKbSyncCounts;
  phases?: HuduTenantSyncPhaseFlags;
}

export interface RunHuduTenantSyncOptions {
  importNew: boolean;
  actorUserId?: string;
  phases?: { assets?: boolean; contacts?: boolean; kb?: boolean };
}

export async function runHuduTenantSync(
  _tenant: string,
  options: RunHuduTenantSyncOptions
): Promise<HuduTenantSyncSummary> {
  const now = new Date().toISOString();
  return {
    sync_type: options.importNew ? 'import' : 'sync',
    started_at: now,
    completed_at: now,
    clients: 0,
    items_created: 0,
    items_updated: 0,
    items_skipped: 0,
    items_failed: 0,
    stale: 0,
    errors: [],
    phases: {
      assets: options.phases?.assets ?? true,
      contacts: options.phases?.contacts ?? true,
      kb: options.phases?.kb ?? true,
    },
  };
}
