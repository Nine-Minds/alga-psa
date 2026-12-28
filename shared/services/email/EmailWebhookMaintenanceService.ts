import { getAdminConnection } from '../../db/admin';
import { tenantDb } from '@alga-psa/db';
import { EmailProviderConfig } from '../../interfaces/inbound-email.interfaces';
import { MicrosoftGraphAdapter } from './providers/MicrosoftGraphAdapter';
import logger from '../../core/logger';
import { buildMicrosoftEmailProviderConfig } from './microsoftEmailProviderConfig';
import { enqueueUnifiedInboundEmailQueueJob } from './unifiedInboundEmailQueue';
import { persistIngressPointer } from './inboundEmailProducer';
import { getInboundDurableMode } from './inboundEmailDurableStore';
import { getEmailWebhookBaseUrl, getNonPublicWebhookUrlReason } from './webhookBaseUrl';
import { describeMicrosoftGraphFailureForLog } from './emailLogRedaction';
import { classifyInboundAuthFailure } from './InboundEmailAuthFailurePolicy';
import { randomBytes } from 'crypto';

const PROVIDER_TENANT_DISCOVERY = 'tenant-discovery';

interface RenewalOptions {
  tenantId?: string;
  providerId?: string;
  lookAheadMinutes?: number;
}

interface RenewalResult {
  providerId: string;
  tenant: string;
  success: boolean;
  action: 'renewed' | 'recreated' | 'failed' | 'skipped';
  newExpiration?: string;
  error?: string;
}

interface ReconciliationResult {
  queuedMessages: number;
  switchedToPolling: boolean;
  /**
   * True when the pass stopped at the per-pass enqueue cap while Graph still
   * had more messages in the window — i.e. the interval is NOT yet fully
   * handed off and another pass is required.
   */
  moreRemaining?: boolean;
  /** Message ids this pass handed off (enqueued), for multi-pass callers. */
  enqueuedMessageIds?: string[];
}

/**
 * Record a Microsoft token-health outcome on the provider's auth-failure
 * counter. This covers providers whose subscription has gone quiet (polling
 * mode / lapsed webhook) and therefore no longer receive pointer jobs: their
 * only regular source access is the maintenance token check.
 *
 * Lazy-imported to avoid a static module cycle with the lifecycle service.
 */
async function recordTokenHealthOutcome(params: {
  providerId: string;
  tenant: string;
  error?: unknown;
}): Promise<void> {
  try {
    const { EmailProviderLifecycleService } = await import('./EmailProviderLifecycleService');
    const lifecycle = new EmailProviderLifecycleService();
    if (!params.error) {
      await lifecycle.recordSourceAccessSuccess(params.providerId, params.tenant);
      return;
    }
    const classification = classifyInboundAuthFailure({
      providerType: 'microsoft',
      error: params.error,
    });
    if (classification.kind !== 'unrecoverable_auth') return;
    await lifecycle.recordUnrecoverableAuthFailure(
      params.providerId,
      params.tenant,
      classification.code
    );
  } catch (error) {
    logger.warn('Failed to record Microsoft token-health auth outcome', {
      providerId: params.providerId,
      tenant: params.tenant,
      ...describeMicrosoftGraphFailureForLog(error),
    });
  }
}

const TOKEN_REFRESH_LOOK_AHEAD_MINUTES = 30;
const RECONCILE_WINDOW_CAP_MS = 7 * 24 * 60 * 60 * 1000;
const RECONCILE_SAFETY_MARGIN_MS = 15 * 60 * 1000;
const DEFAULT_RECONCILE_MAX_MESSAGES = 50;
const WEBHOOK_SILENT_RUN_THRESHOLD = 3;
const SUBSCRIPTION_PROBE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export class EmailWebhookMaintenanceService {
  
  constructor() {
    // No setup needed for logger
  }

  /**
   * Main entry point to renew Microsoft webhook subscriptions
   */
  async renewMicrosoftWebhooks(options: RenewalOptions = {}): Promise<RenewalResult[]> {
    const { tenantId, providerId, lookAheadMinutes = 1440 } = options;
    logger.info('Starting Microsoft webhook renewal check', { tenantId, providerId, lookAheadMinutes });

    try {
      const candidates = await this.findActiveMicrosoftProviders(tenantId, providerId);
      await this.backfillMicrosoftWebhookVerificationTokens(options, candidates);
      logger.info(`Found ${candidates.length} active Microsoft email providers`);

      const results: RenewalResult[] = [];

      for (const candidate of candidates) {
        try {
          const result = await this.processCandidate(candidate, lookAheadMinutes, Boolean(providerId));
          results.push(result);
        } catch (error: any) {
          logger.error(`Unexpected error processing provider ${candidate.id}`, describeMicrosoftGraphFailureForLog(error));
          results.push({
            providerId: candidate.id,
            tenant: candidate.tenant,
            success: false,
            action: 'failed',
            error: error.message
          });
        }
      }

      return results;
    } catch (error: any) {
      logger.error('Failed to execute renewal cycle', describeMicrosoftGraphFailureForLog(error));
      throw error;
    }
  }

  /**
   * Rotate legacy/missing Graph clientState values before the webhook handler
   * enforces them. Recreating the subscription is required because Graph's
   * clientState is fixed at subscription creation.
   */
  async backfillMicrosoftWebhookVerificationTokens(
    options: Pick<RenewalOptions, 'tenantId' | 'providerId'> = {},
    candidates?: EmailProviderConfig[],
  ): Promise<void> {
    const providers = candidates || await this.findActiveMicrosoftProviders(options.tenantId, options.providerId);
    for (const config of providers) {
      const token = config.webhook_verification_token;
      if (token && token !== 'email-webhook-verification' && token !== config.tenant) continue;

      const replacement = randomBytes(32).toString('hex');
      const knex = await getAdminConnection();
      const updated = await tenantDb(knex, config.tenant)
        .table('microsoft_email_provider_config')
        .where({ email_provider_id: config.id })
        .update({ webhook_verification_token: replacement, updated_at: new Date().toISOString() });
      if (!updated) {
        throw new Error(`Unable to backfill Microsoft webhook token for provider ${config.id}`);
      }

      config.webhook_verification_token = replacement;
      const resolved = await buildMicrosoftEmailProviderConfig(config);
      const adapter = new MicrosoftGraphAdapter(resolved);
      await adapter.connect();
      await adapter.registerWebhookSubscription();
      logger.info('Backfilled Microsoft webhook verification token and recreated Graph subscription', {
        providerId: config.id,
        tenant: config.tenant,
      });
    }
  }

  /** Reconcile only providers explicitly operating without webhooks. */
  async reconcilePollingProviders(options: Pick<RenewalOptions, 'tenantId' | 'providerId'> = {}): Promise<RenewalResult[]> {
    const candidates = await this.findActiveMicrosoftProviders(
      options.tenantId,
      options.providerId,
      'polling'
    );
    const results: RenewalResult[] = [];

    for (const candidate of candidates) {
      try {
        const resolvedConfig = await buildMicrosoftEmailProviderConfig(candidate);
        const adapter = new MicrosoftGraphAdapter(resolvedConfig);
        try {
          await adapter.ensureTokenHealthy(TOKEN_REFRESH_LOOK_AHEAD_MINUTES);
          await recordTokenHealthOutcome({ providerId: candidate.id, tenant: candidate.tenant });
        } catch (error: any) {
          await recordTokenHealthOutcome({
            providerId: candidate.id,
            tenant: candidate.tenant,
            error,
          });
          throw error;
        }
        await this.updateProviderConnectionStatus(candidate.id, candidate.tenant, 'connected', null);
        await this.reconcileMissedMessages(adapter, resolvedConfig, false);
        results.push({
          providerId: candidate.id,
          tenant: candidate.tenant,
          success: true,
          action: 'skipped',
        });
      } catch (error: any) {
        const message = error?.message || 'Microsoft polling reconciliation failed';
        await this.updateProviderConnectionStatus(candidate.id, candidate.tenant, 'error', message);
        logger.error('Microsoft polling reconciliation failed', {
          providerId: candidate.id,
          tenant: candidate.tenant,
          ...describeMicrosoftGraphFailureForLog(error),
        });
        results.push({
          providerId: candidate.id,
          tenant: candidate.tenant,
          success: false,
          action: 'failed',
          error: message,
        });
      }
    }

    return results;
  }

  async usePollingDelivery(params: {
    providerId: string;
    tenant: string;
    reason: string;
    probeFailure?: boolean;
  }): Promise<string> {
    const knex = await getAdminConnection();
    const nextProbeAt = new Date(Date.now() + SUBSCRIPTION_PROBE_INTERVAL_MS).toISOString();
    await tenantDb(knex, params.tenant).table('microsoft_email_provider_config')
      .where({ email_provider_id: params.providerId })
      .update({
        delivery_mode: 'polling',
        webhook_subscription_id: null,
        webhook_expires_at: null,
        webhook_silent_runs: 0,
        next_subscription_probe_at: nextProbeAt,
        updated_at: new Date().toISOString(),
      });
    await this.updateProviderConnectionStatus(params.providerId, params.tenant, 'connected', null);
    await this.updateHealthStatus(params.providerId, params.tenant, {
      subscription_status: 'polling',
      last_renewal_result: params.probeFailure ? 'probe_validation_failed' : 'polling_enabled',
      failure_reason: params.reason,
      is_healthy: true,
    });
    logger.info('Microsoft email delivery mode is polling', {
      providerId: params.providerId,
      tenant: params.tenant,
      probeFailure: Boolean(params.probeFailure),
      nextProbeAt,
    });
    return nextProbeAt;
  }

  async recordWebhookDeliveryMode(params: {
    providerId: string;
    tenant: string;
    reason: string;
  }): Promise<void> {
    const knex = await getAdminConnection();
    await tenantDb(knex, params.tenant).table('microsoft_email_provider_config')
      .where({ email_provider_id: params.providerId })
      .update({
        delivery_mode: 'webhook',
        webhook_silent_runs: 0,
        next_subscription_probe_at: null,
        updated_at: new Date().toISOString(),
      });
    await this.updateProviderConnectionStatus(params.providerId, params.tenant, 'connected', null);
    await this.updateHealthStatus(params.providerId, params.tenant, {
      subscription_status: 'healthy',
      last_renewal_result: 'webhook_enabled',
      failure_reason: null,
      is_healthy: true,
    });
    logger.info('Microsoft email delivery mode changed to webhook', {
      providerId: params.providerId,
      tenant: params.tenant,
    });
  }

  /**
   * Find providers that need renewal
   */
  private async findActiveMicrosoftProviders(
    tenantId?: string,
    providerId?: string,
    deliveryMode?: 'webhook' | 'polling'
  ): Promise<EmailProviderConfig[]> {
    const knex = await getAdminConnection();

    const providerRoot = tenantId
      ? tenantDb(knex, tenantId).table('email_providers as ep')
      : tenantDb(knex, PROVIDER_TENANT_DISCOVERY).unscoped(
          'email_providers as ep',
          'cross-tenant Microsoft email webhook renewal candidate discovery'
        );

    let query = providerRoot;
    if (tenantId) {
      tenantDb(knex, tenantId).tenantJoin(
        query,
        'microsoft_email_provider_config as mpc',
        'ep.id',
        'mpc.email_provider_id',
        {
          rootTenantColumn: 'ep.tenant',
        }
      );
    } else {
      query = tenantDb(knex, PROVIDER_TENANT_DISCOVERY).tenantJoin(
        query,
        'microsoft_email_provider_config as mpc',
        'ep.id',
        'mpc.email_provider_id',
        { rootTenantColumn: 'ep.tenant' }
      );
    }
    query = query
      .where('ep.provider_type', 'microsoft')
      .andWhere('ep.is_active', true)
      .whereNull('ep.inbound_paused_at');

    if (providerId) {
      query = query.andWhere('ep.id', providerId);
    }
    if (deliveryMode) {
      query = query.andWhere('mpc.delivery_mode', deliveryMode);
    }

    // Select all columns needed to construct EmailProviderConfig
    const rows = await query.select(
      'ep.id',
      'ep.tenant',
      'ep.provider_name',
      'ep.provider_type',
      'ep.mailbox',
      'ep.is_active',
      'ep.status',
      'ep.last_sync_at',
      'ep.error_message',
      'ep.created_at',
      'ep.updated_at',
      'mpc.webhook_subscription_id',
      'mpc.webhook_verification_token',
      'mpc.webhook_expires_at',
      'mpc.last_subscription_renewal',
      'mpc.delivery_mode',
      'mpc.last_webhook_delivery_at',
      'mpc.webhook_silent_runs',
      'mpc.next_subscription_probe_at',
      // Select all vendor config columns as an object if possible, or spread them
      // For simplicity, we'll select the raw columns and map them manually as needed by the adapter
      'mpc.client_id',
      'mpc.client_secret',
      'mpc.tenant_id',
      'mpc.access_token',
      'mpc.refresh_token',
      'mpc.token_expires_at',
      'mpc.folder_filters',
      'mpc.max_emails_per_sync',
      'mpc.microsoft_profile_id',
      'mpc.client_secret_ref'
    );

    return rows.map(row => this.mapRowToConfig(row));
  }

  /**
   * Process a single renewal candidate
   */
  private async processCandidate(
    config: EmailProviderConfig,
    lookAheadMinutes: number,
    forceRenewal: boolean
  ): Promise<RenewalResult> {
    logger.info(`Processing renewal for ${config.name} (${config.id})`, { 
      tenant: config.tenant,
      currentExpiry: config.webhook_expires_at 
    });

    try {
      const resolvedConfig = await buildMicrosoftEmailProviderConfig(config);
      const adapter = new MicrosoftGraphAdapter(resolvedConfig);

      try {
        await adapter.ensureTokenHealthy(TOKEN_REFRESH_LOOK_AHEAD_MINUTES);
        await recordTokenHealthOutcome({ providerId: config.id, tenant: config.tenant });
        await this.updateProviderConnectionStatus(config.id, config.tenant, 'connected', null);
      } catch (error: any) {
        await recordTokenHealthOutcome({
          providerId: config.id,
          tenant: config.tenant,
          error,
        });
        const message = error?.message || 'Microsoft token refresh failed';
        await this.updateProviderConnectionStatus(config.id, config.tenant, 'error', message);
        await this.updateHealthStatus(config.id, config.tenant, {
          subscription_status: 'error',
          last_renewal_result: 'failure',
          failure_reason: message,
          is_healthy: false,
        });
        throw error;
      }

      const deliveryMode = config.delivery_mode ||
        (config.webhook_subscription_id ? 'webhook' : 'polling');
      if (deliveryMode === 'polling') {
        const probeAt = config.next_subscription_probe_at
          ? new Date(config.next_subscription_probe_at).getTime()
          : 0;
        if (forceRenewal || probeAt <= Date.now()) {
          return await this.probeSubscription(adapter, config);
        }
        return {
          providerId: config.id,
          tenant: config.tenant,
          success: true,
          action: 'skipped',
        };
      }

      await adapter.cleanupOrphanedSubscriptions();
      const reconciliation = await this.reconcileMissedMessages(adapter, resolvedConfig, true);
      if (reconciliation.switchedToPolling) {
        return {
          providerId: config.id,
          tenant: config.tenant,
          success: true,
          action: 'skipped',
        };
      }

      const expiryMs = config.webhook_expires_at
        ? new Date(config.webhook_expires_at).getTime()
        : 0;
      const renewalDue = forceRenewal || !config.webhook_subscription_id ||
        expiryMs <= Date.now() + lookAheadMinutes * 60 * 1000;
      if (!renewalDue) {
        return {
          providerId: config.id,
          tenant: config.tenant,
          success: true,
          action: 'skipped',
          newExpiration: config.webhook_expires_at,
        };
      }

      // Case 1: No subscription ID -> Register new
      if (!config.webhook_subscription_id) {
        logger.info(`No subscription ID for ${config.id}, registering new webhook`);
        return await this.recreateSubscription(adapter, config);
      }

      // Case 2: Has subscription ID -> Try to renew
      try {
        await adapter.renewWebhookSubscription();
        
        await this.updateHealthStatus(config.id, config.tenant, {
          subscription_status: 'healthy',
          last_renewal_result: 'success',
          failure_reason: null,
          is_healthy: true,
        });

        return {
          providerId: config.id,
          tenant: config.tenant,
          success: true,
          action: 'renewed',
          newExpiration: adapter.getConfig().webhook_expires_at,
        };
      } catch (error: any) {
        if (this.isResourceNotFoundError(error)) {
          logger.warn(`Subscription not found (404) for ${config.id}, attempting to recreate`);
          return await this.recreateSubscription(adapter, config);
        }

        if (this.isInvalidSubscriptionExpirationError(error)) {
          logger.warn(
            `Subscription renewal rejected (400 ErrorInvalidParameter) for ${config.id}, attempting to recreate`
          );
          return await this.recreateSubscription(adapter, config);
        }
        
        throw error;
      }
    } catch (error: any) {
      logger.error(`Failed to renew/recreate subscription for ${config.id}`, describeMicrosoftGraphFailureForLog(error));
      await this.updateProviderConnectionStatus(
        config.id,
        config.tenant,
        'error',
        error?.message || 'Microsoft email maintenance failed'
      );
      
      await this.updateHealthStatus(config.id, config.tenant, {
        subscription_status: 'error',
        last_renewal_result: 'failure',
        failure_reason: error.message,
        is_healthy: false,
      });

      return {
        providerId: config.id,
        tenant: config.tenant,
        success: false,
        action: 'failed',
        error: error.message
      };
    }
  }

  /**
   * Recreate a missing or expired subscription
   */
  private async recreateSubscription(adapter: MicrosoftGraphAdapter, config: EmailProviderConfig): Promise<RenewalResult> {
    const nonPublicReason = getNonPublicWebhookUrlReason(config.webhook_notification_url);
    if (nonPublicReason) {
      logger.info('Microsoft webhook URL is not publicly reachable; using polling delivery', {
        providerId: config.id,
        tenant: config.tenant,
        reason: nonPublicReason,
      });
      return this.enterPollingMode(config, nonPublicReason);
    }

    await adapter.connect();
    if (adapter.isSharedOrDelegatedMailbox()) {
      const reason = 'Shared or delegated mailbox uses polling delivery';
      logger.info('Microsoft shared or delegated mailbox verified; using polling delivery', {
        providerId: config.id,
        tenant: config.tenant,
        reason,
      });
      return this.enterPollingMode(config, reason);
    }

    logger.info('Attempting to recreate Microsoft webhook subscription', {
      providerId: config.id,
      tenant: config.tenant,
    });

    const result = await adapter.initializeWebhook(config.webhook_notification_url!);
    
    if (!result.success) {
      if (result.errorKind === 'validation') {
        return this.enterPollingMode(config, result.error || 'Microsoft webhook endpoint validation failed');
      }
      throw new Error(result.error || 'Failed to initialize webhook');
    }

    await this.updateHealthStatus(config.id, config.tenant, {
      subscription_status: 'healthy',
      last_renewal_result: 'success',
      failure_reason: null,
      is_healthy: true,
    });

    return {
      providerId: config.id,
      tenant: config.tenant,
      success: true,
      action: 'recreated',
      newExpiration: adapter.getConfig().webhook_expires_at
    };
  }

  private async probeSubscription(
    adapter: MicrosoftGraphAdapter,
    config: EmailProviderConfig
  ): Promise<RenewalResult> {
    const nonPublicReason = getNonPublicWebhookUrlReason(config.webhook_notification_url);
    if (nonPublicReason) {
      logger.info('Microsoft webhook URL is not publicly reachable during probe; staying in polling delivery', {
        providerId: config.id,
        tenant: config.tenant,
        reason: nonPublicReason,
      });
      return this.enterPollingMode(config, nonPublicReason, true);
    }

    await adapter.connect();
    if (adapter.isSharedOrDelegatedMailbox()) {
      const reason = 'Shared or delegated mailbox uses polling delivery';
      logger.info('Microsoft shared or delegated mailbox verified during probe; staying in polling delivery', {
        providerId: config.id,
        tenant: config.tenant,
        reason,
      });
      return this.enterPollingMode(config, reason, false);
    }

    const result = await adapter.initializeWebhook(config.webhook_notification_url!);
    if (result.success) {
      await this.recordWebhookDeliveryMode({
        providerId: config.id,
        tenant: config.tenant,
        reason: 'subscription probe succeeded',
      });
      return {
        providerId: config.id,
        tenant: config.tenant,
        success: true,
        action: 'recreated',
        newExpiration: adapter.getConfig().webhook_expires_at,
      };
    }

    if (result.errorKind === 'validation') {
      return this.enterPollingMode(
        config,
        result.error || 'Microsoft webhook endpoint validation failed',
        true
      );
    }
    throw new Error(result.error || 'Microsoft subscription recovery probe failed');
  }

  private async enterPollingMode(
    config: EmailProviderConfig,
    reason: string,
    probeFailure = false
  ): Promise<RenewalResult> {
    await this.usePollingDelivery({
      providerId: config.id,
      tenant: config.tenant,
      reason,
      probeFailure,
    });
    return {
      providerId: config.id,
      tenant: config.tenant,
      success: true,
      action: 'skipped',
    };
  }

  /**
   * Public, bounded reconciliation entry point for the auth-failure recovery
   * path. Accepts an explicit `since` boundary (the provider's saved
   * `inbound_paused_at`) and preserves the internal algorithm's safety
   * margin, cursor lock, overflow handling, and durable ingress behavior.
   *
   * Unlike renewal candidates, the provider may still be ingestion-paused when
   * this runs — the recovery flow only clears the pause after this handoff is
   * durable — so the loader must not apply the paused gate.
   *
   * A single pass enqueues at most the per-pass cap; `moreRemaining` reports
   * whether Graph still holds unprocessed messages in the window so recovery
   * callers can loop until the paused interval is exhausted. `handedOffIds`
   * lets such callers treat previously handed-off messages as covered (the
   * off/shadow modes have no ingress ledger to read that from). Recovery
   * passes (explicit `since` and/or `handedOffIds`) only count monotonic
   * coverage markers — this recovery's own hand-offs, non-terminal ingress
   * rows, and settled legacy outcomes — so concurrent worker transitions
   * between passes can never make an un-handed-off message look covered.
   */
  async reconcileProviderMessages(params: {
    providerId: string;
    tenant: string;
    since: string | Date;
    handedOffIds?: Set<string>;
  }): Promise<{ queuedMessages: number; moreRemaining: boolean; enqueuedMessageIds: string[] }> {
    const config = await this.loadMicrosoftProviderIgnoringPauseGate(params.providerId, params.tenant);
    const resolvedConfig = await buildMicrosoftEmailProviderConfig(config);
    const adapter = new MicrosoftGraphAdapter(resolvedConfig);
    const result = await this.reconcileMissedMessages(
      adapter,
      resolvedConfig,
      false,
      new Date(params.since),
      params.handedOffIds
    );
    return {
      queuedMessages: result.queuedMessages,
      moreRemaining: Boolean(result.moreRemaining),
      enqueuedMessageIds: result.enqueuedMessageIds || [],
    };
  }

  /** Like findActiveMicrosoftProviders but tenant-scoped, exact-provider, and without the paused gate. */
  private async loadMicrosoftProviderIgnoringPauseGate(
    providerId: string,
    tenant: string
  ): Promise<EmailProviderConfig> {
    const knex = await getAdminConnection();
    const db = tenantDb(knex, tenant);
    const query = db.table('email_providers as ep');
    db.tenantJoin(
      query,
      'microsoft_email_provider_config as mpc',
      'ep.id',
      'mpc.email_provider_id',
      { rootTenantColumn: 'ep.tenant' }
    );
    const row = await query
      .where('ep.id', providerId)
      .andWhere('ep.provider_type', 'microsoft')
      .first(
        'ep.id',
        'ep.tenant',
        'ep.provider_name',
        'ep.provider_type',
        'ep.mailbox',
        'ep.is_active',
        'ep.status',
        'ep.last_sync_at',
        'ep.error_message',
        'ep.created_at',
        'ep.updated_at',
        'mpc.webhook_subscription_id',
        'mpc.webhook_verification_token',
        'mpc.webhook_expires_at',
        'mpc.last_subscription_renewal',
        'mpc.delivery_mode',
        'mpc.last_webhook_delivery_at',
        'mpc.webhook_silent_runs',
        'mpc.next_subscription_probe_at',
        'mpc.client_id',
        'mpc.client_secret',
        'mpc.tenant_id',
        'mpc.access_token',
        'mpc.refresh_token',
        'mpc.token_expires_at',
        'mpc.folder_filters',
        'mpc.max_emails_per_sync',
        'mpc.microsoft_profile_id',
        'mpc.client_secret_ref'
      );
    if (!row) {
      throw new Error(`Microsoft email provider ${providerId} not found for reconciliation`);
    }
    return this.mapRowToConfig(row);
  }

  private async reconcileMissedMessages(
    adapter: MicrosoftGraphAdapter,
    config: EmailProviderConfig,
    detectWebhookSilence: boolean,
    sinceOverride?: Date,
    handedOffIds?: Set<string>
  ): Promise<ReconciliationResult> {
    const knex = await getAdminConnection();
    const db = tenantDb(knex, config.tenant);
    const durableEnforce = getInboundDurableMode() === 'enforce';
    const reconciliationState = await db.table('microsoft_email_provider_config')
      .where({ email_provider_id: config.id })
      .first(
        'last_reconciliation_at',
        knex.raw('last_reconciliation_at::text as last_reconciliation_cursor')
      );
    const lastReconciliationMs = reconciliationState?.last_reconciliation_at
      ? new Date(reconciliationState.last_reconciliation_at).getTime() - RECONCILE_SAFETY_MARGIN_MS
      : Date.now() - RECONCILE_WINDOW_CAP_MS;
    // An explicit boundary (auth-pause recovery) keeps the same safety margin
    // but is NOT clamped by the renewal window cap: the recovery contract
    // requires the full paused interval to be reconciled, and multi-pass
    // paging (the recovery loop) plus durable dedupe make re-enqueueing safe.
    // The cap remains the default floor for renewal-driven reconciliation.
    const since = sinceOverride
      ? new Date(sinceOverride.getTime() - RECONCILE_SAFETY_MARGIN_MS)
      : new Date(Math.max(lastReconciliationMs, Date.now() - RECONCILE_WINDOW_CAP_MS));
    const maxCount = Math.max(
      1,
      Number(config.provider_config?.max_emails_per_sync || DEFAULT_RECONCILE_MAX_MESSAGES)
    );
    let fetchLimit = maxCount;
    let messages: Array<{ id: string; receivedDateTime?: string }> = [];
    let unprocessedMessages: Array<{ id: string; receivedDateTime?: string }> = [];
    const processedMessageIds = new Set<string>(handedOffIds || []);
    const checkedMessageIds = new Set<string>();
    // An auth-pause recovery pass (explicit `since` boundary and/or
    // caller-seeded handed-off ids) must decide "is this message covered?"
    // from markers that cannot regress under concurrent workers:
    //   - ids THIS recovery durably handed off (handedOffIds) — except where
    //     the durable ledger refutes the hand-off (the ingress row later
    //     transitioned to `terminal_failed`: the pipeline gave up, e.g.
    //     attempts burned against the dead credential),
    //   - ingress rows that are still owned by the durable pipeline
    //     (received/staging/retryable_failed/staged — never deleted, and a
    //     sweep will process them),
    //   - SETTLED legacy audit outcomes (success/skipped).
    // A `terminal_failed` ingress row is NOT a hand-off, and a legacy
    // 'processing'/'failed' row is not an import. Counting either as covered
    // could declare the interval exhausted (`moreRemaining: false`) while a
    // message was never durably handed off. Renewal passes keep the
    // historical any-row semantics.
    const recoveryPass = Boolean(sinceOverride) || Boolean(handedOffIds);

    // A capped oldest-first query can initially contain only messages from the
    // safety-margin overlap. Expand the read until either maxCount unprocessed
    // messages are visible or Graph is exhausted; otherwise the same processed
    // boundary batch could permanently hide newer overflow messages.
    while (true) {
      messages = await adapter.listMessagesReceivedSince(since, fetchLimit);
      const uncheckedMessageIds = messages
        .map((message) => message.id)
        .filter((messageId) => !checkedMessageIds.has(messageId));

      if (uncheckedMessageIds.length > 0) {
        const processedQuery = db.table('email_processed_messages')
          .where({ provider_id: config.id })
          .whereIn('message_id', uncheckedMessageIds);
        if (recoveryPass) {
          processedQuery.andWhere('processing_status', 'in', ['success', 'skipped']);
        }
        const processedRows = await processedQuery.select('message_id');
        // Durable mode: a message with a NON-TERMINAL ingress row has been
        // handed to the durable pipeline (received/staging = claimed by a
        // worker, retryable_failed = owned by its backoff + recovery sweep,
        // staged = settled) and must not be re-enqueued by reconciliation.
        // Recovery passes additionally treat a `terminal_failed` row as NOT
        // handed off — including revoking a seeded handedOffIds entry — and
        // revive it on re-hand-off so the explicit hand-off results in
        // processing.
        let handedOffRows: Array<{ ingress_key: string; status?: string }> = [];
        const terminalIngressIds = new Set<string>();
        try {
          handedOffRows = await db.table('inbound_email_ingress')
            .where({ tenant: config.tenant, provider_id: config.id })
            .whereIn('ingress_key', uncheckedMessageIds.map((id) => `message:${id}`))
            .select('ingress_key', 'status');
        } catch {
          // Ledger not available yet (pre-durable deploy): legacy dedupe only.
        }
        for (const messageId of uncheckedMessageIds) checkedMessageIds.add(messageId);
        for (const row of processedRows) processedMessageIds.add(String(row.message_id));
        for (const row of handedOffRows) {
          const key = String(row.ingress_key);
          if (!key.startsWith('message:')) continue;
          const messageId = key.slice('message:'.length);
          if (recoveryPass && String(row.status) === 'terminal_failed') {
            // The durable ledger refutes the hand-off: a terminal row will
            // never be processed, so a seeded handedOffIds entry must not
            // count as covered either.
            terminalIngressIds.add(messageId);
            continue;
          }
          processedMessageIds.add(messageId);
        }
        for (const messageId of terminalIngressIds) processedMessageIds.delete(messageId);
      }

      unprocessedMessages = messages
        .filter((message) => !processedMessageIds.has(message.id))
        .slice(0, maxCount);
      if (unprocessedMessages.length >= maxCount || messages.length < fetchLimit) break;
      fetchLimit *= 2;
    }

    const previousReconciliationMs = reconciliationState?.last_reconciliation_at
      ? new Date(reconciliationState.last_reconciliation_at).getTime()
      : null;
    const completedAt = new Date().toISOString();
    const completedAtMs = new Date(completedAt).getTime();
    // The pass stopped at the per-pass enqueue cap while Graph still listed a
    // full batch: more of the window may remain unprocessed. Multi-pass
    // recovery callers must sweep again; the renewal path simply relies on its
    // next scheduled run.
    const moreRemaining = unprocessedMessages.length >= maxCount && messages.length >= fetchLimit;
    const enqueuedMessageIds = unprocessedMessages.map((message) => message.id);
    let nextReconciliationAt = completedAt;
    if (moreRemaining) {
      const newestQueuedAtMs = Math.max(...unprocessedMessages.map((message) => {
        const receivedAtMs = message.receivedDateTime
          ? new Date(message.receivedDateTime).getTime()
          : NaN;
        return receivedAtMs;
      }));
      if (!Number.isFinite(newestQueuedAtMs)) {
        throw new Error('Cannot safely advance a capped Microsoft reconciliation batch without receivedDateTime');
      }

      // Keep the cursor at the newest queued message. The next query's safety
      // margin may replay this batch, but the processed-message expansion above
      // lets it reach overflow without ever advancing past unfetched mail.
      nextReconciliationAt = new Date(newestQueuedAtMs).toISOString();
    }
    const enqueueResult = await knex.transaction(async (trx) => {
      const transactionDb = tenantDb(trx, config.tenant);
      const lockedState = await transactionDb.table('microsoft_email_provider_config')
        .where({ email_provider_id: config.id })
        .forUpdate()
        .first(trx.raw('last_reconciliation_at::text as last_reconciliation_cursor'));
      const observedCursor = reconciliationState?.last_reconciliation_cursor || null;
      const lockedCursor = lockedState?.last_reconciliation_cursor || null;

      // This cursor belongs only to Graph reconciliation. Queue consumers also
      // advance email_providers.last_sync_at after ingestion, so that timestamp
      // cannot safely claim a polling window. Commit this dedicated cursor only
      // after every queue write succeeds so enqueue failures remain retryable.
      if (lockedCursor !== observedCursor) {
        return { claimed: false as const, queuedMessages: 0, silenceEvidenceCount: 0 };
      }

      let queuedMessages = 0;
      const silenceEvidenceMessageIds = new Set<string>();
      for (const message of unprocessedMessages) {
        // Durable path: persist the ingress pointer before the Redis handoff so
        // reconciliation never advances its cursor past an unstaged message.
        // Recovery passes revive a terminally failed row: a terminal row is
        // not a durable hand-off, and the explicit re-hand-off must result in
        // processing (see the recoveryPass coverage rules above).
        const durable = await persistIngressPointer({
          tenant: config.tenant,
          providerId: config.id,
          providerType: 'microsoft',
          reviveTerminal: recoveryPass,
          pointer: {
            providerType: 'microsoft',
            providerMessageId: message.id,
            extra: {
              subscriptionId: config.webhook_subscription_id || 'reconcile',
              resource: 'maintenance-reconcile',
              changeType: 'created',
              // Carried into the durable pointer so the staging worker can
              // advance `last_reconciliation_at` only after THIS message's
              // source is durably staged.
              reconcileReceivedAt: message.receivedDateTime ?? null,
            },
          },
        });
        if (durable.mode === 'enforce' && durable.ingressId) {
          // Enforce: the durable pipeline is authoritative; no V1 pointer.
          queuedMessages += 1;
        } else {
          // Off and shadow both keep the legacy V1 enqueue authoritative.
          await enqueueUnifiedInboundEmailQueueJob({
            tenantId: config.tenant,
            providerId: config.id,
            provider: 'microsoft',
            pointer: {
              subscriptionId: config.webhook_subscription_id || 'reconcile',
              messageId: message.id,
              resource: 'maintenance-reconcile',
              changeType: 'created',
            },
          });
          queuedMessages += 1;
        }

        const receivedAtMs = message.receivedDateTime
          ? new Date(message.receivedDateTime).getTime()
          : NaN;
        if (
          Number.isFinite(receivedAtMs) &&
          receivedAtMs <= completedAtMs &&
          (previousReconciliationMs === null || receivedAtMs > previousReconciliationMs)
        ) {
          silenceEvidenceMessageIds.add(message.id);
        }
      }

      // The Graph reconciliation cursor only ever advances past messages whose
      // SOURCE is durably staged, not merely queued. In enforce mode the
      // staging worker moves `last_reconciliation_at` to each staged message's
      // received time (GREATEST); this transaction only persists the durable
      // ingress pointers and never advances the cursor past an unstaged message.
      // A crash or staging failure therefore leaves the cursor untouched and
      // the message recoverable on the next reconcile pass. Off/shadow mode
      // keeps the legacy V1 enqueue authoritative and advances as before.
      if (!durableEnforce) {
        await transactionDb.table('microsoft_email_provider_config')
          .where({ email_provider_id: config.id })
          .update({
            last_reconciliation_at: nextReconciliationAt,
            updated_at: completedAt,
          });
      }

      return {
        claimed: true as const,
        queuedMessages,
        silenceEvidenceCount: silenceEvidenceMessageIds.size,
      };
    });

    if (!enqueueResult.claimed) {
      logger.info('Skipped an already-claimed Microsoft reconciliation window', {
        providerId: config.id,
        tenant: config.tenant,
        observedLastReconciliationAt: reconciliationState?.last_reconciliation_at || null,
      });
      // A cursor-lock mismatch means another actor moved/held the Graph
      // cursor during this pass: THIS pass handed off nothing and proves
      // nothing about coverage of the window it read. A recovery pass must
      // report remaining work so the multi-pass recovery caller keeps the
      // pause (or re-drives) instead of declaring the paused interval
      // exhausted over messages that were never handed off — the next pass
      // re-reads the cursor and picks up from the saved boundary. Renewal
      // passes keep the historical clean-skip semantics: their next
      // scheduled run re-covers the window.
      return {
        queuedMessages: 0,
        switchedToPolling: false,
        moreRemaining: recoveryPass ? true : false,
        enqueuedMessageIds: [],
      };
    }

    const { queuedMessages, silenceEvidenceCount } = enqueueResult;

    if (!detectWebhookSilence || silenceEvidenceCount === 0) {
      return { queuedMessages, switchedToPolling: false, moreRemaining, enqueuedMessageIds };
    }

    const silenceUpdate = db.table('microsoft_email_provider_config')
      .where({ email_provider_id: config.id })
      .andWhere('delivery_mode', 'webhook');
    if (reconciliationState?.last_reconciliation_at) {
      silenceUpdate.andWhere((query: any) => {
        query.whereNull('last_webhook_delivery_at')
          .orWhere('last_webhook_delivery_at', '<=', reconciliationState.last_reconciliation_at);
      });
    } else {
      silenceUpdate.whereNull('last_webhook_delivery_at');
    }

    // Increment in SQL so a webhook's atomic reset cannot be overwritten by a
    // stale read. The timestamp predicate makes an interceding delivery win.
    const updatedSilenceRows = await silenceUpdate.update({
      webhook_silent_runs: knex.raw('webhook_silent_runs + 1'),
      updated_at: completedAt,
    });
    if (Number(updatedSilenceRows) !== 1) {
      return { queuedMessages, switchedToPolling: false, moreRemaining, enqueuedMessageIds };
    }
    const latestSilenceState = await db.table('microsoft_email_provider_config')
      .where({ email_provider_id: config.id })
      .first('webhook_silent_runs');
    const silentRuns = Number(latestSilenceState?.webhook_silent_runs || 0);
    if (silentRuns < WEBHOOK_SILENT_RUN_THRESHOLD) {
      return { queuedMessages, switchedToPolling: false, moreRemaining, enqueuedMessageIds };
    }

    const nextProbeAt = new Date(Date.now() + SUBSCRIPTION_PROBE_INTERVAL_MS).toISOString();
    const pollingTransition = db.table('microsoft_email_provider_config')
      .where({ email_provider_id: config.id })
      .andWhere('delivery_mode', 'webhook')
      .andWhere('webhook_silent_runs', silentRuns);
    if (reconciliationState?.last_reconciliation_at) {
      pollingTransition.andWhere((query: any) => {
        query.whereNull('last_webhook_delivery_at')
          .orWhere('last_webhook_delivery_at', '<=', reconciliationState.last_reconciliation_at);
      });
    } else {
      pollingTransition.whereNull('last_webhook_delivery_at');
    }
    const transitionedRows = await pollingTransition.update({
      delivery_mode: 'polling',
      webhook_subscription_id: null,
      webhook_expires_at: null,
      webhook_silent_runs: 0,
      next_subscription_probe_at: nextProbeAt,
      updated_at: completedAt,
    });
    if (Number(transitionedRows) !== 1) {
      // A webhook reset or another mode transition won the race after the
      // increment. Never delete the subscription from stale state.
      return { queuedMessages, switchedToPolling: false, moreRemaining, enqueuedMessageIds };
    }

    const reason = `${silentRuns} reconciliation runs imported messages without a webhook delivery`;
    try {
      await adapter.deleteWebhookSubscription();
    } catch (error: any) {
      // The local subscription id is already cleared, so Graph can no longer
      // route accepted notifications to this provider. Its remote expiry is a
      // cleanup concern and must not make supported polling mode unhealthy.
      logger.warn('Failed to delete silent Microsoft webhook subscription', {
        providerId: config.id,
        tenant: config.tenant,
        ...describeMicrosoftGraphFailureForLog(error),
      });
    }
    await this.updateProviderConnectionStatus(config.id, config.tenant, 'connected', null);
    await this.updateHealthStatus(config.id, config.tenant, {
      subscription_status: 'polling',
      last_renewal_result: 'polling_enabled',
      failure_reason: reason,
      is_healthy: true,
    });
    logger.info('Microsoft email delivery mode is polling', {
      providerId: config.id,
      tenant: config.tenant,
      reason,
      nextProbeAt,
    });
    return { queuedMessages, switchedToPolling: true, moreRemaining, enqueuedMessageIds };
  }

  /**
   * Single writer for the provider card's connection status. Public so the
   * inbound consumer can surface a connect failure it is the only runtime to
   * see (a folder that cannot be resolved) instead of leaving the card green.
   */
  async updateProviderConnectionStatus(
    providerId: string,
    tenant: string,
    status: 'connected' | 'error',
    errorMessage: string | null
  ): Promise<void> {
    const knex = await getAdminConnection();
    const db = tenantDb(knex, tenant);

    if (status === 'error') {
      // The token-health failure may have just triggered the atomic
      // auth-failure auto-pause, which already wrote the curated
      // reconnect-required message. Overwriting it with the raw refresh-error
      // text would leak provider error bodies onto the provider row and bury
      // the actionable instruction.
      const current = await db.table('email_providers')
        .where({ id: providerId })
        .first('inbound_paused_at', 'inbound_pause_reason') as
        | { inbound_paused_at: string | null; inbound_pause_reason: string | null }
        | undefined;
      if (current?.inbound_paused_at && current.inbound_pause_reason === 'auth_failure') {
        logger.info('Skipping connection-status overwrite for auth-failure auto-paused provider', {
          providerId,
          tenant,
        });
        return;
      }
    }

    await db.table('email_providers')
      .where({ id: providerId })
      .update({
        status,
        error_message: errorMessage,
        updated_at: new Date().toISOString(),
      });
  }

  private isResourceNotFoundError(error: any): boolean {
    // Check for Graph API 404 structure
    if (error?.response?.status === 404) return true;
    if (error?.code === 'ResourceNotFound') return true;
    if (error?.message?.includes('ResourceNotFound')) return true;
    if (error?.message?.includes('Subscription not found')) return true;
    return false;
  }

  private isInvalidSubscriptionExpirationError(error: any): boolean {
    const status = error?.response?.status ?? error?.status;
    const code = error?.response?.data?.error?.code ?? error?.code;
    return status === 400 && code === 'ErrorInvalidParameter';
  }

  /** Single writer for `email_provider_health`; see the status writer above. */
  async updateHealthStatus(providerId: string, tenant: string, status: {
    subscription_status: string;
    last_renewal_result: string;
    failure_reason: string | null;
    is_healthy?: boolean;
  }): Promise<void> {
    try {
      const knex = await getAdminConnection();
      const scopedDb = tenantDb(knex, tenant);
      const now = new Date().toISOString();
      
      // Check if health row exists, if not create it
      const existing = await scopedDb.table('email_provider_health')
        .where('provider_id', providerId)
        .first();

      if (existing) {
        await scopedDb.table('email_provider_health')
          .where('provider_id', providerId)
          .update({
            ...status,
            last_renewal_attempt_at: now,
            updated_at: now
          });
      } else {
        await scopedDb.table('email_provider_health')
          .insert({
            provider_id: providerId,
            tenant: tenant, // Fixed: column name is 'tenant', not 'tenant_id'
            provider_type: 'microsoft', // We know it's microsoft here
            ...status,
            last_renewal_attempt_at: now,
            created_at: now,
            updated_at: now
          });
      }
    } catch (error) {
      logger.warn(`Failed to update health status for ${providerId}`, describeMicrosoftGraphFailureForLog(error));
    }
  }

  private getBaseUrl(): string {
    return getEmailWebhookBaseUrl();
  }

  private mapRowToConfig(row: any): EmailProviderConfig {
    const baseUrl = this.getBaseUrl();
    const webhookPath = row.provider_type === 'microsoft'
      ? '/api/email/webhooks/microsoft'
      : '/api/email/webhooks/google';

    return {
      id: row.id,
      tenant: row.tenant,
      name: row.provider_name,
      provider_type: row.provider_type || 'microsoft',
      mailbox: row.mailbox,
      folder_to_monitor: Array.isArray(row.folder_filters)
        ? row.folder_filters[0] || 'Inbox'
        : (() => { try { return JSON.parse(row.folder_filters || '[]')[0] || 'Inbox'; } catch { return 'Inbox'; } })(),
      active: row.is_active,
      webhook_notification_url: `${baseUrl}${webhookPath}`,
      webhook_subscription_id: row.webhook_subscription_id,
      webhook_verification_token: row.webhook_verification_token,
      webhook_expires_at: row.webhook_expires_at,
      last_subscription_renewal: row.last_subscription_renewal,
      delivery_mode: row.delivery_mode,
      last_webhook_delivery_at: row.last_webhook_delivery_at,
      webhook_silent_runs: row.webhook_silent_runs,
      next_subscription_probe_at: row.next_subscription_probe_at,
      connection_status: row.status || 'connected',
      last_connection_test: row.last_sync_at,
      connection_error_message: row.error_message,
      created_at: row.created_at,
      updated_at: row.updated_at,
      provider_config: {
        client_id: row.client_id,
        client_secret: row.client_secret,
        tenantId: row.tenant_id,
        access_token: row.access_token,
        refresh_token: row.refresh_token,
        token_expires_at: row.token_expires_at,
        folder_filters: row.folder_filters,
        max_emails_per_sync: row.max_emails_per_sync,
        microsoft_profile_id: row.microsoft_profile_id,
        client_secret_ref: row.client_secret_ref,
      }
    };
  }
}
