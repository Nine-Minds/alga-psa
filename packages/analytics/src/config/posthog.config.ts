/**
 * PostHog Configuration
 * 
 * How analytics behaves. Which project it reports to is a runtime setting:
 * see @alga-psa/core/posthogConnection.
 */

import { redactCaptureResult } from '../lib/redactSecretUrls';

export const posthogConfig = {
  // Default configuration
  defaultConfig: {
    capture_pageview: 'history_change' as const,
    capture_pageleave: true,
    capture_exceptions: true,
    autocapture: true,
    disable_session_recording: true,
    before_send: redactCaptureResult,
  },
  
  // Feature flags
  features: {
    sessionRecording: false,
    featureFlags: true,
    experiments: false,
  },
}

// Helper to check if usage statistics should be enabled
export function isPostHogEnabled(): boolean {
  // Check environment variable override
  // Using generic name so we can switch providers in the future
  if (process.env.ALGA_USAGE_STATS === 'false' ||
      process.env.NEXT_PUBLIC_ALGA_USAGE_STATS === 'false') {
    return false;
  }

  // Test runs are opt-in: they must never count against the production
  // PostHog quotas unless a suite explicitly asks for the real client.
  if (process.env.NODE_ENV === 'test') {
    return process.env.ALGA_USAGE_STATS === 'true';
  }

  // Usage statistics are enabled by default
  return true;
}