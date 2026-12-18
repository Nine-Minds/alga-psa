'use client';

// Client-side analytics interface
// This file should be used by client components

// Re-export client-safe PostHog configuration
export { posthogConfig, isPostHogEnabled } from './config/posthog.config';
export { redactSecretQueryValues } from './lib/redactSecretUrls';

interface AnalyticsClientAdapter {
  capture: (event: string, properties?: Record<string, any>) => unknown;
  identify?: (userId: string, properties?: Record<string, any>) => unknown;
}

type QueuedAnalyticsCall =
  | { type: 'capture'; event: string; properties?: Record<string, any> }
  | { type: 'identify'; userId: string; properties?: Record<string, any> };

const MAX_QUEUED_EVENTS = 50;
let attachedClient: AnalyticsClientAdapter | null = null;
const pendingQueue: QueuedAnalyticsCall[] = [];

function resolveClient(): AnalyticsClientAdapter | null {
  if (attachedClient) return attachedClient;
  if (typeof window !== 'undefined' && (window as any).posthog) {
    return (window as any).posthog as AnalyticsClientAdapter;
  }
  return null;
}

function enqueueCall(entry: QueuedAnalyticsCall): void {
  if (pendingQueue.length >= MAX_QUEUED_EVENTS) {
    pendingQueue.shift();
  }
  pendingQueue.push(entry);
}

/**
 * Attach the dynamically-loaded PostHog client and flush any early capture /
 * identify calls queued prior to PostHog initialization.
 */
export function attachPostHogClient(client: AnalyticsClientAdapter | null): void {
  attachedClient = client;
  if (!client || pendingQueue.length === 0) return;
  const queued = pendingQueue.splice(0, pendingQueue.length);
  for (const item of queued) {
    try {
      if (item.type === 'capture') {
        client.capture(item.event, item.properties);
      } else if (item.type === 'identify' && client.identify) {
        client.identify(item.userId, item.properties);
      }
    } catch {
      // Never let deferred analytics replay crash app initialization.
    }
  }
}

export const analytics = {
  capture: (event: string, properties?: Record<string, any>, _userId?: string) => {
    const client = resolveClient();
    if (client) {
      client.capture(event, properties);
    } else if (typeof window !== 'undefined') {
      enqueueCall({ type: 'capture', event, properties });
    }
  },

  identify: (userId: string, properties?: Record<string, any>) => {
    const client = resolveClient();
    if (client?.identify) {
      client.identify(userId, properties);
    } else if (typeof window !== 'undefined') {
      enqueueCall({ type: 'identify', userId, properties });
    }
  },

  trackPerformance: (metricName: string, value: number, metadata?: Record<string, any>) => {
    const props = {
      metric_name: metricName,
      value,
      ...metadata,
    };
    const client = resolveClient();
    if (client) {
      client.capture('performance_metric', props);
    } else if (typeof window !== 'undefined') {
      enqueueCall({ type: 'capture', event: 'performance_metric', properties: props });
    }
  }
};

export class PerformanceTracker {
  private timers: Map<string, number> = new Map();

  startTimer(operationId: string): void {
    this.timers.set(operationId, Date.now());
  }

  endTimer(
    operationId: string,
    metricName: string,
    userId?: string,
    metadata?: Record<string, any>
  ): number | null {
    const startTime = this.timers.get(operationId);
    if (!startTime) return null;

    const duration = Date.now() - startTime;
    this.timers.delete(operationId);

    analytics.trackPerformance(metricName, duration, {
      ...metadata,
      unit: 'ms'
    });

    return duration;
  }
}

export const performanceTracker = new PerformanceTracker();

export function usePerformanceTracking(metricName: string, userId?: string) {
  return {
    trackEvent: (duration: number, metadata?: Record<string, any>) => {
      analytics.trackPerformance(metricName, duration, metadata);
    }
  };
}