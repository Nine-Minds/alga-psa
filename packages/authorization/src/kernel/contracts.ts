import type { Knex } from 'knex';
import type { ContactVisibilityContext } from '../portal/visibility';

export type AuthorizationDecisionStage = 'rbac' | 'builtin' | 'bundle' | 'mutation' | 'redaction';

export interface AuthorizationReason {
  stage: AuthorizationDecisionStage;
  code: string;
  message: string;
  sourceType?: 'builtin' | 'bundle' | 'system' | 'resolver';
  sourceId?: string;
  metadata?: Record<string, unknown>;
  /** Set only on joint (two-subject) evaluations: whose evaluation produced this reason. */
  subjectUserId?: string;
}

export interface AuthorizationSubject {
  tenant: string;
  userId: string;
  userType: 'internal' | 'client' | 'service';
  roleIds?: string[];
  teamIds?: string[];
  clientId?: string | null;
  managedUserIds?: string[];
  portfolioClientIds?: string[];
  apiKeyId?: string | null;
  // MCP agent identity (Phase 2). When subjectType === 'agent', this principal is
  // a provisioned agent; agentId identifies it for attribution/audit. RBAC is
  // enforced via the agent's backing internal user (so userId/roleIds still apply).
  agentId?: string | null;
  subjectType?: 'user' | 'agent';
  /**
   * Facts loaded for this request by registered built-in rule resolvers, keyed by resolver id (see
   * `BuiltinResolverFactSource`). Absent when no resolver's fact source applies to the tenant. Loaded with the
   * subject on every request and never cached across requests.
   */
  resolverFacts?: Record<string, unknown>;
}

/**
 * Complete role/team memberships resolved for one authorization request.
 * Callers may pass this only when both sets were successfully loaded from the
 * database; empty arrays are meaningful and must not stand in for placeholders.
 */
export interface TrustedAuthorizationMembershipSnapshot {
  readonly complete: true;
  readonly tenant: string;
  readonly userId: string;
  readonly roleIds: readonly string[];
  readonly teamIds: readonly string[];
}

export interface AuthorizationResourceRef {
  type: string;
  action: string;
  id?: string | null;
}

export type ScopeFieldOperator = 'eq' | 'in';

export interface ScopeConstraint {
  field: string;
  operator: ScopeFieldOperator;
  value: unknown;
}

export interface AuthorizationScope {
  allowAll: boolean;
  denied: boolean;
  constraints: ScopeConstraint[];
}

export interface AuthorizationRecord {
  id?: string | null;
  ownerUserId?: string | null;
  assignedUserIds?: string[];
  clientId?: string | null;
  boardId?: string | null;
  contactId?: string | null;
  /**
   * The ticket's billing profile (`undefined` = not loaded, which can never
   * satisfy a profile grant; `null` = the ticket has none).
   */
  billingProfileId?: string | null;
  /** Contact ids of the ticket's active contact watchers. */
  watcherContactIds?: string[];
  /** The contact group the ticket is shared with. */
  contactGroupId?: string | null;
  teamIds?: string[];
  readableViaServiceRequestSubmission?: boolean;
  /**
   * The record's own client restriction (`'all'` | `'restricted'`), for the
   * `client_scope_in_scope` guard. A knowledge base article carries one; most
   * resources do not, and the guard then passes.
   */
  clientScope?: string | null;
  /** The clients a `restricted` record names. Absent on a restricted record is refused. */
  restrictedClientIds?: string[];
  [key: string]: unknown;
}

export interface AuthorizationMutationInput {
  kind: string;
  record?: AuthorizationRecord;
  next?: Record<string, unknown>;
  /**
   * `approve` mutations only: the caller has determined that the subject is the sole
   * possible approver (no other active approver exists), so the not-self-approver
   * rules must not deny an approval of a record the subject owns. Computed at the
   * call site (see `allowSelfQuoteApproval`) because the kernel must not query the DB.
   * Omitted/false keeps the strict behaviour.
   */
  allowSelfApproval?: boolean;
}

/** Trusted, resolved portal scope; null context means resolution failed (deny). */
export type ContactVisibilityScope = ContactVisibilityContext;

export interface AuthorizationEvaluationInput {
  contactVisibility?: ContactVisibilityScope | null;
  subject: AuthorizationSubject;
  /**
   * Optional second subject authorized together with `subject`. The call is
   * allowed only if both subjects are allowed; each subject is evaluated
   * (RBAC, record-level rules, narrowing, mutation guards) independently and the
   * scopes are intersected. Omitted, evaluation is exactly the single-subject path.
   */
  jointSubject?: AuthorizationSubject;
  resource: AuthorizationResourceRef;
  record?: AuthorizationRecord;
  selectedClientIds?: string[];
  selectedBoardIds?: string[];
  /** Record ids the `selected_records` template admits; set per rule by the provider, like the two above. */
  selectedRecordIds?: string[];
  selectedTeamIds?: string[];
  mutation?: AuthorizationMutationInput;
  requestCache?: AuthorizationRequestCache;
  trustedMembershipSnapshot?: TrustedAuthorizationMembershipSnapshot;
  knex?: Knex | Knex.Transaction;
}

export interface AuthorizationMutationDecision {
  allowed: boolean;
  /** Field restrictions for the requested action. */
  redactedFields: string[];
  reasons: AuthorizationReason[];
}

export interface AuthorizationDecision {
  allowed: boolean;
  scope: AuthorizationScope;
  redactedFields: string[];
  reasons: AuthorizationReason[];
}

export interface AuthorizationKernel {
  authorizeResource(input: AuthorizationEvaluationInput): Promise<AuthorizationDecision>;
  resolveScope(input: AuthorizationEvaluationInput): Promise<AuthorizationScope>;
  authorizeMutation(input: AuthorizationEvaluationInput): Promise<AuthorizationMutationDecision>;
  resolveFieldRedactions(input: AuthorizationEvaluationInput): Promise<string[]>;
  explainDecision(input: AuthorizationEvaluationInput): Promise<AuthorizationReason[]>;
}

export type RelationshipTemplateKey =
  | 'own'
  | 'assigned'
  | 'managed'
  | 'own_or_assigned'
  | 'own_or_managed'
  | 'same_client'
  | 'client_portfolio'
  | 'selected_clients'
  | 'same_team'
  | 'selected_boards'
  | 'selected_records'
  | 'contact_visibility'
  | 'same_visibility_group'
  | 'readable_via_published_parent'
  | 'readable_via_service_request_submission';

export interface RelationshipRule {
  template: RelationshipTemplateKey;
  sourceId?: string;
}

export interface BuiltinAuthorizationResult {
  allowed: boolean;
  scope: AuthorizationScope;
  reasons: AuthorizationReason[];
}

export interface BundleAuthorizationResult {
  scope: AuthorizationScope;
  reasons: AuthorizationReason[];
  mutationDeniedReason?: AuthorizationReason | null;
  redactedFields?: string[];
}

export interface MutationGuardResult {
  allowed: boolean;
  reasons: AuthorizationReason[];
}

export interface FieldRedactionResult {
  fields: string[];
  reasons: AuthorizationReason[];
}

export interface BuiltinAuthorizationProvider {
  evaluate(input: AuthorizationEvaluationInput): Promise<BuiltinAuthorizationResult>;
  authorizeMutation(input: AuthorizationEvaluationInput): Promise<MutationGuardResult>;
  resolveFieldRedactions(input: AuthorizationEvaluationInput): Promise<FieldRedactionResult>;
}

export interface BundleAuthorizationProvider {
  evaluateNarrowing(input: AuthorizationEvaluationInput): Promise<BundleAuthorizationResult>;
}

export type RbacEvaluator = (input: AuthorizationEvaluationInput) => Promise<boolean>;

export interface AuthorizationRequestCache {
  getOrLoad<T>(key: string, loader: () => Promise<T>): Promise<T>;
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T): void;
}

export interface AuthorizationKernelFactoryInput {
  builtinProvider: BuiltinAuthorizationProvider;
  bundleProvider?: BundleAuthorizationProvider;
  rbacEvaluator: RbacEvaluator;
}
