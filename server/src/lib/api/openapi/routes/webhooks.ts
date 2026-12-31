import type { ZodTypeAny } from 'zod';
import { WRITE_ORIGIN_KINDS } from '@alga-psa/db/writeOrigin';
import { EXTERNAL_ENTITY_LINK_ENTITY_TYPES, EXTERNAL_LINK_RELATIONSHIPS } from '@alga-psa/types';
import { WEBHOOK_EVENT_NAMES, webhookEventsForEntity } from '../../../webhooks/eventRegistry';
import {
  EVENT_FILTER_DESCRIPTIONS,
  EVENT_FILTER_OPERATORS,
} from '../../../webhooks/eventFilter';
import { WEBHOOK_PAYLOAD_ENTITIES, WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY } from '../../../webhooks/payloadFields';
import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import type { ApiResponseSpec } from '../types';

export function registerWebhookRoutes(registry: ApiOpenApiRegistry) {
  const tag = 'Webhooks';
  const payloadFieldDescription = Object.entries(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY)
    .map(([entity, fields]) => `${entity}: ${fields.join(', ')}`)
    .join('; ');
  const payloadFieldsByEntityShape: Record<string, ZodTypeAny> = {};
  for (const [entity, fields] of Object.entries(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY)) {
    const [firstField, ...otherFields] = fields;
    payloadFieldsByEntityShape[entity] = firstField
      ? zOpenApi
          .array(zOpenApi.enum([firstField, ...otherFields] as [string, ...string[]]))
          .nullable()
          .optional()
      : zOpenApi.array(zOpenApi.string()).nullable().optional();
  }

  // ---------------------------------------------------------------------------
  // Path / query parameters
  // ---------------------------------------------------------------------------

  const WebhookIdParam = registry.registerSchema(
    'WebhookIdParamV1',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Webhook UUID from webhooks.webhook_id.'),
    }),
  );

  const WebhookDeliveryParams = registry.registerSchema(
    'WebhookDeliveryParamsV1',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Webhook UUID from webhooks.webhook_id.'),
      delivery_id: zOpenApi
        .string()
        .uuid()
        .describe('Delivery UUID from webhook_deliveries.delivery_id (URL-derived).'),
    }),
  );

  const WebhookListQuery = registry.registerSchema(
    'WebhookListQueryV1',
    zOpenApi.object({
      page: zOpenApi.string().optional(),
      limit: zOpenApi.string().optional(),
      sort: zOpenApi.string().optional(),
      order: zOpenApi.enum(['asc', 'desc']).optional(),
      name: zOpenApi.string().optional(),
      url: zOpenApi.string().optional(),
      event_type: zOpenApi.string().optional(),
      is_active: zOpenApi.enum(['true', 'false']).optional(),
      is_test_mode: zOpenApi.enum(['true', 'false']).optional(),
      payload_format: zOpenApi.enum(['json', 'xml', 'form_data', 'custom']).optional(),
      has_failures: zOpenApi.enum(['true', 'false']).optional(),
      last_delivery_from: zOpenApi.string().optional(),
      last_delivery_to: zOpenApi.string().optional(),
      delivery_rate_min: zOpenApi.string().optional(),
      delivery_rate_max: zOpenApi.string().optional(),
      owner_kind: zOpenApi
        .enum(['tenant', 'mcp', 'mcp_user', 'mcp_agent', 'mcp_api_key', 'all'])
        .optional()
        .describe('Whose webhooks to list. Defaults to tenant; mcp is every MCP event subscription.'),
      owner_user_id: zOpenApi
        .string()
        .uuid()
        .optional()
        .describe('Only MCP event subscriptions of this user. Implies owner_kind=mcp when that is omitted.'),
      query: zOpenApi.string().optional(),
    }),
  );

  const WebhookAnalyticsQuery = registry.registerSchema(
    'WebhookAnalyticsQueryV1',
    zOpenApi.object({
      webhook_id: zOpenApi.string().guid().optional(),
      date_from: zOpenApi.string().datetime().optional(),
      date_to: zOpenApi.string().datetime().optional(),
      owner_kind: zOpenApi
        .enum(['tenant', 'mcp', 'all'])
        .optional()
        .describe('Whose deliveries to count. Defaults to tenant, which leaves out MCP event subscriptions. Ignored with webhook_id.'),
    }),
  );

  const WebhookDeliveryQuery = registry.registerSchema(
    'WebhookDeliveryQueryV1',
    zOpenApi.object({
      page: zOpenApi.string().optional(),
      limit: zOpenApi.string().optional(),
      status: zOpenApi
        .enum(['pending', 'delivered', 'failed', 'retrying', 'abandoned', 'rejected', 'skipped_access', 'wait_expired'])
        .optional(),
      from_date: zOpenApi.string().datetime().optional(),
      to_date: zOpenApi.string().datetime().optional(),
    }),
  );

  // ---------------------------------------------------------------------------
  // Reusable enums (registered so refs survive serialization)
  // ---------------------------------------------------------------------------

  const TicketWebhookEvent = registry.registerSchema(
    'TicketWebhookEventV1',
    zOpenApi
      .enum(
        webhookEventsForEntity('ticket').map((e) => e.name) as unknown as [string, ...string[]],
      )
      .describe('Ticket-domain webhook events emitted by the eventBus subscriber.'),
  );

  const WebhookEventType = registry.registerSchema(
    'WebhookEventTypeV1',
    zOpenApi
      .enum(WEBHOOK_EVENT_NAMES as unknown as [string, ...string[]])
      .describe(
        'Public webhook event name from the single event registry (ticket.*, project.*, client.*, contact.*, client_location.*, quote.*, asset.*, checkout.*). ' +
          'Webhooks created earlier may still store retired names (time.entry.*, invoice.*, unregistered asset.*, system.*, workflow.*, custom.event); ' +
          'those are returned as stored, never deliver, and are rejected when newly added.',
      ),
  );

  // ---------------------------------------------------------------------------
  // Request bodies
  // ---------------------------------------------------------------------------

  const PayloadFieldsByEntity = zOpenApi
    .object(payloadFieldsByEntityShape)
    .nullable()
    .describe(
      `Per-entity payload allowlist. null/{} = full payload everywhere. { ticket: null } = full ticket payload. { ticket: [] } = required-only. { ticket: [a,b] } = explicit allowlist plus required keys. Unknown entities and fields are rejected by WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY in lib/webhooks/payloadFields. Supported fields: ${payloadFieldDescription}.`,
    );

  const EventFilterCondition = registry.registerSchema(
    'WebhookEventFilterConditionV1',
    zOpenApi.object({
      field: zOpenApi.string().min(1).describe(EVENT_FILTER_DESCRIPTIONS.conditionField),
      operator: zOpenApi
        .enum(EVENT_FILTER_OPERATORS as unknown as [string, ...string[]])
        .describe(EVENT_FILTER_DESCRIPTIONS.conditionOperator),
      value: zOpenApi.unknown().describe(EVENT_FILTER_DESCRIPTIONS.conditionValue),
    }),
  );

  const EventFilter = registry.registerSchema(
    'WebhookEventFilterV1',
    zOpenApi
      .object({
        entity_types: zOpenApi
          .array(zOpenApi.enum(WEBHOOK_PAYLOAD_ENTITIES as unknown as [string, ...string[]]))
          .optional()
          .describe(EVENT_FILTER_DESCRIPTIONS.entityTypes),
        entity_ids: zOpenApi
          .array(zOpenApi.string().guid())
          .optional()
          .describe(EVENT_FILTER_DESCRIPTIONS.entityIds),
        conditions: zOpenApi
          .array(EventFilterCondition)
          .optional()
          .describe(EVENT_FILTER_DESCRIPTIONS.conditions),
        tags: zOpenApi
          .array(zOpenApi.string().min(1))
          .optional()
          .describe(EVENT_FILTER_DESCRIPTIONS.tags),
      })
      .describe(EVENT_FILTER_DESCRIPTIONS.filter),
  );

  const CreateWebhookBody = registry.registerSchema(
    'CreateWebhookBodyV1',
    zOpenApi.object({
      name: zOpenApi.string().min(1),
      description: zOpenApi.string().optional(),
      url: zOpenApi.string().url(),
      method: zOpenApi.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
      event_types: zOpenApi.array(WebhookEventType).min(1),
      security: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
      payload_format: zOpenApi.enum(['json', 'xml', 'form_data', 'custom']).optional(),
      content_type: zOpenApi.string().optional(),
      custom_headers: zOpenApi.record(zOpenApi.string(), zOpenApi.string()).optional(),
      event_filter: EventFilter.optional(),
      payload_fields: PayloadFieldsByEntity.optional(),
      payload_transformation: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
      retry_config: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
      is_active: zOpenApi.boolean().optional(),
      is_test_mode: zOpenApi.boolean().optional(),
      verify_ssl: zOpenApi.boolean().optional(),
      secret_token: zOpenApi.string().optional(),
      rate_limit: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
      metadata: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
      tags: zOpenApi.array(zOpenApi.string()).optional(),
    }),
  );

  const WebhookTestBody = registry.registerSchema(
    'WebhookTestBodyV1',
    zOpenApi.object({
      webhook_id: zOpenApi.string().guid().optional(),
      test_event_type: WebhookEventType,
      test_payload: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
      override_url: zOpenApi.string().url().optional(),
    }),
  );

  const WebhookTemplateBody = registry.registerSchema(
    'WebhookTemplateBodyV1',
    zOpenApi.object({
      name: zOpenApi.string(),
      description: zOpenApi.string().optional(),
      category: zOpenApi.string(),
      default_config: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()),
      required_fields: zOpenApi.array(zOpenApi.string()).optional(),
      supported_events: zOpenApi.array(WebhookEventType).optional(),
      is_system_template: zOpenApi.boolean().optional(),
    }),
  );

  const WebhookTemplateCreateBody = registry.registerSchema(
    'WebhookTemplateCreateBodyV1',
    zOpenApi.object({
      name: zOpenApi.string().min(1),
      url: zOpenApi.string().url(),
      custom_config: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const WebhookRetryFailedBody = registry.registerSchema(
    'WebhookRetryFailedBodyV1',
    zOpenApi
      .object({
        since: zOpenApi
          .string()
          .datetime()
          .optional()
          .describe('Only consider deliveries whose attempted_at is at or after this timestamp.'),
        limit: zOpenApi
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe('Maximum number of candidate delivery rows to re-queue. Defaults to 500.'),
      })
      .describe('All fields optional; an empty body retries the newest 500 candidates.'),
  );

  const WebhookSignatureBody = registry.registerSchema(
    'WebhookSignatureBodyV1',
    zOpenApi
      .object({
        algorithm: zOpenApi
          .enum(['sha1', 'sha256', 'sha512'])
          .describe('Only sha256 is currently honored; other values yield valid=false.'),
        signature: zOpenApi
          .string()
          .describe(
            'Either the raw v1 signature, or the canonical "t=<unix>,v1=<sig>" header value. When raw and a timestamp is supplied, the controller assembles the canonical form before verifying.',
          ),
        timestamp: zOpenApi
          .number()
          .optional()
          .describe('Unix-seconds timestamp paired with a raw v1 signature.'),
        body: zOpenApi.string().describe('Exact request body bytes to verify against.'),
        webhook_id: zOpenApi
          .string()
          .uuid()
          .optional()
          .describe('Resolves the signing secret from webhooks.signing_secret_vault_path.'),
        secret_vault_path: zOpenApi
          .string()
          .optional()
          .describe(
            'Vault key (basename of secret_vault_path) used when no webhook_id is supplied. webhook_id or secret_vault_path is required.',
          ),
      })
      .describe('Verification request: webhook_id OR secret_vault_path is required.'),
  );

  // ---------------------------------------------------------------------------
  // Concrete response schemas
  // ---------------------------------------------------------------------------

  const ApiError = registry.registerSchema(
    'WebhookApiErrorV1',
    zOpenApi.object({
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
    }),
  );

  const WebhookRecord = registry.registerSchema(
    'WebhookRecordV1',
    zOpenApi.object({
      webhook_id: zOpenApi.string().guid(),
      tenant: zOpenApi.string().guid(),
      name: zOpenApi.string(),
      description: zOpenApi.string().nullable(),
      url: zOpenApi.string(),
      method: zOpenApi.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
      event_types: zOpenApi.array(zOpenApi.string()).describe('Event names as stored; may include retired legacy names (inert).'),
      security: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).nullable().optional(),
      payload_format: zOpenApi.enum(['json', 'xml', 'form_data', 'custom']).optional(),
      content_type: zOpenApi.string().optional(),
      custom_headers: zOpenApi.record(zOpenApi.string(), zOpenApi.string()).nullable(),
      event_filter: EventFilter.nullable().optional(),
      payload_fields: PayloadFieldsByEntity.optional(),
      payload_transformation: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).nullable().optional(),
      retry_config: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).nullable().optional(),
      is_active: zOpenApi.boolean(),
      is_test_mode: zOpenApi.boolean().optional(),
      verify_ssl: zOpenApi.boolean(),
      total_deliveries: zOpenApi.number().int(),
      successful_deliveries: zOpenApi.number().int(),
      failed_deliveries: zOpenApi.number().int(),
      last_delivery_at: zOpenApi.string().datetime().nullable().optional(),
      last_success_at: zOpenApi.string().datetime().nullable().optional(),
      last_failure_at: zOpenApi.string().datetime().nullable().optional(),
      auto_disabled_at: zOpenApi.string().datetime().nullable().optional(),
      owner_kind: zOpenApi
        .enum(['tenant', 'mcp_user', 'mcp_agent', 'mcp_api_key'])
        .describe('Read-only. Anything but tenant is an MCP event subscription, which can only be paused, resumed or deleted.'),
      owner_user_id: zOpenApi.string().guid().nullable().describe('Read-only. User behind an MCP event subscription.'),
      expires_at: zOpenApi.string().datetime().nullable().describe('Read-only. When an MCP event subscription ends unless its client renews it.'),
      delivery_profile: zOpenApi.enum(['alga', 'mcp_events']).describe('Read-only. Wire format of the deliveries.'),
      created_at: zOpenApi.string().datetime(),
      updated_at: zOpenApi.string().datetime(),
      tags: zOpenApi.array(zOpenApi.string()).optional(),
    }),
  );

  const WebhookDeliveryRecord = registry.registerSchema(
    'WebhookDeliveryRecordV1',
    zOpenApi.object({
      tenant: zOpenApi.string().guid(),
      delivery_id: zOpenApi.string().guid(),
      webhook_id: zOpenApi.string().guid(),
      event_id: zOpenApi.string(),
      event_type: zOpenApi.string(),
      request_headers: zOpenApi.record(zOpenApi.string(), zOpenApi.string()).nullable(),
      request_body: zOpenApi.unknown().optional().nullable(),
      response_status_code: zOpenApi.number().int().nullable(),
      response_headers: zOpenApi.record(zOpenApi.string(), zOpenApi.string()).nullable(),
      response_body: zOpenApi.string().nullable(),
      status: zOpenApi.enum(['pending', 'delivered', 'failed', 'retrying', 'abandoned', 'rejected', 'skipped_access', 'wait_expired']),
      attempt_number: zOpenApi.number().int(),
      duration_ms: zOpenApi.number().int().nullable(),
      error_message: zOpenApi.string().nullable(),
      next_retry_at: zOpenApi.string().datetime().nullable(),
      is_test: zOpenApi.boolean(),
      attempted_at: zOpenApi.string().datetime(),
      completed_at: zOpenApi.string().datetime().nullable(),
    }),
  );

  const WebhookHealth = registry.registerSchema(
    'WebhookHealthV1',
    zOpenApi.object({
      webhook_id: zOpenApi.string().guid(),
      status: zOpenApi.enum(['healthy', 'failing', 'disabled']),
      is_active: zOpenApi.boolean(),
      auto_disabled_at: zOpenApi.string().datetime().nullable(),
      total_deliveries: zOpenApi.number().int(),
      successful_deliveries: zOpenApi.number().int(),
      failed_deliveries: zOpenApi.number().int(),
      success_rate: zOpenApi
        .number()
        .describe('Fraction in [0,1]; 1 when there are no deliveries yet.'),
      last_delivery_at: zOpenApi.string().datetime().nullable(),
      last_success_at: zOpenApi.string().datetime().nullable(),
      last_failure_at: zOpenApi.string().datetime().nullable(),
      checked_at: zOpenApi.string().datetime(),
    }),
  );

  const WebhookTestResult = registry.registerSchema(
    'WebhookTestResultV1',
    zOpenApi.object({
      test_id: zOpenApi.string().guid().describe('event_id stamped on the test envelope.'),
      delivery_id: zOpenApi.string().guid(),
      success: zOpenApi.boolean(),
      status_code: zOpenApi.number().int().nullable().optional(),
      response_time_ms: zOpenApi.number().int().nullable().optional(),
      response_body: zOpenApi.string().nullable().optional(),
      error_message: zOpenApi.string().nullable().optional(),
      tested_at: zOpenApi.string().datetime(),
    }),
  );

  const WebhookSecretRotation = registry.registerSchema(
    'WebhookSecretRotationV1',
    zOpenApi.object({
      webhook_id: zOpenApi.string().guid(),
      signing_secret: zOpenApi
        .string()
        .describe('32-byte base64url secret; only returned at rotation time.'),
    }),
  );

  const WebhookDeliveryRetryQueued = registry.registerSchema(
    'WebhookDeliveryRetryQueuedV1',
    zOpenApi.object({
      queued: zOpenApi.literal(true),
      webhook_id: zOpenApi.string().guid(),
      delivery_id: zOpenApi.string().guid(),
      event_id: zOpenApi.string().guid().describe('event_id of the re-queued envelope.'),
    }),
  );

  const WebhookRetryFailedResult = registry.registerSchema(
    'WebhookRetryFailedResultV1',
    zOpenApi.object({
      queued: zOpenApi.number().int().describe('Deliveries handed to the delivery queue.'),
      skipped: zOpenApi
        .number()
        .int()
        .describe('Candidate rows not re-queued: repeat attempts of an already queued event, or an unusable stored envelope.'),
      total_candidates: zOpenApi
        .number()
        .int()
        .describe('All failed, abandoned or wait_expired non-test deliveries matching the filter, before the limit.'),
      truncated: zOpenApi.boolean().describe('True when total_candidates exceeded the limit.'),
    }),
  );

  const WebhookSubscriptionsResponse = registry.registerSchema(
    'WebhookSubscriptionsResponseV1',
    zOpenApi.object({
      webhook_id: zOpenApi.string().guid(),
      event_types: zOpenApi.array(zOpenApi.string()).describe('Event names as stored; may include retired legacy names (inert).'),
    }),
  );

  const WebhookSignatureValidation = registry.registerSchema(
    'WebhookSignatureValidationV1',
    zOpenApi.object({
      valid: zOpenApi.boolean(),
    }),
  );

  const WebhookEventList = registry.registerSchema(
    'WebhookEventListV1',
    zOpenApi.array(WebhookEventType),
  );

  const WebhookAnalyticsResponse = registry.registerSchema(
    'WebhookAnalyticsResponseV1',
    zOpenApi.object({
      webhook_id: zOpenApi.string().guid().optional(),
      date_from: zOpenApi.string().datetime(),
      date_to: zOpenApi.string().datetime(),
      metrics: zOpenApi.object({
        total_deliveries: zOpenApi.number().int(),
        successful_deliveries: zOpenApi.number().int(),
        failed_deliveries: zOpenApi.number().int(),
        success_rate: zOpenApi.number(),
        average_response_time: zOpenApi.number(),
        deliveries_by_status: zOpenApi.record(zOpenApi.string(), zOpenApi.number().int()),
        deliveries_by_event_type: zOpenApi.record(zOpenApi.string(), zOpenApi.number().int()),
        deliveries_timeline: zOpenApi.array(
          zOpenApi.object({
            date: zOpenApi.string(),
            successful: zOpenApi.number().int(),
            failed: zOpenApi.number().int(),
          }),
        ),
        response_time_percentiles: zOpenApi
          .object({
            p50: zOpenApi.number(),
            p90: zOpenApi.number(),
            p95: zOpenApi.number(),
            p99: zOpenApi.number(),
          })
          .optional(),
      }),
    }),
  );

  const WebhookTemplateRecord = registry.registerSchema(
    'WebhookTemplateRecordV1',
    zOpenApi.object({
      template_id: zOpenApi.string().guid(),
      name: zOpenApi.string(),
      description: zOpenApi.string().optional(),
      category: zOpenApi.string(),
      default_config: zOpenApi.object({
        url_template: zOpenApi.string().optional(),
        method: zOpenApi.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
        headers: zOpenApi.record(zOpenApi.string(), zOpenApi.string()).optional(),
        payload_template: zOpenApi.string(),
        security_type: zOpenApi
          .enum(['none', 'basic_auth', 'bearer_token', 'api_key', 'hmac_signature', 'oauth2'])
          .optional(),
      }),
      required_fields: zOpenApi.array(zOpenApi.string()).optional(),
      supported_events: zOpenApi.array(WebhookEventType).optional(),
      is_system_template: zOpenApi.boolean().optional(),
      created_at: zOpenApi.string().datetime(),
      updated_at: zOpenApi.string().datetime(),
      tenant: zOpenApi.string().guid().nullable().optional(),
    }),
  );

  // Generic envelopes (still used for endpoints whose payload is a list/object
  // we do not need to lock down — e.g. listTemplates, useTemplate result).
  function successOf(schema: ReturnType<typeof zOpenApi.object> | unknown) {
    return zOpenApi.object({
      data: schema as never,
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    });
  }

  function paginatedOf(itemSchema: unknown) {
    return zOpenApi.object({
      data: zOpenApi.array(itemSchema as never),
      pagination: zOpenApi.object({
        page: zOpenApi.number().int(),
        limit: zOpenApi.number().int(),
        total: zOpenApi.number().int(),
        totalPages: zOpenApi.number().int(),
        hasNext: zOpenApi.boolean(),
        hasPrev: zOpenApi.boolean(),
      }),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    });
  }

  const WebhookListResponse = registry.registerSchema(
    'WebhookListResponseV1',
    paginatedOf(WebhookRecord),
  );
  const WebhookDeliveryListResponse = registry.registerSchema(
    'WebhookDeliveryListResponseV1',
    paginatedOf(WebhookDeliveryRecord),
  );
  const WebhookEnvelope = registry.registerSchema(
    'WebhookEnvelopeV1',
    successOf(WebhookRecord),
  );
  const WebhookDeliveryEnvelope = registry.registerSchema(
    'WebhookDeliveryEnvelopeV1',
    successOf(WebhookDeliveryRecord),
  );
  const WebhookDeliveryRetryQueuedEnvelope = registry.registerSchema(
    'WebhookDeliveryRetryQueuedEnvelopeV1',
    successOf(WebhookDeliveryRetryQueued),
  );
  const WebhookRetryFailedEnvelope = registry.registerSchema(
    'WebhookRetryFailedEnvelopeV1',
    successOf(WebhookRetryFailedResult),
  );
  const WebhookHealthEnvelope = registry.registerSchema(
    'WebhookHealthEnvelopeV1',
    successOf(WebhookHealth),
  );
  const WebhookTestResultEnvelope = registry.registerSchema(
    'WebhookTestResultEnvelopeV1',
    successOf(WebhookTestResult),
  );
  const WebhookSecretRotationEnvelope = registry.registerSchema(
    'WebhookSecretRotationEnvelopeV1',
    successOf(WebhookSecretRotation),
  );
  const WebhookSubscriptionsEnvelope = registry.registerSchema(
    'WebhookSubscriptionsEnvelopeV1',
    successOf(WebhookSubscriptionsResponse),
  );
  const WebhookSignatureValidationEnvelope = registry.registerSchema(
    'WebhookSignatureValidationEnvelopeV1',
    successOf(WebhookSignatureValidation),
  );
  const WebhookEventListEnvelope = registry.registerSchema(
    'WebhookEventListEnvelopeV1',
    successOf(WebhookEventList),
  );
  const WebhookAnalyticsEnvelope = registry.registerSchema(
    'WebhookAnalyticsEnvelopeV1',
    successOf(WebhookAnalyticsResponse),
  );
  const WebhookTemplateListEnvelope = registry.registerSchema(
    'WebhookTemplateListEnvelopeV1',
    successOf(zOpenApi.array(WebhookTemplateRecord)),
  );
  const WebhookTemplateEnvelope = registry.registerSchema(
    'WebhookTemplateEnvelopeV1',
    successOf(WebhookTemplateRecord),
  );

  // ---------------------------------------------------------------------------
  // Outbound delivery (OpenAPI 3.1 `webhooks:` block) — declares what
  // *consumers* receive at their URL, not what the management API consumes.
  // ---------------------------------------------------------------------------

  const TicketChangeEntry = registry.registerSchema(
    'TicketWebhookChangeEntryV1',
    zOpenApi.object({
      previous: zOpenApi.unknown().optional().nullable(),
      new: zOpenApi.unknown().optional().nullable(),
    }),
  );

  const TicketCommentBlock = registry.registerSchema(
    'TicketWebhookCommentBlockV1',
    zOpenApi.object({
      text: zOpenApi.string(),
      author: zOpenApi.string().nullable(),
      timestamp: zOpenApi.string().datetime(),
      is_internal: zOpenApi.boolean(),
      author_type: zOpenApi
        .enum(['internal', 'client', 'unknown'])
        .optional()
        .describe('Who wrote the comment: MSP staff (`internal`), a client/contact (`client`), or unknown.'),
      contact_id: zOpenApi.string().guid().optional().describe('Present when a contact wrote the comment.'),
      contact_name: zOpenApi.string().optional().describe('Present when a contact wrote the comment.'),
    }),
  );

  const TicketCommentsEntry = registry.registerSchema(
    'TicketWebhookCommentsEntryV1',
    zOpenApi.object({
      comment_id: zOpenApi.string().guid(),
      text: zOpenApi.string(),
      author: zOpenApi.string().nullable(),
      is_internal: zOpenApi.boolean(),
      is_resolution: zOpenApi.boolean(),
      author_type: zOpenApi.enum(['internal', 'client', 'unknown']).optional(),
      contact_id: zOpenApi.string().guid().optional().describe('Present when a contact wrote the comment.'),
      contact_name: zOpenApi.string().optional().describe('Present when a contact wrote the comment.'),
      created_at: zOpenApi.string().datetime(),
      updated_at: zOpenApi.string().datetime().nullable(),
    }),
  );

  const WebhookExternalLinkBlock = registry.registerSchema(
    'WebhookExternalLinkBlockV1',
    zOpenApi.object({
      link_id: zOpenApi.string().guid(),
      entity_type: zOpenApi.enum(EXTERNAL_ENTITY_LINK_ENTITY_TYPES).describe('What the link is on.'),
      entity_id: zOpenApi.string().guid(),
      system: zOpenApi.string().describe('System key, for example `jira`, `github` or `custom:<slug>`.'),
      external_id: zOpenApi.string().describe('ID of the record in the external system.'),
      external_parent_id: zOpenApi.string().nullable(),
      realm: zOpenApi.string().nullable().describe('Site the external record belongs to; part of its identity.'),
      url: zOpenApi.string().nullable().describe('Address of the external record, when known.'),
      title: zOpenApi.string().nullable(),
      relationship: zOpenApi.enum(EXTERNAL_LINK_RELATIONSHIPS),
      external_status: zOpenApi.string().nullable().describe('Status last reported by the external system.'),
      external_updated_at: zOpenApi.string().datetime().nullable(),
    }),
  );

  // Full ticket payload superset; per-event events use this with documented
  // additions/restrictions noted in their description.
  const TicketWebhookData = registry.registerSchema(
    'TicketWebhookDataV1',
    zOpenApi.object({
      ticket_id: zOpenApi.string().guid().describe('Always present; the correlation key.'),
      ticket_number: zOpenApi.string().nullable().optional(),
      title: zOpenApi.string().nullable().optional(),
      url: zOpenApi.string().url().optional(),
      status_id: zOpenApi.string().guid().nullable().optional(),
      status_name: zOpenApi.string().nullable().optional(),
      is_closed: zOpenApi.boolean().optional(),
      response_state: zOpenApi
        .enum(['awaiting_client', 'awaiting_internal'])
        .nullable()
        .optional()
        .describe('Current response state of the ticket. On ticket.response_state_changed it equals new_response_state.'),
      previous_status_id: zOpenApi
        .string()
        .uuid()
        .nullable()
        .optional()
        .describe('Only populated on ticket.status_changed and ticket.reopened.'),
      previous_status_name: zOpenApi
        .string()
        .nullable()
        .optional()
        .describe('Only populated on ticket.status_changed and ticket.reopened.'),
      previous_response_state: zOpenApi
        .enum(['awaiting_client', 'awaiting_internal'])
        .nullable()
        .optional()
        .describe('Only populated on ticket.response_state_changed. null when there was no prior state.'),
      new_response_state: zOpenApi
        .enum(['awaiting_client', 'awaiting_internal'])
        .nullable()
        .optional()
        .describe('Only populated on ticket.response_state_changed. null when the state was cleared (e.g. ticket closed).'),
      priority_id: zOpenApi.string().guid().nullable().optional(),
      priority_name: zOpenApi.string().nullable().optional(),
      previous_priority_id: zOpenApi
        .string()
        .guid()
        .nullable()
        .optional()
        .describe('Only populated on ticket.priority_changed.'),
      previous_priority_name: zOpenApi
        .string()
        .nullable()
        .optional()
        .describe('Only populated on ticket.priority_changed.'),
      new_priority_id: zOpenApi
        .string()
        .guid()
        .nullable()
        .optional()
        .describe('Only populated on ticket.priority_changed.'),
      new_priority_name: zOpenApi
        .string()
        .nullable()
        .optional()
        .describe('Only populated on ticket.priority_changed.'),
      client_id: zOpenApi.string().guid().nullable().optional(),
      client_name: zOpenApi.string().nullable().optional(),
      contact_name_id: zOpenApi.string().guid().nullable().optional(),
      contact_name: zOpenApi.string().nullable().optional(),
      contact_email: zOpenApi.string().nullable().optional(),
      assigned_to: zOpenApi.string().guid().nullable().optional(),
      assigned_to_name: zOpenApi.string().nullable().optional(),
      previous_assigned_to: zOpenApi
        .string()
        .guid()
        .nullable()
        .optional()
        .describe('Only populated on ticket.unassigned. The user who was removed.'),
      previous_assigned_to_name: zOpenApi
        .string()
        .nullable()
        .optional()
        .describe('Only populated on ticket.unassigned.'),
      assigned_team_id: zOpenApi.string().guid().nullable().optional(),
      sla_policy_id: zOpenApi
        .string()
        .guid()
        .nullable()
        .optional()
        .describe('Only populated on ticket.sla_stage_breached.'),
      sla_policy_name: zOpenApi
        .string()
        .nullable()
        .optional()
        .describe('Only populated on ticket.sla_stage_breached.'),
      sla_stage: zOpenApi
        .enum(['response', 'resolution', 'custom'])
        .nullable()
        .optional()
        .describe('Only populated on ticket.sla_stage_breached. Currently always resolution.'),
      sla_target_at: zOpenApi
        .string()
        .datetime()
        .nullable()
        .optional()
        .describe('Only populated on ticket.sla_stage_breached. The deadline that was missed.'),
      sla_breached_at: zOpenApi
        .string()
        .datetime()
        .nullable()
        .optional()
        .describe('Only populated on ticket.sla_stage_breached. When the ticket was closed.'),
      sla_overdue_seconds: zOpenApi
        .number()
        .int()
        .nullable()
        .optional()
        .describe('Only populated on ticket.sla_stage_breached. Seconds between the deadline and the close.'),
      board_id: zOpenApi.string().guid().nullable().optional(),
      board_name: zOpenApi.string().nullable().optional(),
      category_id: zOpenApi.string().guid().nullable().optional(),
      subcategory_id: zOpenApi.string().guid().nullable().optional(),
      entered_at: zOpenApi.string().datetime().nullable().optional(),
      updated_at: zOpenApi.string().datetime().nullable().optional(),
      closed_at: zOpenApi.string().datetime().nullable().optional(),
      due_date: zOpenApi.string().nullable().optional(),
      ticket_origin: zOpenApi.string().nullable().optional(),
      source: zOpenApi.string().nullable().optional(),
      origin: zOpenApi
        .object({
          kind: zOpenApi.enum(WRITE_ORIGIN_KINDS),
          id: zOpenApi
            .string()
            .optional()
            .describe('The API key, service principal, workflow, inbound webhook or email provider, where one applies.'),
        })
        .nullable()
        .describe('Which door this change came through; null when unknown. Always present, whatever payload_fields or payload_mode says.'),
      tags: zOpenApi.array(zOpenApi.string()).optional(),
      changes: zOpenApi
        .record(zOpenApi.string(), TicketChangeEntry)
        .optional()
        .describe('Field-level diff. Only on ticket.updated.'),
      comment: TicketCommentBlock.optional().describe(
        'Newly-added comment. Only on ticket.comment.added. Attachments are never included.',
      ),
      comments: zOpenApi
        .array(TicketCommentsEntry)
        .optional()
        .describe(
          'Full comment thread, oldest first. Only included when the webhook subscription opted into the `comments` field.',
        ),
      external_link: WebhookExternalLinkBlock.optional().describe('Only on ticket.external_link.*.'),
    }),
  );

  function envelopeFor(eventValue: string, dataSchema: ReturnType<typeof zOpenApi.object>) {
    return zOpenApi.object({
      event_id: zOpenApi.string().guid(),
      event_type: zOpenApi.literal(eventValue),
      occurred_at: zOpenApi.string().datetime(),
      tenant_id: zOpenApi.string().guid(),
      data: dataSchema,
    });
  }

  const WebhookOutboundHeaders = registry.registerSchema(
    'WebhookOutboundHeadersV1',
    zOpenApi.object({
      'x-alga-signature': zOpenApi
        .string()
        .describe('`t=<unix-seconds>,v1=<hex-hmac-sha256>` over `${timestamp}.${raw_body}`.'),
      'x-alga-webhook-id': zOpenApi.string().guid(),
      'x-alga-event-id': zOpenApi.string().guid(),
      'x-alga-event-type': WebhookEventType,
      'x-alga-delivery-id': zOpenApi.string().guid(),
      'x-alga-delivery-attempt': zOpenApi.string().describe('Stringified attempt count, starts at 1.'),
    }),
  );

  const TicketCreatedEnvelope = registry.registerSchema(
    'TicketCreatedDeliveryV1',
    envelopeFor('ticket.created', TicketWebhookData),
  );
  const TicketUpdatedEnvelope = registry.registerSchema(
    'TicketUpdatedDeliveryV1',
    envelopeFor('ticket.updated', TicketWebhookData),
  );
  const TicketStatusChangedEnvelope = registry.registerSchema(
    'TicketStatusChangedDeliveryV1',
    envelopeFor('ticket.status_changed', TicketWebhookData),
  );
  const TicketAssignedEnvelope = registry.registerSchema(
    'TicketAssignedDeliveryV1',
    envelopeFor('ticket.assigned', TicketWebhookData),
  );
  const TicketClosedEnvelope = registry.registerSchema(
    'TicketClosedDeliveryV1',
    envelopeFor('ticket.closed', TicketWebhookData),
  );
  const TicketCommentAddedEnvelope = registry.registerSchema(
    'TicketCommentAddedDeliveryV1',
    envelopeFor('ticket.comment.added', TicketWebhookData),
  );

  const TicketResponseStateChangedEnvelope = registry.registerSchema(
    'TicketResponseStateChangedDeliveryV1',
    envelopeFor('ticket.response_state_changed', TicketWebhookData),
  );
  const TicketPriorityChangedEnvelope = registry.registerSchema(
    'TicketPriorityChangedDeliveryV1',
    envelopeFor('ticket.priority_changed', TicketWebhookData),
  );
  const TicketUnassignedEnvelope = registry.registerSchema(
    'TicketUnassignedDeliveryV1',
    envelopeFor('ticket.unassigned', TicketWebhookData),
  );
  const TicketReopenedEnvelope = registry.registerSchema(
    'TicketReopenedDeliveryV1',
    envelopeFor('ticket.reopened', TicketWebhookData),
  );
  const TicketSlaStageBreachedEnvelope = registry.registerSchema(
    'TicketSlaStageBreachedDeliveryV1',
    envelopeFor('ticket.sla_stage_breached', TicketWebhookData),
  );
  const TicketExternalLinkAddedEnvelope = registry.registerSchema(
    'TicketExternalLinkAddedDeliveryV1',
    envelopeFor('ticket.external_link.added', TicketWebhookData),
  );
  const TicketExternalLinkUpdatedEnvelope = registry.registerSchema(
    'TicketExternalLinkUpdatedDeliveryV1',
    envelopeFor('ticket.external_link.updated', TicketWebhookData),
  );
  const TicketExternalLinkRemovedEnvelope = registry.registerSchema(
    'TicketExternalLinkRemovedDeliveryV1',
    envelopeFor('ticket.external_link.removed', TicketWebhookData),
  );

  const outboundDefs: Array<{ event: string; envelope: ZodTypeAny; description: string }> = [
    {
      event: 'ticket.created',
      envelope: TicketCreatedEnvelope,
      description:
        'Emitted when a ticket is first created. `data.changes` and `data.comment` are not included on this event.',
    },
    {
      event: 'ticket.updated',
      envelope: TicketUpdatedEnvelope,
      description:
        'Emitted when a ticket is updated. `data.changes` is a record keyed by changed field name with `{previous, new}` entries.',
    },
    {
      event: 'ticket.status_changed',
      envelope: TicketStatusChangedEnvelope,
      description:
        'Emitted when a ticket status changes. `data.previous_status_id` / `previous_status_name` are populated.',
    },
    {
      event: 'ticket.assigned',
      envelope: TicketAssignedEnvelope,
      description:
        'Emitted when a ticket assignment changes (assigned_to or assigned_team_id).',
    },
    {
      event: 'ticket.closed',
      envelope: TicketClosedEnvelope,
      description:
        'Emitted when a ticket transitions to a closed status. `data.is_closed` is true and `data.closed_at` is set.',
    },
    {
      event: 'ticket.comment.added',
      envelope: TicketCommentAddedEnvelope,
      description:
        'Emitted when a comment is added to a ticket. `data.comment` carries the new comment block (including `author_type` and, for contact authors, `contact_id`/`contact_name`); attachments are never included.',
    },
    {
      event: 'ticket.response_state_changed',
      envelope: TicketResponseStateChangedEnvelope,
      description:
        'Emitted when whose turn it is on a ticket changes. `data.previous_response_state` and `data.new_response_state` are `awaiting_client`, `awaiting_internal` or null (null when cleared, e.g. on close).',
    },
    {
      event: 'ticket.priority_changed',
      envelope: TicketPriorityChangedEnvelope,
      description:
        'Emitted when a ticket moves from one priority to another. `data.previous_priority_id` / `previous_priority_name` and `data.new_priority_id` / `new_priority_name` are populated. Not sent when the priority is changed from the User Activities list. A change through the REST API also sends `ticket.updated`; one made in the app may not.',
    },
    {
      event: 'ticket.unassigned',
      envelope: TicketUnassignedEnvelope,
      description:
        'Emitted when the assigned user is removed and nobody replaces them; a reassignment is `ticket.assigned` only. `data.previous_assigned_to` / `previous_assigned_to_name` name the removed user. Not sent when the assignee is cleared by deactivating the user, on the asset maintenance page, or by a co-managed handoff.',
    },
    {
      event: 'ticket.reopened',
      envelope: TicketReopenedEnvelope,
      description:
        'Emitted when a closed ticket moves to an open status. `data.previous_status_id` / `previous_status_name` hold the closed status. The change also sends `ticket.status_changed`; a reopen by an email reply may send only that event.',
    },
    {
      event: 'ticket.sla_stage_breached',
      envelope: TicketSlaStageBreachedEnvelope,
      description:
        'Emitted when a ticket is closed after its SLA resolution deadline. It is not sent while the ticket is open, and not for a missed first response. `data.sla_stage` is `resolution`; the `sla_*` fields name the policy, the deadline and by how much it was missed.',
    },
    {
      event: 'ticket.external_link.added',
      envelope: TicketExternalLinkAddedEnvelope,
      description:
        'Emitted when a ticket or one of its comments is linked to a record in another system. `data.external_link` describes the link.',
    },
    {
      event: 'ticket.external_link.updated',
      envelope: TicketExternalLinkUpdatedEnvelope,
      description:
        'Emitted when a link changes, including a status reported by the outside system. `data.external_link` describes the link after the change.',
    },
    {
      event: 'ticket.external_link.removed',
      envelope: TicketExternalLinkRemovedEnvelope,
      description:
        'Emitted when a link is removed. `data.external_link` describes the link as it was. Not sent when the ticket itself is deleted.',
    },
  ];

  for (const def of outboundDefs) {
    registry.registerWebhook({
      method: 'post',
      path: def.event,
      summary: `Outbound delivery: ${def.event}`,
      description: `${def.description} Delivered with HMAC-SHA256 signature header X-Alga-Signature, and the X-Alga-* metadata headers. Retried with backoff (1m, 5m, 30m, 2h, 12h) before being abandoned.`,
      tags: [tag],
      request: {
        headers: WebhookOutboundHeaders,
        body: { schema: def.envelope, description: 'Signed JSON envelope.' },
      },
      responses: {
        200: { description: 'Endpoint accepted the delivery (any 2xx is treated as success).' },
        410: {
          description: 'Endpoint indicates the resource is permanently gone; webhook will be auto-disabled.',
        },
      },
      extensions: {
        'x-alga-event-type': def.event,
        'x-rbac-resource': 'webhook',
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Route registration
  // ---------------------------------------------------------------------------

  const commonExtensions = {
    'x-tenant-scoped': true,
    'x-auth-mechanism': 'x-api-key validated in ApiWebhookController.authenticate()',
    'x-tenant-header': 'x-tenant-id (optional; inferred from API key when omitted)',
    'x-rbac-resource': 'webhook',
  };

  type ResponseSpec = ApiResponseSpec;

  function requestFor(path: string, handler: string) {
    const req: Record<string, unknown> = {};

    if (path.includes('{id}/deliveries/{delivery_id}')) {
      req.params = WebhookDeliveryParams;
    } else if (path.includes('{id}')) {
      req.params = WebhookIdParam;
    }

    if (handler === 'list') req.query = WebhookListQuery;
    if (handler === 'getAnalytics' || handler === 'getWebhookAnalytics') {
      req.query = WebhookAnalyticsQuery;
    }
    if (handler === 'getDeliveries') req.query = WebhookDeliveryQuery;

    if (handler === 'create') req.body = { schema: CreateWebhookBody };
    if (handler === 'update') req.body = { schema: CreateWebhookBody.partial() };
    if (handler === 'test' || handler === 'testById') req.body = { schema: WebhookTestBody };
    if (handler === 'createTemplate') req.body = { schema: WebhookTemplateBody };
    if (handler === 'updateTemplate') req.body = { schema: WebhookTemplateBody.partial() };
    if (handler === 'useTemplate') req.body = { schema: WebhookTemplateCreateBody };
    if (handler === 'verifySignature') req.body = { schema: WebhookSignatureBody };
    if (handler === 'retryFailed') req.body = { schema: WebhookRetryFailedBody };

    return req;
  }

  function responsesFor(handler: string, successResponse: ResponseSpec): Record<number, ResponseSpec> {
    const responses: Record<number, ResponseSpec> = {
      400: { description: 'Invalid request payload, query, or webhook id format.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user missing.', schema: ApiError },
      403: { description: 'Webhook RBAC permission denied.', schema: ApiError },
      500: { description: 'Unexpected webhook operation failure.', schema: ApiError },
    };

    // 404 surface
    if (
      [
        'getById',
        'update',
        'delete',
        'testById',
        'getDeliveries',
        'getDelivery',
        'retryDelivery',
        'retryFailed',
        'getWebhookAnalytics',
        'getHealth',
        'rotateSecret',
        'getSubscriptions',
        'verifySignature',
        'useTemplate',
        'getTemplate',
      ].includes(handler)
    ) {
      responses[404] = { description: 'Webhook, delivery, template, or signing secret not found.', schema: ApiError };
    }

    if (['createTemplate', 'updateTemplate', 'deleteTemplate', 'useTemplate'].includes(handler)) {
      responses[501] = {
        description: 'Webhook templates are not supported: there is no template storage.',
        schema: ApiError,
      };
    }

    if (handler === 'create') {
      responses[409] = { description: 'Webhook already exists.', schema: ApiError };
    }

    if (handler === 'retryDelivery') {
      responses[409] = { description: 'Delivery already succeeded; nothing to retry.', schema: ApiError };
      responses[422] = {
        description: 'Stored delivery envelope is not replayable (payload no longer matches the delivery contract).',
        schema: ApiError,
      };
    }

    const code =
      handler === 'delete' || handler === 'deleteTemplate'
        ? 204
        : ['create', 'createTemplate', 'useTemplate'].includes(handler)
          ? 201
          : ['retryDelivery', 'retryFailed'].includes(handler)
            ? 202
            : 200;

    responses[code] = successResponse;
    return responses;
  }

  type RouteDef = {
    method: 'get' | 'post' | 'put' | 'delete';
    path: string;
    handler: string;
    action: string;
    summary: string;
    description: string;
    success: ResponseSpec;
    extraExtensions?: Record<string, unknown>;
  };

  const defs: RouteDef[] = [
    {
      method: 'get',
      path: '/api/v1/webhooks',
      handler: 'list',
      action: 'read',
      summary: 'List webhooks',
      description: 'Lists tenant webhooks with pagination and filter query fields. MCP event subscriptions are left out unless owner_kind or owner_user_id asks for them.',
      success: { description: 'Paginated webhook list.', schema: WebhookListResponse },
    },
    {
      method: 'post',
      path: '/api/v1/webhooks',
      handler: 'create',
      action: 'create',
      summary: 'Create webhook',
      description:
        'Creates a webhook configuration. Supports per-entity payload_fields allowlists; an undefined or null map yields the full payload.',
      success: { description: 'Webhook created.', schema: WebhookEnvelope },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/analytics',
      handler: 'getAnalytics',
      action: 'analytics',
      summary: 'Get system webhook analytics',
      description: 'Returns aggregated webhook delivery analytics for the tenant over a date window.',
      success: { description: 'Aggregated analytics returned.', schema: WebhookAnalyticsEnvelope },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/events',
      handler: 'listEvents',
      action: 'read',
      summary: 'List available webhook events',
      description:
        'Returns the supported webhook event types from webhookEventTypeSchema (ticket.*, project.*, client.*, contact.*, client_location.*, quote.*, asset.*).',
      success: { description: 'Event type list.', schema: WebhookEventListEnvelope },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/templates',
      handler: 'listTemplates',
      action: 'read',
      summary: 'List webhook templates',
      description:
        'Webhook templates are not persisted, so this always returns 200 with an empty list. There is no template storage to read from.',
      success: { description: 'Template list.', schema: WebhookTemplateListEnvelope },
    },
    {
      method: 'post',
      path: '/api/v1/webhooks/templates',
      handler: 'createTemplate',
      action: 'system_settings',
      summary: 'Create webhook template',
      description:
        'Not implemented: webhook templates have no storage. Returns 501 NOT_IMPLEMENTED after the system_settings RBAC check and body validation.',
      success: { description: 'Template created.', schema: WebhookTemplateEnvelope },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/templates/{id}',
      handler: 'getTemplate',
      action: 'read',
      summary: 'Get webhook template detail',
      description:
        'Webhook templates are not persisted, so a template id never resolves: returns 404 NOT_FOUND after the RBAC check and id validation.',
      success: { description: 'Template detail.', schema: WebhookTemplateEnvelope },
    },
    {
      method: 'put',
      path: '/api/v1/webhooks/templates/{id}',
      handler: 'updateTemplate',
      action: 'system_settings',
      summary: 'Update webhook template',
      description:
        'Not implemented: webhook templates have no storage. Returns 501 NOT_IMPLEMENTED after the system_settings RBAC check, id validation and body validation.',
      success: { description: 'Template updated.', schema: WebhookTemplateEnvelope },
    },
    {
      method: 'delete',
      path: '/api/v1/webhooks/templates/{id}',
      handler: 'deleteTemplate',
      action: 'system_settings',
      summary: 'Delete webhook template',
      description:
        'Not implemented: webhook templates have no storage. Returns 501 NOT_IMPLEMENTED after the system_settings RBAC check and id validation.',
      success: { description: 'Template deleted.', emptyBody: true },
    },
    {
      method: 'post',
      path: '/api/v1/webhooks/templates/{id}/create',
      handler: 'useTemplate',
      action: 'create',
      summary: 'Create webhook from template',
      description:
        'Not implemented: webhook templates have no storage. Returns 501 NOT_IMPLEMENTED after the RBAC check and body validation.',
      success: { description: 'Webhook created from template.', schema: WebhookEnvelope },
    },
    {
      method: 'post',
      path: '/api/v1/webhooks/test',
      handler: 'test',
      action: 'test',
      summary: 'Test webhook configuration',
      description:
        'Sends a one-off test delivery. Pass webhook_id to reuse stored configuration, or override_url/test_payload for ad-hoc testing.',
      success: { description: 'Test delivery executed.', schema: WebhookTestResultEnvelope },
    },
    {
      method: 'post',
      path: '/api/v1/webhooks/verify',
      handler: 'verifySignature',
      action: 'verify',
      summary: 'Verify webhook signature',
      description:
        'Verifies an X-Alga-Signature header value against a stored signing secret. Returns { valid: true } only for sha256 with a matching v1 signature.',
      success: { description: 'Signature verification result.', schema: WebhookSignatureValidationEnvelope },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/{id}',
      handler: 'getById',
      action: 'read',
      summary: 'Get webhook',
      description: 'Returns a single webhook by id.',
      success: { description: 'Webhook detail.', schema: WebhookEnvelope },
    },
    {
      method: 'put',
      path: '/api/v1/webhooks/{id}',
      handler: 'update',
      action: 'update',
      summary: 'Update webhook',
      description: 'Updates a webhook by id. Body accepts the same fields as create, all optional.',
      success: { description: 'Webhook updated.', schema: WebhookEnvelope },
    },
    {
      method: 'delete',
      path: '/api/v1/webhooks/{id}',
      handler: 'delete',
      action: 'delete',
      summary: 'Delete webhook',
      description: 'Deletes a webhook by id.',
      success: { description: 'Webhook deleted.', emptyBody: true },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/{id}/analytics',
      handler: 'getWebhookAnalytics',
      action: 'analytics',
      summary: 'Get webhook analytics',
      description: 'Returns delivery analytics for a single webhook over a date window.',
      success: { description: 'Per-webhook analytics returned.', schema: WebhookAnalyticsEnvelope },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/{id}/deliveries',
      handler: 'getDeliveries',
      action: 'read',
      summary: 'List webhook deliveries',
      description: 'Returns paginated delivery history for a webhook id, optionally filtered by status and date window.',
      success: { description: 'Paginated delivery list.', schema: WebhookDeliveryListResponse },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/{id}/deliveries/{delivery_id}',
      handler: 'getDelivery',
      action: 'read',
      summary: 'Get delivery detail',
      description: 'Returns a single delivery record (request/response payloads, status, retry pointer).',
      success: { description: 'Delivery detail returned.', schema: WebhookDeliveryEnvelope },
    },
    {
      method: 'post',
      path: '/api/v1/webhooks/{id}/deliveries/{delivery_id}/retry',
      handler: 'retryDelivery',
      action: 'retry',
      summary: 'Retry delivery',
      description:
        'Re-queues a previously failed delivery as a fresh attempt on the shared webhook delivery queue (rate limiting, backoff and auto-disable still apply). Returns 202 without sending the request in-band; the new attempt lands as its own delivery row. Test deliveries are rejected.',
      success: { description: 'Retry queued.', schema: WebhookDeliveryRetryQueuedEnvelope },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/{id}/health',
      handler: 'getHealth',
      action: 'read',
      summary: 'Get webhook health',
      description:
        'Derives status (healthy | failing | disabled), success_rate, and last delivery timestamps from the webhook stats counters.',
      success: { description: 'Health status returned.', schema: WebhookHealthEnvelope },
    },
    {
      method: 'post',
      path: '/api/v1/webhooks/{id}/retry-failed',
      handler: 'retryFailed',
      action: 'retry',
      summary: 'Retry failed deliveries',
      description:
        'Re-queues every failed, abandoned or wait_expired non-test delivery of the webhook, oldest first, collapsing repeated attempts of the same event to a single enqueue. Accepts an optional since/limit body (default limit 500, max 1000) and never performs the HTTP calls in-band.',
      success: { description: 'Retries queued.', schema: WebhookRetryFailedEnvelope },
    },
    {
      method: 'post',
      path: '/api/v1/webhooks/{id}/secret/rotate',
      handler: 'rotateSecret',
      action: 'manage_security',
      summary: 'Rotate webhook secret',
      description:
        'Generates a new 32-byte base64url signing secret, persists it via webhookModel.update, and returns the secret in the response. The secret is only available at rotation time.',
      success: { description: 'Secret rotated.', schema: WebhookSecretRotationEnvelope },
    },
    {
      method: 'get',
      path: '/api/v1/webhooks/{id}/subscriptions',
      handler: 'getSubscriptions',
      action: 'read',
      summary: 'List webhook event subscriptions',
      description:
        'Returns the event types the webhook is subscribed to. Subscriptions are stored on the webhooks row (event_types column), not in a separate subscription table.',
      success: { description: 'Subscription list returned.', schema: WebhookSubscriptionsEnvelope },
    },
    {
      method: 'post',
      path: '/api/v1/webhooks/{id}/test',
      handler: 'testById',
      action: 'test',
      summary: 'Test webhook by id',
      description:
        'Sends a signed test delivery to the webhook URL using the stored signing secret and records the attempt in webhook_deliveries with is_test=true.',
      success: { description: 'Test delivery executed.', schema: WebhookTestResultEnvelope },
    },
  ];

  for (const def of defs) {
    registry.registerRoute({
      method: def.method,
      path: def.path,
      summary: def.summary,
      description: def.description,
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: requestFor(def.path, def.handler),
      responses: responsesFor(def.handler, def.success),
      extensions: {
        ...commonExtensions,
        'x-rbac-action': def.action,
        'x-controller-method': `ApiWebhookController.${def.handler}()`,
        ...(def.extraExtensions || {}),
      },
      edition: 'both',
    });
  }
}
