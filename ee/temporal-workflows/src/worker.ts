import { registerConversationInboundAtBoot } from "./conversationInboundBoot.js";
import { Worker, NativeConnection, Runtime, bundleWorkflowCode } from "@temporalio/worker";
import { createLogger, format, transports } from "winston";
import * as activities from "./activities/non-authored-index.js";
import { initializeJobHandlersForWorker } from "./activities/job-activities.js";
import * as dotenv from "dotenv";
import { closeAllRedisClients } from "@alga-psa/core/redis";
import express from "express";
import {
  validateStartup,
  logConfiguration,
} from "./config/startupValidation.js";
import { setupSchedules } from "./schedules/setupSchedules.js";
import {
  AUTHORED_RUNTIME_TASK_QUEUE,
  getWorkerConfig,
  type WorkerConfig,
} from "./workerConfig.js";
import {
  reportWorkerHealth,
  startWorkerFailureWatchdog,
  type QueueWorker,
} from "./workerHealth.js";
import {
  registerInboundAuthPauseEventPublisher,
} from "@alga-psa/shared/services/email/inboundAuthPauseEventNotifier";
import {
  assertInboundAuthPauseNotifierRegistered,
} from "@alga-psa/shared/services/email/inboundAuthPauseNotifier";
import {
  assertInboundQuarantineNotifierRegistered,
} from "@alga-psa/shared/services/email/inboundQuarantine";
import {
  registerInboundQuarantineEventPublisher,
} from "@alga-psa/shared/services/email/inboundQuarantineEventNotifier";

// Load environment variables
dotenv.config();

// Configure logger
const logger = createLogger({
  level: process.env.LOG_LEVEL || "info",
  format: format.combine(
    format.timestamp(),
    format.errors({ stack: true }),
    format.json(),
  ),
  transports: [
    new transports.Console({
      format: format.combine(format.colorize(), format.simple()),
    }),
  ],
});

/** Time for the failure log line to flush before the process exits. */
const FAILURE_EXIT_GRACE_MS = 2_000;

interface RunningQueue extends QueueWorker {
  worker: Worker;
}

/** Set by the signal handlers so a draining worker is not mistaken for a dead one. */
let shuttingDown = false;
const isShuttingDown = () => shuttingDown;

/**
 * Create one worker per task queue into `queues`, which the health server
 * already reads: queues appear there as they come up.
 */
async function createWorkers(config: WorkerConfig, queues: RunningQueue[]): Promise<void> {
  logger.info("Connecting to Temporal", {
    address: config.temporalAddress,
    namespace: config.temporalNamespace,
  });

  const connection = await NativeConnection.connect({
    address: config.temporalAddress,
  });

  logger.info("Connected to Temporal successfully");

  // Every queue runs the same workflow code: bundle it once instead of once per queue.
  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: new URL("./workflows/non-authored-index.js", import.meta.url).pathname,
  });

  for (const taskQueue of config.taskQueues) {
    const worker = await Worker.create({
      connection,
      namespace: config.temporalNamespace,
      workflowBundle,
      activities,
      taskQueue,
      maxConcurrentActivityTaskExecutions:
        config.maxConcurrentActivityTaskExecutions,
      maxConcurrentWorkflowTaskExecutions:
        config.maxConcurrentWorkflowTaskExecutions,
      debugMode: process.env.NODE_ENV === "development",
    });

    logger.info("Worker created successfully", {
      taskQueue,
      maxConcurrentActivities: config.maxConcurrentActivityTaskExecutions,
      maxConcurrentWorkflows: config.maxConcurrentWorkflowTaskExecutions,
    });

    queues.push({ taskQueue, worker, getState: () => worker.getState() });
  }
}

/**
 * Handle graceful shutdown. Installed before any worker exists, and the SDK's
 * own signal handling is turned off (Runtime.install in main), so a signal
 * during boot is ours to act on instead of silently stopping the workers the
 * moment they start.
 */
function setupGracefulShutdown(queues: RunningQueue[], scheduleSetup: AbortController): void {
  const shutdownHandler = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    scheduleSetup.abort();
    logger.info(`Received ${signal}, shutting down gracefully...`);

    try {
      // A worker created but not yet run cannot be shut down; exiting drops it.
      await Promise.all(
        queues
          .filter(({ worker }) => worker.getState() === "RUNNING")
          .map(({ worker }) => worker.shutdown()),
      );
      await closeAllRedisClients();
      logger.info("Worker shutdown completed");
      process.exit(0);
    } catch (error) {
      logger.error("Error during worker shutdown", {
        error: error instanceof Error ? error.message : "Unknown error",
      });
      process.exit(1);
    }
  };

  process.on("SIGINT", () => shutdownHandler("SIGINT"));
  process.on("SIGTERM", () => shutdownHandler("SIGTERM"));

  // Handle uncaught exceptions and unhandled rejections
  process.on("uncaughtException", (error) => {
    logger.error("Uncaught exception", {
      error: error.message,
      stack: error.stack,
    });
    process.exit(1);
  });

  process.on("unhandledRejection", (reason, promise) => {
    logger.error("Unhandled rejection", { reason, promise });
    process.exit(1);
  });
}

/**
 * A worker that dies leaves its queue with no poller while the process, and
 * therefore the pod, looks fine. Exit so the orchestrator restarts everything;
 * Temporal keeps the queued tasks until the new pollers arrive.
 */
function startFailureWatchdog(queues: RunningQueue[]): void {
  startWorkerFailureWatchdog(queues, {
    isShuttingDown,
    onFailure: (dead, report) => {
      logger.error("Temporal worker died; exiting so the process is restarted", {
        deadQueues: dead.map((queue) => queue.taskQueue),
        queues: report.queues,
      });
      setTimeout(() => process.exit(1), FAILURE_EXIT_GRACE_MS).unref();
    },
  });
}

/**
 * Health check endpoint for Kubernetes, started before boot so a slow boot
 * reads as live but not ready instead of as a refused connection. Liveness
 * fails once any worker has died; readiness fails unless every configured
 * queue is being polled.
 */
function startHealthCheck(queues: RunningQueue[]): void {
  if (process.env.ENABLE_HEALTH_CHECK === "true") {
    const app = express();
    const port = process.env.HEALTH_CHECK_PORT || 8080;

    app.get("/health", (req: any, res: any) => {
      const report = reportWorkerHealth(queues, isShuttingDown());
      res.status(report.live ? 200 : 503).json({
        status: report.live ? "healthy" : "unhealthy",
        timestamp: new Date().toISOString(),
        worker: report.live ? "running" : "failed",
        queues: report.queues,
      });
    });

    app.get("/ready", (req: any, res: any) => {
      const report = reportWorkerHealth(queues, isShuttingDown());
      res.status(report.ready ? 200 : 503).json({
        status: report.ready ? "ready" : "not-ready",
        timestamp: new Date().toISOString(),
        worker: report.ready ? "ready" : "not-ready",
        queues: report.queues,
      });
    });

    app.listen(port, () => {
      logger.info(`Health check server listening on port ${port}`);
    });
  }
}

/**
 * Main function to start the worker
 */
async function main(): Promise<void> {
  const scheduleSetup = new AbortController();
  try {
    logger.info("Starting Temporal worker for non-authored/domain workflows");

    // The SDK otherwise installs its own SIGTERM handler, which swallows a
    // signal that arrives during boot and stops every worker as it starts.
    Runtime.install({ shutdownSignals: [] });
    const queues: RunningQueue[] = [];
    setupGracefulShutdown(queues, scheduleSetup);
    startHealthCheck(queues);

    // This runtime executes the Microsoft webhook-maintenance activities that
    // can perform the atomic auth-failure auto-pause, but it cannot load the
    // @alga-psa/notifications vertical's UI-facing action modules: publish
    // the pause on the event bus and let the server-side subscriber deliver
    // the admin notifications (same hand-off as MAINTENANCE_JOB_REQUESTED).
    registerInboundAuthPauseEventPublisher();
    assertInboundAuthPauseNotifierRegistered("ee/temporal-workflows/worker");

    await registerConversationInboundAtBoot();

    // Same hand-off for quarantined inbound email (row persisted in-process).
    registerInboundQuarantineEventPublisher();
    assertInboundQuarantineNotifierRegistered("ee/temporal-workflows/worker");

    // CM L0c: install the co-managed write-admission resolver. Fails open: an image
    // whose co-managed packages do not resolve must still boot and write.
    try {
      const { installCoManagedWriteAdmission } = await import('@alga-psa/licensing/co-managed-write-admission');
      installCoManagedWriteAdmission();
    } catch (error) {
      logger.error('Failed to install co-managed write admission:', error);
    }

    // Register the billing catalog context loader so co-managed-seat decisions made here (the trial path
    // through isCoManagedPurchaseSurfaceOpen) follow the DB catalog like the web server. Fails open: without
    // it the gate falls back to the legacy STRIPE_CO_MANAGED_USER_PRICE_ID env var.
    try {
      await import('@ee/lib/stripe/offerCatalog/workerRegistration');
    } catch (error) {
      logger.error('Failed to register the billing catalog context loader:', error);
    }

    try {
      await import('@ee/lib/integrations/marketplace/spreadsheetImportWorkerRegistration');
    } catch (error) {
      logger.error('Failed to register the marketplace spreadsheet applier:', error);
    }

    // Run startup validations
    try {
      await validateStartup();
      logConfiguration();
    } catch (error) {
      logger.error("Startup validation failed:", error);
      process.exit(1);
    }

    // Warn (once, warn-only) when mail looks intended but its credential is missing. This worker
    // otherwise reaches the system provider factory only on its first email. Never blocks boot.
    try {
      const { warnOnceIfSystemEmailIntendedButMissing } = await import('@alga-psa/email');
      warnOnceIfSystemEmailIntendedButMissing();
    } catch (error) {
      logger.warn("Could not check system email configuration:", error);
    }

    // Initialize job handlers for the generic job workflow
    try {
      await initializeJobHandlersForWorker();
      logger.info("Job handlers initialized successfully");
    } catch (error) {
      logger.error("Failed to initialize job handlers:", error);
      process.exit(1);
    }

    // Get configuration
    const config = getWorkerConfig();
    logger.info("Worker configuration", config);
    logger.info("Authored runtime queue ownership", {
      authoredQueue: AUTHORED_RUNTIME_TASK_QUEUE,
      owner: "workflow-worker",
      temporalWorkerOwnsAuthoredQueue: false,
    });

    await createWorkers(config, queues);
    if (shuttingDown) return;

    startFailureWatchdog(queues);

    queues.forEach(({ taskQueue }) =>
      logger.info("Worker starting...", { taskQueue }),
    );

    const pollers = queues.map(({ worker }) => worker.run());
    // Schedule convergence and the all-tenant backfill can outlast startup.
    void setupSchedules(scheduleSetup.signal).catch((error) => {
      logger.error("Schedule setup failed", { error });
    });
    await Promise.all(pollers);
  } catch (error) {
    logger.error("Failed to start worker", {
      error: error instanceof Error ? error.message : "Unknown error",
      stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  } finally {
    scheduleSetup.abort();
  }
}

// Start the worker if this file is executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error("Worker failed to start:", error);
    process.exit(1);
  });
}

export { main as startWorker };
