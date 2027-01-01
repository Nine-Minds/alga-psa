import { SEARCH_OBJECT_TYPES, type SearchObjectType } from '@alga-psa/types';

/**
 * Single exhaustive authorization policy registry for every indexed search object type.
 *
 * Adding a new `SearchObjectType` without classifying it here fails `tsc`. Every parallel list
 * that used to drift (`STRICT_CLIENT_SCOPE_OBJECT_TYPES`, `SEARCH_TYPE_RESOURCE`,
 * `SEARCH_CLIENT_RESOURCES`, `TYPE_REQUIRED_PERMISSION`, and the verifier registry) is derived
 * from or validated against `SEARCH_TYPE_POLICY`.
 */

export type SearchTypeOwnership = 'client-owned' | 'not-client-owned';

export type SearchTypeAuthorizerKind =
  | 'permissionOnly'
  | 'clientOwned'
  | 'ticket'
  | 'ticket_comment'
  | 'project'
  | 'project_phase'
  | 'project_task'
  | 'project_task_comment'
  | 'asset'
  | 'document'
  | 'schedule_entry'
  | 'kb_article'
  | 'workflow_task'
  | 'status'
  | 'service_request_submission';

export interface SearchTypePortalPolicy {
  /** Whether a client-portal principal may query this object type at all. */
  readonly allowed: boolean;
  /** Reason when portal access is denied or requires canonical portal predicates. */
  readonly reason?: string;
}

export interface SearchTypePolicy {
  /**
   * Canonical authorization resource governing `read` bundle decisions for this type,
   * or `'none'` for non-bundle-governed tenant reference data (which is still denied under
   * a closed-baseline bundle that does not grant it).
   */
  readonly resource: string | 'none';
  /** Documented rationale when `resource === 'none'`. */
  readonly resourceReason?: string;
  /**
   * `'client-owned'`: a non-null `client_scope_id` is required under any client restriction;
   * NULL means "unknown owner" and fails closed.
   * `'not-client-owned'`: not narrowed by client sets (still denied when its resource is
   * denied by a closed bundle).
   */
  readonly ownership: SearchTypeOwnership;
  /** Coarse RBAC permission(s) gating whether the type is queried at all. */
  readonly permission: string | readonly string[];
  /** Explicit client-portal eligibility. */
  readonly portal: SearchTypePortalPolicy;
  /** Record-level authorizer kind governing both pre-ranking relations and defense-in-depth verification. */
  readonly authorize: SearchTypeAuthorizerKind;
}

export const SEARCH_TYPE_POLICY: Readonly<Record<SearchObjectType, SearchTypePolicy>> = {
  client: {
    resource: 'client',
    ownership: 'client-owned',
    permission: 'client:read',
    portal: { allowed: true, reason: 'Scoped to the portal user own client via strict client_scope_id.' },
    authorize: 'clientOwned',
  },
  contact: {
    resource: 'contact',
    ownership: 'client-owned',
    permission: 'contact:read',
    portal: { allowed: true, reason: 'Scoped to the portal user own client via strict client_scope_id.' },
    authorize: 'clientOwned',
  },
  user: {
    resource: 'user',
    ownership: 'not-client-owned',
    permission: 'user:read',
    portal: { allowed: false, reason: 'User index rows have no client scope; portal principals must not search MSP/other-client users.' },
    authorize: 'permissionOnly',
  },
  ticket: {
    resource: 'ticket',
    ownership: 'client-owned',
    permission: 'ticket:read',
    portal: { allowed: true, reason: 'Authorized via canonical ticket read scope (contact visibility + board visibility groups).' },
    authorize: 'ticket',
  },
  ticket_comment: {
    resource: 'ticket',
    ownership: 'client-owned',
    permission: 'ticket:read',
    portal: { allowed: true, reason: 'Authorized via canonical ticket read scope + requester audience + non-internal check.' },
    authorize: 'ticket_comment',
  },
  project: {
    resource: 'project',
    ownership: 'client-owned',
    permission: 'project:read',
    portal: { allowed: true, reason: 'Scoped to own client and canonical project read decision.' },
    authorize: 'project',
  },
  project_phase: {
    resource: 'project',
    ownership: 'client-owned',
    permission: 'project:read',
    portal: { allowed: true, reason: 'Inherits parent project authorization and client scope.' },
    authorize: 'project_phase',
  },
  project_task: {
    resource: 'project',
    ownership: 'client-owned',
    permission: 'project:read',
    portal: { allowed: true, reason: 'Inherits parent project authorization and client scope.' },
    authorize: 'project_task',
  },
  project_task_comment: {
    resource: 'project',
    ownership: 'client-owned',
    permission: 'project:read',
    portal: { allowed: false, reason: 'Internal MSP task comments are excluded from client-portal search (F008).' },
    authorize: 'project_task_comment',
  },
  asset: {
    resource: 'asset',
    ownership: 'client-owned',
    permission: 'asset:read',
    portal: { allowed: true, reason: 'Strict client-owned and authorized via canonical asset read decision.' },
    authorize: 'asset',
  },
  sales_order: {
    resource: 'sales_order',
    ownership: 'client-owned',
    permission: 'sales_order:read',
    portal: { allowed: false, reason: 'Sales orders are internal MSP inventory records.' },
    authorize: 'clientOwned',
  },
  purchase_order: {
    resource: 'purchase_order',
    ownership: 'not-client-owned',
    permission: 'purchase_order:read',
    portal: { allowed: false, reason: 'Purchase orders are vendor-facing internal MSP records.' },
    authorize: 'permissionOnly',
  },
  stock_unit: {
    resource: 'inventory',
    ownership: 'client-owned',
    permission: 'inventory:read',
    portal: { allowed: false, reason: 'Stock units are internal MSP inventory records.' },
    authorize: 'clientOwned',
  },
  invoice: {
    resource: 'invoice',
    ownership: 'client-owned',
    permission: 'invoice:read',
    portal: { allowed: false, reason: 'Default deny-for-portal until canonical portal invoice search predicate is defined (invoice:read is MSP-only).' },
    authorize: 'clientOwned',
  },
  invoice_item: {
    resource: 'invoice',
    ownership: 'client-owned',
    permission: 'invoice:read',
    portal: { allowed: false, reason: 'Default deny-for-portal (inherits invoice policy).' },
    authorize: 'clientOwned',
  },
  invoice_annotation: {
    resource: 'invoice',
    ownership: 'client-owned',
    permission: 'invoice:read',
    portal: { allowed: false, reason: 'Default deny-for-portal (inherits invoice policy).' },
    authorize: 'clientOwned',
  },
  contract: {
    resource: 'contract',
    ownership: 'not-client-owned',
    permission: 'contract:read',
    portal: { allowed: false, reason: 'Contract templates/definitions are internal MSP records.' },
    authorize: 'permissionOnly',
  },
  client_contract: {
    resource: 'contract',
    ownership: 'client-owned',
    permission: 'contract:read',
    portal: { allowed: false, reason: 'Client contracts are internal MSP billing records.' },
    authorize: 'clientOwned',
  },
  document: {
    resource: 'document',
    ownership: 'client-owned',
    permission: 'document:read',
    portal: { allowed: true, reason: 'Authorized via canonical document read decision (client visibility, ownership, linked assets).' },
    authorize: 'document',
  },
  kb_article: {
    resource: 'kb_article',
    ownership: 'not-client-owned',
    permission: 'kb:read',
    portal: { allowed: true, reason: 'Authorized via canonical knowledge-base article audience policy.' },
    authorize: 'kb_article',
  },
  service_catalog: {
    resource: 'service_catalog',
    ownership: 'not-client-owned',
    permission: 'service_catalog:read',
    portal: { allowed: false, reason: 'Service catalog definitions are internal MSP billing records.' },
    authorize: 'permissionOnly',
  },
  service_request_submission: {
    resource: 'service_request_submission',
    ownership: 'client-owned',
    permission: 'service_request:read',
    portal: { allowed: true, reason: 'Authorized via the service request submission read scope (portal visibility + bundle rules + field projection).' },
    authorize: 'service_request_submission',
  },
  service_request_definition: {
    resource: 'service_request',
    ownership: 'not-client-owned',
    permission: 'admin',
    portal: { allowed: false, reason: 'Admin-only service request definitions.' },
    authorize: 'permissionOnly',
  },
  workflow_task: {
    resource: 'workflow_task',
    ownership: 'not-client-owned',
    permission: 'workflow_task:read',
    portal: { allowed: false, reason: 'Workflow tasks are internal MSP work items.' },
    authorize: 'workflow_task',
  },
  interaction: {
    resource: 'interaction',
    ownership: 'client-owned',
    permission: 'interaction:read',
    portal: { allowed: true, reason: 'Scoped to own client via strict client_scope_id.' },
    authorize: 'clientOwned',
  },
  schedule_entry: {
    resource: 'schedule_entry',
    ownership: 'client-owned',
    permission: 'user_schedule:read',
    portal: { allowed: true, reason: 'Scoped to own client via manifest work_item ownership; verified via canonical schedule entry read authorization.' },
    authorize: 'schedule_entry',
  },
  time_entry: {
    resource: 'time_entry',
    ownership: 'client-owned',
    permission: 'time:read',
    portal: { allowed: true, reason: 'Scoped to own client via manifest work_item ownership.' },
    authorize: 'clientOwned',
  },
  board: {
    resource: 'none',
    resourceReason: 'Tenant-wide ticket board reference data; denied under any closed baseline.',
    ownership: 'not-client-owned',
    permission: 'ticket:read',
    portal: { allowed: false, reason: 'Internal MSP ticket board reference data.' },
    authorize: 'permissionOnly',
  },
  category: {
    resource: 'none',
    resourceReason: 'Tenant-wide ticket category reference data; denied under any closed baseline.',
    ownership: 'not-client-owned',
    permission: 'ticket:read',
    portal: { allowed: false, reason: 'Internal MSP category reference data.' },
    authorize: 'permissionOnly',
  },
  tag: {
    resource: 'tag',
    ownership: 'not-client-owned',
    permission: 'ticket:read',
    portal: { allowed: false, reason: 'Internal MSP tag reference data.' },
    authorize: 'permissionOnly',
  },
  status: {
    resource: 'none',
    resourceReason: 'Tenant-wide status reference data; denied under any closed baseline.',
    ownership: 'not-client-owned',
    permission: ['ticket:read', 'project:read'],
    portal: { allowed: false, reason: 'Internal MSP status reference data.' },
    authorize: 'status',
  },
};

export function getSearchTypePolicy(objectType: string): SearchTypePolicy | undefined {
  return Object.hasOwn(SEARCH_TYPE_POLICY, objectType)
    ? SEARCH_TYPE_POLICY[objectType as SearchObjectType]
    : undefined;
}

/** Derived: every object type whose `ownership === 'client-owned'` (NULL client_scope_id fails closed under any client restriction). */
export const STRICT_CLIENT_SCOPE_OBJECT_TYPES: readonly SearchObjectType[] = Object.freeze(
  SEARCH_OBJECT_TYPES.filter((type) => SEARCH_TYPE_POLICY[type].ownership === 'client-owned'),
);

/** Derived: mapping from every resource-backed search object type to its canonical authorization resource name. */
export const SEARCH_TYPE_RESOURCE: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    SEARCH_OBJECT_TYPES
      .filter((type) => SEARCH_TYPE_POLICY[type].resource !== 'none')
      .map((type) => [type, SEARCH_TYPE_POLICY[type].resource]),
  ),
);

/** Derived: every canonical authorization resource evaluated by bundle scope resolution. */
export const SEARCH_CLIENT_RESOURCES: readonly string[] = Object.freeze([
  ...new Set(Object.values(SEARCH_TYPE_RESOURCE)),
]);

/** Derived: coarse query-time permission gate per object type. */
export const TYPE_REQUIRED_PERMISSION: Readonly<Record<SearchObjectType, string | readonly string[]>> = Object.freeze(
  Object.fromEntries(
    SEARCH_OBJECT_TYPES.map((type) => [type, SEARCH_TYPE_POLICY[type].permission]),
  ) as Record<SearchObjectType, string | readonly string[]>,
);

/** Derived: object types whose resource is `'none'` (reference data denied under any closed baseline). */
export const REFERENCE_ONLY_SEARCH_OBJECT_TYPES: readonly SearchObjectType[] = Object.freeze(
  SEARCH_OBJECT_TYPES.filter((type) => SEARCH_TYPE_POLICY[type].resource === 'none'),
);

/** Derived: object types disallowed for client-portal principals. */
export const PORTAL_DISALLOWED_SEARCH_OBJECT_TYPES: readonly SearchObjectType[] = Object.freeze(
  SEARCH_OBJECT_TYPES.filter((type) => !SEARCH_TYPE_POLICY[type].portal.allowed),
);
