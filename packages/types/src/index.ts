/**
 * @alga-psa/types
 *
 * Shared TypeScript type definitions for AlgaPSA.
 * This module provides centralized type definitions for use across all modules.
 */

// Asset interface (consumed by the Temporal worker's ninjaone sync; surfaced
// here so it can be imported from @alga-psa/types instead of a server @/ alias).
export type { Asset } from './interfaces/asset.interfaces';
export { EXTENSION_TABLE_BY_ASSET_TYPE } from './lib/assetExtensions';

// Job status/metadata types (surfaced here so vertical packages don't import
// @alga-psa/jobs — see interfaces/job.ts).
export * from './interfaces/job';

// Core type definitions (from shared/types)
// Note: Some types (EmailMessage, EmailProviderConfig) in lib/email.ts are for OUTBOUND email
export * from './lib/attributes';
export * from './lib/projectFieldMask';
export * from './lib/dateOnly';
export * from './lib/general';
export * from './lib/tax';
export * from './lib/temporal';
export * from './lib/invoice-renderer/types';
export * from './lib/invoice-template-ast';
export * from './lib/invoice-print-settings';
export * from './lib/recordLinks';
export * from './lib/warrantyAging';
export * from './lib/taskCommentRedaction';
export * from './lib/labels';
export * from './lib/connectionTypes';
export * from './lib/stagingManifest';
export * from './lib/rmaReturnSlip';
export * from './lib/xeroCsvTaxImport';
export * from './lib/companySync';
export * from './lib/telemetry';
export * from './lib/tenancy';
export * from './lib/userResponse';
export * from './lib/authenticatedUser';
export * from './lib/onboardingWizard';
export * from './lib/knowledgeBase';
export * from './lib/senderActionResult';
export * from './lib/externalSystems';
export * from './lib/paymentSettings';
export * from './search';
export * from './deletion';
export * from './constants/index';

// Outbound email types - exported with explicit naming to avoid conflicts with inbound email interfaces.
export type {
  EmailAttachment as OutboundEmailAttachment,
  EmailAddress,
  EmailMessage as OutboundEmailMessage,
  EmailProviderConfig as OutboundEmailProviderConfig,
  EmailSendResult,
  EmailProviderCapabilities,
  DomainVerificationResult,
  DnsRecord,
  DnsLookupResult,
  TenantEmailSettings,
  OutboundMailClass,
  OutboundEmailSender,
  OutboundEmailRoute,
  IEmailProvider,
  IEmailProviderManager
} from './lib/email';
export { EmailProviderError } from './lib/email';

// Legacy outbound email names for compatibility with @alga-psa/types imports
export type {
  EmailAttachment,
  EmailMessage,
  EmailProviderConfig
} from './lib/email';

export type { InboundTicketDefaults, TicketFieldOptions } from './lib/email';

// Interface definitions (migrated from server/src/interfaces and shared/interfaces).
export * from './interfaces/index';

// Tax interfaces are exported from their source module (not from interfaces/index.ts) to avoid barrel collisions.
export type {
  IClientTaxSettings,
  ITaxComponent,
  ICompositeTaxMapping,
  ITaxRateThreshold,
  ITaxHoliday,
  ITaxCalculationResult,
  ITaxPeriodSegment,
  ITaxPeriodCalculationResult,
  ITaxRegion,
  IClientTaxRateAssociation,
  TaxSource,
  ITenantTaxSettings,
  IClientTaxSourceSettings,
  IExternalTaxImport,
  IExternalTaxImportResult,
  ITaxRate as ITaxRateDetails,
} from './interfaces/tax.interfaces';

// Inbound email types - exported with explicit naming to avoid conflicts with outbound email types above.
export type {
  EmailProviderConfig as InboundEmailProviderConfig,
  EmailMessage as InboundEmailMessage,
  EmailMessageDetails,
  InboundEmailEvent,
  EmailConnectionStatus,
  EmailQueueJob
} from './interfaces/email.interfaces';

// Common utility types
export type { Knex } from 'knex';

/**
 * Generic ID type for database entities
 */
export type EntityId = string;

/**
 * ISO 8601 date string
 */
export type ISODateString = string;

/**
 * Tenant identifier
 */
export type TenantId = string;

/**
 * User identifier
 */
export type UserId = string;

/**
 * Common pagination parameters
 */
export interface PaginationParams {
  page?: number;
  pageSize?: number;
  offset?: number;
  limit?: number;
}

/**
 * Common pagination result
 */
export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Common audit fields for entities
 */
export interface AuditFields {
  created_at: ISODateString;
  updated_at: ISODateString;
  created_by?: UserId;
  updated_by?: UserId;
}

/**
 * Tenant-scoped entity base
 */
export interface TenantScopedEntity extends AuditFields {
  tenant: TenantId;
}

/**
 * Who performed a ticket/comment action. Structurally identical to `WorkflowActor` in
 * `@alga-psa/event-schemas` (kept here because `types` has no dependency on it).
 */
export type WorkflowActor =
  | { actorType: 'USER'; actorUserId: string }
  | { actorType: 'CONTACT'; actorContactId: string }
  | { actorType: 'SYSTEM' }
  | { actorType: 'COLLABORATOR'; actorReference: WorkflowCollaborationActorReference };

/** A co-managed collaborator from another tenant. Structurally identical to
 * `CollaborationActorReference` in `@alga-psa/event-schemas`. */
export type WorkflowCollaborationActorReference = {
  ownerTenantId: string;
  referenceId: string;
  tenantId: string;
  userId: string;
  displayName: string;
  organizationName: string;
};

/**
 * Interface for event publishing using dependency injection pattern
 * This allows different contexts (server actions, workflows) to provide their own event publishers
 *
 * Actor contract for publishTicketCreated/Updated/Closed and publishCommentCreated:
 * `userId` is a real user id or undefined. It must never be a substitute (ticket id,
 * tenant id, ...). When no user acted, omit it; the payload then carries no `userId`
 * and states the actor through `actorType` / `actorContactId`. Pass `actor` when the
 * actor is known to be a contact (or otherwise not derivable from `userId`); when absent,
 * implementations derive it with `resolveTicketEventActor({ userId })`.
 * `publishTicketAssigned.userId` is the assignee, not the actor, and stays required.
 */
export interface IEventPublisher {
  publishTicketCreated(data: {
    tenantId: string;
    ticketId: string;
    userId?: string;
    actor?: WorkflowActor;
    metadata?: Record<string, any>;
  }): Promise<void>;

  publishTicketUpdated(data: {
    tenantId: string;
    ticketId: string;
    userId?: string;
    actor?: WorkflowActor;
    changes: Record<string, any>;
    metadata?: Record<string, any>;
  }): Promise<void>;

  publishTicketClosed(data: {
    tenantId: string;
    ticketId: string;
    userId?: string;
    actor?: WorkflowActor;
    metadata?: Record<string, any>;
  }): Promise<void>;

  publishCommentCreated(data: {
    tenantId: string;
    ticketId: string;
    commentId: string;
    userId?: string;
    actor?: WorkflowActor;
    metadata?: Record<string, any>;
  }): Promise<void>;

  /**
   * Optional: record a ticket.response_state_changed event. Implemented by the
   * durable inbound-email outbox publisher, which writes an outbox row inside
   * the commit transaction. Publishers without it use the after-commit default.
   */
  publishResponseStateChanged?(
    payload: {
      tenantId: string;
      occurredAt: string;
      ticketId: string;
      userId: string | null;
      previousResponseState: string | null;
      newResponseState: string | null;
      previousState: string | null;
      newState: string | null;
      trigger: 'comment' | 'manual' | 'close';
    },
    options?: { eventKey?: string }
  ): Promise<void>;

  publishTicketAssigned(data: {
    tenantId: string;
    ticketId: string;
    userId: string;
    assignedByUserId?: string;
  }): Promise<void>;
}

export * from './lib/userResponse';
