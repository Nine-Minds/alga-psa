import type {
  ServiceRequestDefinitionShape,
  ServiceRequestExecutionMode,
  ServiceRequestPortalMetadata,
} from '../domain';
import type { Knex } from 'knex';

export interface ServiceRequestProviderValidationResult {
  isValid: boolean;
  errors?: string[];
  warnings?: string[];
}

export interface ServiceRequestExecutionContext {
  knex: Knex;
  tenant: string;
  definitionId: string;
  definitionVersionId: string;
  submissionId: string;
  /** The requester's portal user; null for a contact with no portal login. */
  requesterUserId: string | null;
  /** The MSP user who filed this on the requester's behalf; null/omitted when self-filed. */
  submittedByUserId?: string | null;
  clientId: string;
  contactId?: string | null;
  payload: Record<string, unknown>;
  /**
   * The published version's form schema snapshot, which matches `payload`. Lets a provider
   * present the answers in the order and grouping the form asked them.
   */
  formSchema: Record<string, unknown>;
  config: Record<string, unknown>;
}

export interface ServiceRequestPaymentLink {
  url: string;
  /** ISO 8601 timestamp after which the link can no longer be used, or null if unknown. */
  expiresAt: string | null;
}

export interface ServiceRequestExecutionResult {
  /** `awaiting_payment`: the work is not done until the customer pays. */
  status: 'succeeded' | 'failed' | 'awaiting_payment';
  /** For `awaiting_payment`: when the recovery sweep next asks the provider about it. */
  nextCheckAt?: Date;
  createdTicketId?: string;
  workflowExecutionId?: string;
  /** Where the portal should send the user next (e.g. a Stripe Checkout URL). Transient. */
  redirectUrl?: string;
  /** When `redirectUrl` expires, if known. Transient. */
  redirectUrlExpiresAt?: Date;
  errorSummary?: string;
}

/**
 * Thrown by a provider that cannot tell yet what happened, typically because an
 * earlier attempt for the same submission is still in flight. The submission
 * stays pending and the recovery sweep tries again, within its retry limit.
 */
export class ServiceRequestExecutionRetryLaterError extends Error {
  constructor(
    message: string,
    /** What the attempt already produced, stored so staff can find it if retries run out. */
    readonly references: { createdTicketId?: string; workflowExecutionId?: string } = {}
  ) {
    super(message);
    this.name = 'ServiceRequestExecutionRetryLaterError';
  }
}

export interface ServiceRequestRecoveryContext {
  /** Whatever was stamped on the submission before it was interrupted. */
  workflowExecutionId: string | null;
}

/** How an interrupted submission ends when it is not run again. */
export type ServiceRequestInterruptedOutcome =
  | { status: 'succeeded' }
  | { status: 'failed'; errorSummary: string }
  /** Checked with the provider at `nextCheckAt`, or straight away when omitted. */
  | { status: 'awaiting_payment'; nextCheckAt?: Date };

export interface ServiceRequestAwaitingPaymentContext {
  knex: Knex;
  tenant: string;
  submissionId: string;
  workflowExecutionId: string | null;
}

export type ServiceRequestAwaitingPaymentOutcome =
  | { status: 'succeeded' }
  | { status: 'failed'; errorSummary: string }
  | { status: 'unpaid' }
  | { status: 'awaiting_payment'; nextCheckAt: Date };

export interface ServiceRequestSubmissionDeleteContext {
  tenant: string;
  submissionId: string;
  executionStatus: string;
  /** Whatever this provider stamped on the submission when it executed. */
  workflowExecutionId: string | null;
  config: Record<string, unknown>;
}

/**
 * Which refusal a provider raised. The editor maps the whole union to locale keys, so a
 * code added here fails the typecheck until it has a message the MSP user can read in
 * their own language.
 */
export type ServiceRequestSubmissionDeleteBlockedReasonCode =
  | 'LICENSE_ORDER_CHECKOUT_IN_FLIGHT'
  | 'LICENSE_ORDER_LICENSE_ISSUED';

export interface ServiceRequestSubmissionDeleteBlocker {
  /** The refusal, as the UI translates it. */
  reasonCode: ServiceRequestSubmissionDeleteBlockedReasonCode;
  /** English fallback for logs and for a surface that has no message for the code. */
  reason: string;
}

export interface ServiceRequestExecutionProvider {
  key: string;
  displayName: string;
  executionMode: ServiceRequestExecutionMode;
  validateConfig(config: Record<string, unknown>): ServiceRequestProviderValidationResult;
  execute(context: ServiceRequestExecutionContext): Promise<ServiceRequestExecutionResult>;
  /**
   * For a provider whose side effect recovery must never repeat: says from what was left
   * behind how an interrupted submission ends. `execute` is then not called again.
   */
  settleInterrupted?(context: ServiceRequestRecoveryContext): ServiceRequestInterruptedOutcome;
  /**
   * For a provider that returns `awaiting_payment`: asks how the payment stands, without
   * repeating the side effect. `execute` is never called for such a row.
   */
  checkAwaitingPayment?(
    context: ServiceRequestAwaitingPaymentContext
  ): Promise<ServiceRequestAwaitingPaymentOutcome>;
  /**
   * For a provider that returns `awaiting_payment`: retrieves an active payment link for the
   * existing checkout on demand. Must never create a checkout or mutate state.
   */
  getPaymentLink?(
    context: ServiceRequestAwaitingPaymentContext
  ): Promise<ServiceRequestPaymentLink | null>;
  /**
   * Refuse to destroy one of this provider's submissions. A provider whose execution left
   * state the submission row is the only in-app record of — a payment still to correlate, an
   * issued credential — returns a reason and the delete is refused; the submission can still
   * be cancelled. Returning null (or not implementing this) means the row is safe to remove.
   */
  getSubmissionDeleteBlocker?(
    context: ServiceRequestSubmissionDeleteContext
  ):
    | ServiceRequestSubmissionDeleteBlocker
    | null
    | Promise<ServiceRequestSubmissionDeleteBlocker | null>;
}

export interface ServiceRequestFormBehaviorContext {
  tenant: string;
  requesterUserId: string | null;
  clientId: string;
  contactId?: string | null;
}

export interface ServiceRequestFormBehaviorProvider {
  key: string;
  displayName: string;
  validateConfig(config: Record<string, unknown>): ServiceRequestProviderValidationResult;
  resolveInitialValues?(
    context: ServiceRequestFormBehaviorContext,
    config: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  resolveVisibleFieldKeys?(
    context: ServiceRequestFormBehaviorContext,
    formSchema: Record<string, unknown>,
    values: Record<string, unknown>,
    config: Record<string, unknown>
  ): Promise<string[]>;
}

export interface ServiceRequestVisibilityContext {
  tenant: string;
  requesterUserId: string | null;
  clientId: string;
  contactId?: string | null;
}

export interface ServiceRequestVisibilityProvider {
  key: string;
  displayName: string;
  validateConfig(config: Record<string, unknown>): ServiceRequestProviderValidationResult;
  canAccessDefinition(
    context: ServiceRequestVisibilityContext,
    definition: Pick<ServiceRequestDefinitionShape, 'tenant' | 'metadata' | 'linkedServiceId'>,
    config: Record<string, unknown>
  ): Promise<boolean>;
}

export interface ServiceRequestTemplateDraft {
  metadata: ServiceRequestPortalMetadata;
  linkedServiceId?: string | null;
  formSchema: Record<string, unknown>;
  providers: {
    executionProvider: string;
    executionConfig: Record<string, unknown>;
    formBehaviorProvider: string;
    formBehaviorConfig: Record<string, unknown>;
    visibilityProvider: string;
    visibilityConfig: Record<string, unknown>;
  };
}

export interface ServiceRequestTemplateDefinition {
  id: string;
  name: string;
  description: string;
  buildDraft(): ServiceRequestTemplateDraft;
}

export interface ServiceRequestTemplateProvider {
  key: string;
  displayName: string;
  listTemplates(): ServiceRequestTemplateDefinition[];
}

export interface ServiceRequestAdminExtensionProvider {
  key: string;
  displayName: string;
  getEditorSections?(): string[];
}

export interface ServiceRequestProviderRegistrations {
  executionProviders: ServiceRequestExecutionProvider[];
  formBehaviorProviders: ServiceRequestFormBehaviorProvider[];
  visibilityProviders: ServiceRequestVisibilityProvider[];
  templateProviders: ServiceRequestTemplateProvider[];
  adminExtensionProviders?: ServiceRequestAdminExtensionProvider[];
}
