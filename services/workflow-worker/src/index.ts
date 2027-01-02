import { onQuoteSent } from '@alga-psa/opportunities/lib/quoteLifecycleHooks';
/**
 * Workflow Worker Entry Point
 *
 * This script initializes and starts a single workflow worker instance
 * and an HTTP server for health checks.
 */

import dotenv from 'dotenv';

// Load environment variables from .env file
dotenv.config();

import {
  initializeWorkflowRuntimeV2,
  registerWorkflowDocumentPreviewGenerator,
  registerWorkflowQuotePublication,
  registerWorkflowEmailProvider,
  registerWorkflowInAppNotificationEventPublisher,
} from '@alga-psa/workflows/runtime/worker';
import { WorkflowDataStoreSweepWorker } from '@alga-psa/workflows/workers';
import { WorkflowRuntimeV2EventStreamWorker } from './v2/WorkflowRuntimeV2EventStreamWorker.js';
import { WorkflowRuntimeV2TemporalWorker } from './v2/WorkflowRuntimeV2TemporalWorker.js';
import logger from '@alga-psa/core/logger';
import { closeAllRedisClients } from '@alga-psa/core/redis';
import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import { featureFlags } from '@alga-psa/core/server';
import { TenantEmailService, StaticTemplateProcessor, EmailProviderManager, warnOnceIfSystemEmailIntendedButMissing } from '@alga-psa/email';
// LEVERAGE: friction tenancy-server-barrel — the '@alga-psa/tenancy/server' barrel mixes next/auth-dependent and pure code; import the auth-free subpath.
import { buildTenantPortalUrl } from '@alga-psa/tenancy/lib/tenantPortalUrl';
import { coManagedWorkflowTicketSeam } from '@alga-psa/shared/lib/coManagedDelivery';
import { HealthServer } from './healthServer.js';
import { getWorkflowWorkerMetrics } from './metrics.js';
import { registerEnterpriseStorageProviders } from './registerEnterpriseStorageProviders.js';

async function startServices() {
  const healthServer = new HealthServer(undefined, getWorkflowWorkerMetrics().registry);
  try {
    // Start the health HTTP server before anything else so kubelet probes
    // (rewritten by the Istio sidecar to hit localhost:PORT/health) get a
    // response — 503 until the workers finish starting, 200 after.
    await healthServer.start();

    logger.info('[WorkflowWorker] Initializing services');
    const verbose =
      process.env.WORKFLOW_WORKER_VERBOSE === 'true' ||
      process.env.WORKFLOW_WORKER_VERBOSE === '1' ||
      process.env.WORKFLOW_WORKER_VERBOSE === 'yes';

    logger.info('[WorkflowWorker] Mode selection', {
      mode: 'v2',
      enableLegacy: false,
      enableV2: true,
      verbose,
      logLevel: process.env.LOG_LEVEL ?? null,
    });

    // Workflow activities run outside the Next.js server process, so register
    // the same PostHog-backed feature evaluator in this process as well.
    registerFeatureFlagChecker((flag, context) => featureFlags.isEnabled(flag, context));

    // CM L0c: install the co-managed write-admission resolver. Fails open: an image
    // whose co-managed packages do not resolve must still boot and write.
    try {
      const { installCoManagedWriteAdmission } = await import('@alga-psa/licensing/co-managed-write-admission');
      installCoManagedWriteAdmission();
    } catch (error) {
      logger.error('Failed to install co-managed write admission:', error);
    }

    // Workflow ticket mutations must go through the co-managed record-scope / field-redaction authority.
    // Reuse the shared registration (delivery seam + workflow-ticket seam); do not register by hand.
    // Keep this import inside startup so an unavailable provider leaves health reporting not-ready.
    // It also installs capability classification before the workflow runtime initializes.
    try {
      await import('@alga-psa/co-managed/deliveryRegistration');
    } catch (error) {
      logger.error('Failed to register the co-managed workflow ticket authority:', error);
    }
    // Fail closed: without the provider, retainWorkflowTicketAuthority refuses co-managed/unknown tenants,
    // so the worker must not report ready (/health stays 503 under this named entry).
    const authorityRegistered = coManagedWorkflowTicketSeam.hasProvider();
    healthServer.setWorker('co-managed-workflow-authority', authorityRegistered);
    if (!authorityRegistered) {
      logger.error('[WorkflowWorker] co-managed workflow ticket authority provider missing; worker will not report ready');
    }

    initializeWorkflowRuntimeV2();

    // Workflow actions resolve email integrations through a runtime registry.
    // The API server registers this during app bootstrap; the worker must do the same.
    // Warn (once, warn-only, never blocks boot) if mail looks intended but its credential is
    // missing. The worker otherwise reaches the system provider factory only on its first email.
    try {
      warnOnceIfSystemEmailIntendedButMissing();
    } catch {
      // never block boot
    }
    registerWorkflowQuotePublication(onQuoteSent);
    registerWorkflowEmailProvider({
      TenantEmailService: Object.assign(TenantEmailService, { resolveOutboundSenderForTenant: TenantEmailService.resolveOutboundSenderForTenant }) as any,
      StaticTemplateProcessor: StaticTemplateProcessor as any,
      EmailProviderManager: EmailProviderManager as any,
      buildTenantPortalUrl,
    });
    registerWorkflowInAppNotificationEventPublisher();
    registerWorkflowDocumentPreviewGenerator(async (documentId) => {
      const { generatePreviewsForDocument } = await import('@alga-psa/documents/lib/documentPreviewGenerator');
      return generatePreviewsForDocument(documentId);
    });

    await registerEnterpriseStorageProviders();

    const runtimeV2EventWorkerId = `runtime-v2-events-${Date.now()}`;
    const runtimeV2TemporalWorkerId = `runtime-v2-temporal-${Date.now()}`;
    const dataStoreSweepWorkerId = `data-store-sweep-${Date.now()}`;
    const runtimeV2EventWorker = new WorkflowRuntimeV2EventStreamWorker(runtimeV2EventWorkerId, getWorkflowWorkerMetrics());
    const runtimeV2TemporalWorker = new WorkflowRuntimeV2TemporalWorker(runtimeV2TemporalWorkerId);
    const dataStoreSweepWorker = new WorkflowDataStoreSweepWorker(dataStoreSweepWorkerId);
    logger.info('[WorkflowWorker] Starting runtime v2 workers', {
      runtimeV2EventWorkerId,
      runtimeV2TemporalWorkerId,
      dataStoreSweepWorkerId,
      consumerGroup: process.env.WORKFLOW_RUNTIME_V2_EVENT_CONSUMER_GROUP ?? 'workflow-runtime-v2',
      temporalAddress: process.env.TEMPORAL_ADDRESS ?? 'temporal-frontend.temporal.svc.cluster.local:7233',
      temporalNamespace: process.env.TEMPORAL_NAMESPACE ?? 'default',
    });
    await runtimeV2TemporalWorker.start();
    healthServer.setWorker('temporal', true);
    await runtimeV2EventWorker.start();
    healthServer.setWorker('eventStream', true);
    await dataStoreSweepWorker.start();
    healthServer.setWorker('dataStoreSweep', true);

    if (authorityRegistered) healthServer.markReady();
    if (authorityRegistered) {
      logger.info('[WorkflowWorker] All services started successfully');
    } else {
      logger.info('[WorkflowWorker] Services started but worker is NOT ready: co-managed workflow ticket authority is missing');
    }

    // Handle graceful shutdown
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    async function shutdown() {
      logger.info('[WorkflowWorker] Shutting down services...');
      await Promise.all([
        runtimeV2TemporalWorker.stop(),
        runtimeV2EventWorker.stop(),
        dataStoreSweepWorker.stop(),
        healthServer.stop(),
      ]);
      await closeAllRedisClients();
      process.exit(0);
    }
  } catch (error) {
    logger.error('[WorkflowWorker] Failed to start services:', error);
    await healthServer.stop().catch(() => undefined);
    process.exit(1);
  }
}

// Start all services; hosts and tests can await the complete boot lifecycle.
export const startup = startServices();
