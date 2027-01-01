import type { AuthorizationRecord, AuthorizationScope } from './contracts';

export const ALLOW_ALL_SCOPE: AuthorizationScope = {
  allowAll: true,
  denied: false,
  constraints: [],
};

export const DENY_ALL_SCOPE: AuthorizationScope = {
  allowAll: false,
  denied: true,
  constraints: [],
};

export function intersectAuthorizationScopes(...scopes: AuthorizationScope[]): AuthorizationScope {
  if (scopes.length === 0) {
    return ALLOW_ALL_SCOPE;
  }

  if (scopes.some((scope) => scope.denied)) {
    return DENY_ALL_SCOPE;
  }

  const constraints = scopes.flatMap((scope) => scope.constraints ?? []);

  return {
    allowAll: false,
    denied: false,
    constraints,
  };
}

export type AssetScopeAttribute = keyof Pick<AuthorizationRecord, 'id' | 'clientId' | 'ownerUserId' | 'assignedUserIds' | 'teamIds'>;

const ASSET_SCOPE_FIELDS = new Map<string, AssetScopeAttribute>([
  ['asset_id', 'id'],
  ['id', 'id'],
  ['client_id', 'clientId'],
  ['clientId', 'clientId'],
  ['owner_user_id', 'ownerUserId'],
  ['ownerUserId', 'ownerUserId'],
  ['assigned_user_ids', 'assignedUserIds'],
  ['assignedUserIds', 'assignedUserIds'],
  ['team_ids', 'teamIds'],
  ['teamIds', 'teamIds'],
]);

function sameScopeValue(actual: string | string[], expected: unknown): boolean {
  if (typeof actual === 'string') return actual === expected;
  return Array.isArray(expected) && expected.length === actual.length &&
    expected.every((id) => typeof id === 'string' && actual.includes(id)) &&
    actual.every((id) => expected.includes(id));
}

export function assetScopeAttribute(field: string): AssetScopeAttribute | undefined {
  return ASSET_SCOPE_FIELDS.get(field);
}

export function assetScopeCandidates(constraint: AuthorizationScope['constraints'][number]): unknown[] {
  if (constraint.operator === 'eq') return [constraint.value];
  return constraint.operator === 'in' && Array.isArray(constraint.value) ? constraint.value : [];
}

/** A constrained asset decision grants access only when every predicate is evaluable and matches. */
export function assetScopeAllows(scope: AuthorizationScope, record?: AuthorizationRecord): boolean {
  return !scope.denied && scope.constraints.every((constraint) => {
    if (!constraint || typeof constraint !== 'object') return false;
    const { field } = constraint;
    const attribute = assetScopeAttribute(field);
    const actual = attribute && record ? record[attribute] : undefined;
    if (typeof actual !== 'string' && !(Array.isArray(actual) && actual.every((id) => typeof id === 'string'))) {
      return false;
    }
    return assetScopeCandidates(constraint).some((candidate) => sameScopeValue(actual, candidate));
  });
}
