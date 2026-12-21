import type { EntraSyncUser } from '../sync/types';
import type {
  EntraCollectDirectorySnapshotInput,
  EntraDirectorySnapshot,
} from '../snapshot/types';

export type {
  EntraCollectDirectorySnapshotInput,
  EntraDirectoryGroupCatalogFact,
  EntraDirectoryGroupKind,
  EntraDirectoryGroupMetadata,
  EntraDirectorySharedMailboxFact,
  EntraDirectorySnapshot,
  EntraDirectorySnapshotGroupMembership,
  EntraDirectorySnapshotUser,
  EntraDirectorySnapshotUsers,
  EntraSnapshotDirectoryStatus,
  EntraSnapshotIncompleteReason,
  EntraSnapshotSiblingRuleInput,
  EntraSnapshotUserAttributeField,
  EntraSnapshotUserCompleteness,
} from '../snapshot/types';

export interface EntraManagedTenantRecord {
  entraTenantId: string;
  displayName: string | null;
  primaryDomain: string | null;
  sourceUserCount: number;
  raw: Record<string, unknown>;
}

export type EntraManagedUserRecord = EntraSyncUser;

export interface EntraProviderAdapterContext {
  tenant: string;
}

export interface EntraListManagedTenantsInput extends EntraProviderAdapterContext {}

export interface EntraListUsersForTenantInput extends EntraProviderAdapterContext {
  managedTenantId: string;
}

export interface EntraProviderAdapter {
  readonly connectionType: 'direct' | 'cipp';
  listManagedTenants(input: EntraListManagedTenantsInput): Promise<EntraManagedTenantRecord[]>;
  listUsersForTenant(input: EntraListUsersForTenantInput): Promise<EntraManagedUserRecord[]>;
  collectDirectorySnapshot(input: EntraCollectDirectorySnapshotInput): Promise<EntraDirectorySnapshot>;
  listSecurityGroupsForTenant(
    input: EntraListUsersForTenantInput
  ): Promise<Array<{ id: string; displayName: string | null }>>;
  listSharedMailboxIds?(input: EntraListUsersForTenantInput): Promise<Set<string> | null>;
  isUserInSecurityGroup(input: {
    tenant: string;
    managedTenantId: string;
    userEntraObjectId: string;
    groupId: string;
    membershipMode: 'direct' | 'transitive';
  }): Promise<boolean>;
  listSecurityGroupMemberIds(input: {
    tenant: string;
    managedTenantId: string;
    groupId: string;
    membershipMode: 'direct' | 'transitive';
    users?: EntraManagedUserRecord[];
  }): Promise<Set<string>>;
}
