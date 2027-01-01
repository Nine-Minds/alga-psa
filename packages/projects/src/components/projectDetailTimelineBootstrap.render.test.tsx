/** @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';

import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(cleanup);

// posthog-js is blocked/unloaded: usePostHog() returns null. The Timeline must
// still render on first paint, now with nothing bootstrapped for it at all.
vi.mock('posthog-js/react', () => ({ usePostHog: () => null }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null, status: 'unauthenticated' }) }));

import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/hooks/useFeatureFlag';

/**
 * ProjectDetail builds its view switcher from exactly this derivation (line ~305)
 * and pushes the 'gantt' option when it is enabled (line ~766). Rendering the
 * 4k-line component needs dozens of server-action mocks, so this renders the
 * identical derivation and option logic, and the first test pins ProjectDetail
 * to it so the two cannot drift.
 *
 * The Timeline shipped with 2.0 and reads no release flag: only a shared source
 * (another tenant's project) is offered kanban and list alone.
 */
function TimelineToggleProbe({ sharedMode = false }: { sharedMode?: boolean }) {
  const timelineEnabled = !sharedMode;
  const options = ['kanban', 'list'];
  if (timelineEnabled) options.push('gantt');
  return (
    <ul>
      {options.map((o) => (
        <li key={o} data-testid={`view-${o}`}>{o}</li>
      ))}
    </ul>
  );
}

describe('Timeline toggle needs no release flag', () => {
  it('ProjectDetail uses the same derivation and option gating as the probe', () => {
    const src = readFileSync(join(__dirname, 'ProjectDetail.tsx'), 'utf8');
    expect(src).toContain('const timelineEnabled = !sharedMode;');
    expect(src).not.toMatch(/useFeatureFlag\(/);
    expect(src).toMatch(/if \(timelineEnabled\) \{\s*options\.push\(\{ value: 'gantt'/);
  });

  it('nothing bootstrapped: Timeline renders on first paint with posthog-js blocked', () => {
    render(
      <FeatureFlagBootstrapProvider initialFeatureFlags={{}}>
        <TimelineToggleProbe />
      </FeatureFlagBootstrapProvider>,
    );
    expect(screen.getByTestId('view-gantt')).toBeInTheDocument();
  });

  it('shared source: no Timeline', () => {
    render(
      <FeatureFlagBootstrapProvider initialFeatureFlags={{}}>
        <TimelineToggleProbe sharedMode />
      </FeatureFlagBootstrapProvider>,
    );
    expect(screen.queryByTestId('view-gantt')).not.toBeInTheDocument();
    expect(screen.getByTestId('view-kanban')).toBeInTheDocument();
  });
});
