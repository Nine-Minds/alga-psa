import { SERVICE_REQUEST_EXECUTION_MODES } from 'server/src/lib/service-requests/domain';
import { tenantDb } from '@alga-psa/db';
import { ServiceRequestExecutionRetryLaterError } from 'server/src/lib/service-requests/providers/contracts';
import type {
  ServiceRequestExecutionProvider,
  ServiceRequestExecutionResult,
  ServiceRequestFormBehaviorProvider,
  ServiceRequestProviderRegistrations,
  ServiceRequestTemplateProvider,
  ServiceRequestVisibilityProvider,
} from 'server/src/lib/service-requests/providers/contracts';
import {
  collectElementVisibilityRules,
  computeVisibleFieldKeys,
  parseVisibilityRules,
  validateVisibilityRules,
  type VisibilityRule,
} from 'server/src/lib/service-requests/formVisibility';
import { ticketOnlyExecutionProvider } from 'server/src/lib/service-requests/providers/builtins/ticketOnlyExecutionProvider';
import type { Knex } from 'knex';
import {
  INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS,
  isWorkflowRunLaunchError,
  launchPublishedWorkflowRun,
  WorkflowRunStartPendingError,
} from '@alga-psa/workflows/lib/workflowRunLauncher';
import { WorkflowRunModelV2 } from '@alga-psa/workflows/persistence';
import {
  createApplianceLicenseCheckout,
  type ApplianceLicenseTier,
  type ApplianceLicenseTransport,
} from '../actions/applianceLicenseActions';

interface WorkflowExecutionConfig {
  workflowId?: string;
  inputMapping?: Record<string, string>;
  simulateFailure?: boolean;
}

interface AdvancedFormBehaviorConfig {
  contextDefaults?: Record<string, unknown>;
  visibilityRules?: VisibilityRule[];
}

function getWorkflowConfig(config: Record<string, unknown>): WorkflowExecutionConfig {
  return {
    workflowId:
      typeof config.workflowId === 'string' && config.workflowId.trim().length > 0
        ? config.workflowId.trim()
        : undefined,
    inputMapping:
      config.inputMapping && typeof config.inputMapping === 'object' && !Array.isArray(config.inputMapping)
        ? (config.inputMapping as Record<string, string>)
        : undefined,
    simulateFailure: config.simulateFailure === true,
  };
}

function resolvePath(payload: Record<string, unknown>, source: string): unknown {
  if (!source.startsWith('payload.')) {
    return payload[source];
  }

  const path = source.slice('payload.'.length);
  if (!path) {
    return undefined;
  }

  return path.split('.').reduce<unknown>((current, segment) => {
    if (!current || typeof current !== 'object') {
      return undefined;
    }
    return (current as Record<string, unknown>)[segment];
  }, payload);
}

function buildWorkflowInputs(
  payload: Record<string, unknown>,
  config: WorkflowExecutionConfig,
  extras?: { createdTicketId?: string }
): Record<string, unknown> {
  const mapping = config.inputMapping ?? {};
  const inputs: Record<string, unknown> = {};
  for (const [targetKey, source] of Object.entries(mapping)) {
    if (source === 'ticketId') {
      inputs[targetKey] = extras?.createdTicketId ?? null;
      continue;
    }
    if (source.startsWith('literal:')) {
      inputs[targetKey] = source.slice('literal:'.length);
      continue;
    }
    inputs[targetKey] = resolvePath(payload, source);
  }
  if (Object.keys(inputs).length === 0) {
    return payload;
  }
  return inputs;
}

function validateWorkflowConfig(config: WorkflowExecutionConfig): { isValid: boolean; errors?: string[] } {
  if (!config.workflowId) {
    return {
      isValid: false,
      errors: ['workflowId is required'],
    };
  }
  return { isValid: true };
}

function workflowLaunchErrorSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Workflow not found') return 'The configured workflow could not be found.';
  if (message === 'Workflow is paused') return 'The configured workflow is paused.';
  if (message === 'Workflow concurrency limit reached') {
    return 'The configured workflow has reached its concurrency limit. Try again later.';
  }
  if (message === 'Workflow has no published versions') {
    return 'The configured workflow has no published version.';
  }
  if (message === 'Workflow payload failed validation') {
    return 'The request answers did not match the workflow input.';
  }
  if (isWorkflowRunLaunchError(error)) {
    return error.reason === 'runtime_unavailable'
      ? 'The workflow engine is unavailable. Try again later.'
      : 'The workflow could not be started.';
  }
  return 'The workflow could not be started.';
}

async function executeWorkflowSubmission(input: {
  knex: Knex;
  tenant: string;
  config: WorkflowExecutionConfig;
  submissionId: string;
  payload: Record<string, unknown>;
  createdTicketId?: string;
}): Promise<ServiceRequestExecutionResult> {
  if (!input.config.workflowId) {
    return {
      status: 'failed',
      errorSummary: 'workflowId is required',
      createdTicketId: input.createdTicketId,
    };
  }

  if (input.config.simulateFailure) {
    return {
      status: 'failed',
      errorSummary: 'Workflow startup failed (simulated).',
      createdTicketId: input.createdTicketId,
    };
  }

  const workflowInputs = buildWorkflowInputs(input.payload, input.config, {
    createdTicketId: input.createdTicketId,
  });
  // Only a ticket-linked mapping that came out empty is fatal; an optional form
  // field that is null is a legitimate answer.
  const hasMissingTicketMapping =
    input.createdTicketId !== undefined &&
    Object.entries(input.config.inputMapping ?? {}).some(
      ([targetKey, source]) => source === 'ticketId' && workflowInputs[targetKey] == null
    );
  if (hasMissingTicketMapping) {
    return {
      status: 'failed',
      errorSummary: 'Workflow input mapping failed to resolve ticket-linked values.',
      createdTicketId: input.createdTicketId,
    };
  }

  try {
    const launch = await launchPublishedWorkflowRun(input.knex, {
      workflowId: input.config.workflowId,
      tenantId: input.tenant,
      payload: workflowInputs,
      // Fire key makes a repeat launch for this submission return the existing run;
      // the execution key keeps the engine-side workflow id stable too.
      triggerFireKey: `service-request:${input.submissionId}`,
      executionKey: `service-request:${input.submissionId}`,
      // The requester is waiting on this call.
      engineConnectTimeoutMs: INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS,
      // A retried request picks up its own run, starting it if the engine never got it.
      resumeExistingRun: true,
    });
    if (!launch.created) {
      // The fire key matched a run from an earlier attempt for this submission. It is not proof
      // of success: a launch that failed left a FAILED run behind.
      const existingRun = await WorkflowRunModelV2.getById(input.knex, launch.runId, input.tenant);
      if (existingRun && (existingRun.status === 'FAILED' || existingRun.status === 'CANCELED')) {
        return {
          status: 'failed',
          errorSummary: `The workflow run for this request already ended as ${existingRun.status}.`,
          createdTicketId: input.createdTicketId,
          workflowExecutionId: launch.runId,
        };
      }
    }
    return {
      status: 'succeeded',
      createdTicketId: input.createdTicketId,
      workflowExecutionId: launch.runId,
    };
  } catch (error) {
    if (error instanceof WorkflowRunStartPendingError) {
      throw new ServiceRequestExecutionRetryLaterError(error.message, {
        createdTicketId: input.createdTicketId,
        workflowExecutionId: error.runId,
      });
    }
    return {
      status: 'failed',
      errorSummary: workflowLaunchErrorSummary(error),
      createdTicketId: input.createdTicketId,
      ...(isWorkflowRunLaunchError(error) ? { workflowExecutionId: error.runId } : {}),
    };
  }
}

const workflowOnlyExecutionProvider: ServiceRequestExecutionProvider = {
  key: 'workflow-only',
  displayName: 'Workflow only',
  executionMode: SERVICE_REQUEST_EXECUTION_MODES.WORKFLOW_ONLY,
  validateConfig: (config) => validateWorkflowConfig(getWorkflowConfig(config)),
  async execute(context) {
    const workflowConfig = getWorkflowConfig(context.config);
    return executeWorkflowSubmission({
      knex: context.knex,
      tenant: context.tenant,
      config: workflowConfig,
      submissionId: context.submissionId,
      payload: context.payload,
    });
  },
};

const ticketPlusWorkflowExecutionProvider: ServiceRequestExecutionProvider = {
  key: 'ticket-plus-workflow',
  displayName: 'Ticket + workflow',
  executionMode: SERVICE_REQUEST_EXECUTION_MODES.TICKET_PLUS_WORKFLOW,
  validateConfig: (config) => validateWorkflowConfig(getWorkflowConfig(config)),
  async execute(context) {
    const ticketResult = await ticketOnlyExecutionProvider.execute(context);
    if (ticketResult.status !== 'succeeded' || !ticketResult.createdTicketId) {
      return {
        status: 'failed',
        createdTicketId: ticketResult.createdTicketId,
        errorSummary: ticketResult.errorSummary ?? 'Ticket creation failed before workflow start.',
      };
    }

    const workflowConfig = getWorkflowConfig(context.config);
    return executeWorkflowSubmission({
      knex: context.knex,
      tenant: context.tenant,
      config: workflowConfig,
      submissionId: context.submissionId,
      payload: context.payload,
      createdTicketId: ticketResult.createdTicketId,
    });
  },
};

const advancedFormBehaviorProvider: ServiceRequestFormBehaviorProvider = {
  key: 'advanced',
  displayName: 'Advanced',
  validateConfig: (config) => {
    const parsed = parseAdvancedFormBehaviorConfig(config);
    const errors: string[] = [];

    if ('contextDefaults' in config && parsed.contextDefaults === undefined) {
      errors.push('contextDefaults must be an object');
    }

    errors.push(...validateVisibilityRules(config));

    return {
      isValid: errors.length === 0,
      errors: errors.length > 0 ? errors : undefined,
    };
  },
  async resolveInitialValues(context, config) {
    const parsed = parseAdvancedFormBehaviorConfig(config);
    const defaults = parsed.contextDefaults ?? {};

    const resolved: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(defaults)) {
      if (typeof value !== 'string') {
        resolved[key] = value;
        continue;
      }

      resolved[key] = value
        .replace('{{requesterUserId}}', context.requesterUserId ?? '')
        .replace('{{clientId}}', context.clientId)
        .replace('{{contactId}}', context.contactId ?? '');
    }
    return resolved;
  },
  async resolveVisibleFieldKeys(context, formSchema, values, config) {
    const fields = Array.isArray((formSchema as any)?.fields)
      ? ((formSchema as any).fields as any[])
      : [];
    const parsed = parseAdvancedFormBehaviorConfig(config);
    // The elements' own conditions apply here too; this provider only adds its config list.
    return computeVisibleFieldKeys(
      fields,
      [...collectElementVisibilityRules(fields), ...(parsed.visibilityRules ?? [])],
      values,
      context
    );
  },
};

function parseAdvancedFormBehaviorConfig(
  config: Record<string, unknown>
): AdvancedFormBehaviorConfig {
  const visibilityRules = parseVisibilityRules(config);

  const contextDefaults =
    config.contextDefaults && typeof config.contextDefaults === 'object' && !Array.isArray(config.contextDefaults)
      ? (config.contextDefaults as Record<string, unknown>)
      : undefined;

  return {
    contextDefaults,
    visibilityRules,
  };
}

const enterpriseTemplateProvider: ServiceRequestTemplateProvider = {
  key: 'ee-starter-pack',
  displayName: 'EE Starter Pack',
  listTemplates: () => [],
};

const licenseOrderTemplateProvider: ServiceRequestTemplateProvider = {
  key: 'appliance-license',
  displayName: 'Appliance license',
  listTemplates: () => [
    {
      id: 'appliance-license-order',
      name: 'Appliance License Purchase',
      description: 'Purchase or renew an Alga appliance Enterprise license.',
      buildDraft: () => ({
        metadata: {
          name: 'Appliance License Purchase',
          description: 'Purchase or renew an Alga appliance Enterprise license.',
          icon: 'key-round',
        },
        formSchema: {
          fields: [
            {
              key: 'tier',
              type: 'select',
              label: 'Tier',
              required: true,
              options: [
                { label: 'Pro', value: 'pro' },
              ],
            },
            {
              key: 'seats',
              type: 'short-text',
              label: 'Number of seats',
              required: true,
              defaultValue: '10',
            },
            {
              key: 'transport',
              type: 'select',
              label: 'License delivery',
              required: true,
              options: [
                { label: 'Connected (monthly auto-refresh)', value: 'connected-monthly' },
                { label: 'Connected (annual, auto-refresh)', value: 'connected-annual' },
                { label: 'Air-gapped (annual, paste license key)', value: 'airgap-annual' },
              ],
            },
          ],
        },
        providers: {
          executionProvider: 'license-order-stripe',
          executionConfig: {},
          formBehaviorProvider: 'basic',
          formBehaviorConfig: {},
          visibilityProvider: 'all-authenticated-client-users',
          visibilityConfig: {},
        },
      }),
    },
  ],
};

/** Stripe may forget an idempotency key after 24 hours; retrying past this could open a second checkout. */
const STRIPE_IDEMPOTENCY_SAFE_SECONDS = 23 * 60 * 60;

const isLicenseOrderStamp = (stamp: string): boolean =>
  stamp.startsWith('stripe_session_') || stamp.startsWith('license-issued-');

/**
 * Execution provider for license-order service requests.
 *
 * On submit it creates the Stripe Checkout Session directly from the submission
 * context (tier/seats/transport in the payload) and returns the checkout URL as
 * `redirectUrl`, so the portal submit action redirects the customer to payment.
 * The `stripe_session_<id>` value is returned as `workflowExecutionId` so the
 * submit service persists it on the submission; the `checkout.session.completed`
 * webhook then correlates (by metadata) and fires issuance.
 */
const licenseOrderExecutionProvider: ServiceRequestExecutionProvider = {
  key: 'license-order-stripe',
  displayName: 'License order (Stripe)',
  executionMode: SERVICE_REQUEST_EXECUTION_MODES.WORKFLOW_ONLY,
  validateConfig: () => ({ isValid: true }),
  async execute(context): Promise<ServiceRequestExecutionResult> {
    // Read fresh: an earlier attempt, or issuance itself, may already have stamped the order.
    const stored = await tenantDb(context.knex, context.tenant)
      .table('service_request_submissions')
      .where({ submission_id: context.submissionId })
      .first<{ workflow_execution_id: string | null } | undefined>('workflow_execution_id');
    if (stored?.workflow_execution_id && isLicenseOrderStamp(stored.workflow_execution_id)) {
      return { status: 'succeeded', workflowExecutionId: stored.workflow_execution_id };
    }

    try {
      const tier = String(context.payload.tier ?? '') as ApplianceLicenseTier;
      const seats = Number.parseInt(String(context.payload.seats ?? ''), 10);
      const transport = String(context.payload.transport ?? '') as ApplianceLicenseTransport;

      const { checkoutUrl, checkoutSessionId } = await createApplianceLicenseCheckout({
        knex: context.knex,
        tenant: context.tenant,
        submissionId: context.submissionId,
        clientId: context.clientId,
        tier,
        seats,
        transport,
      });

      return {
        status: 'succeeded',
        workflowExecutionId: `stripe_session_${checkoutSessionId}`,
        redirectUrl: checkoutUrl,
      };
    } catch (error) {
      // Another attempt is creating this session right now; that is not an outcome yet.
      if ((error as { code?: string } | null)?.code === 'idempotency_key_in_use') {
        throw new ServiceRequestExecutionRetryLaterError('Checkout creation is already in progress.');
      }
      return {
        status: 'failed',
        errorSummary: error instanceof Error ? error.message : 'Checkout creation failed.',
      };
    }
  },
  getRecoveryBlocker({ ageSeconds, firstAttemptUntracked, workflowExecutionId }) {
    if (workflowExecutionId && isLicenseOrderStamp(workflowExecutionId)) {
      return null;
    }
    if (firstAttemptUntracked || ageSeconds > STRIPE_IDEMPOTENCY_SAFE_SECONDS) {
      return 'This license order was interrupted and a checkout may already exist, so it was not '
        + 'retried. Check Stripe for this request before ordering again.';
    }
    return null;
  },
  /**
   * A license order is the only in-app record of money and of the license it bought: the
   * `checkout.session.completed` webhook correlates on this submission, and once issuance
   * ran the claim code (or the air-gapped expiry) is stamped here and nowhere else. So an
   * order that reached Stripe is never destroyed — it can be cancelled instead. An order
   * whose checkout never got created carries no stamp and may be removed.
   */
  getSubmissionDeleteBlocker({ workflowExecutionId }) {
    const stamp = workflowExecutionId ?? '';
    if (stamp.startsWith('stripe_session_')) {
      return {
        reasonCode: 'LICENSE_ORDER_CHECKOUT_IN_FLIGHT',
        reason:
          'This request has a Stripe checkout in flight and must stay so the payment can be '
          + 'matched to it. Cancel the request instead.',
      };
    }
    if (stamp.startsWith('license-issued-')) {
      return {
        reasonCode: 'LICENSE_ORDER_LICENSE_ISSUED',
        reason:
          'This request holds the issued license details and must stay. Cancel the request instead.',
      };
    }
    return null;
  },
};

export async function getServiceRequestEnterpriseProviderRegistrations(): Promise<ServiceRequestProviderRegistrations> {
  return {
    executionProviders: [workflowOnlyExecutionProvider, ticketPlusWorkflowExecutionProvider, licenseOrderExecutionProvider],
    formBehaviorProviders: [advancedFormBehaviorProvider],
    visibilityProviders: [],
    templateProviders: [enterpriseTemplateProvider, licenseOrderTemplateProvider],
    adminExtensionProviders: [],
  };
}
