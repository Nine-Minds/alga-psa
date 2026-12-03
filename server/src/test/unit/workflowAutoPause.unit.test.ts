import { describe, expect, it } from 'vitest';

import {
  buildAutoPauseStatePatch,
  computeAutoPauseDecision,
  DEFAULT_AUTO_PAUSE_MIN_RUNS,
  DEFAULT_AUTO_PAUSE_THRESHOLD
} from '@alga-psa/workflows/persistence';

describe('computeAutoPauseDecision', () => {
  it('pauses once the failure rate reaches the configured threshold', () => {
    const decision = computeAutoPauseDecision({
      threshold: 0.5,
      minRuns: 4,
      finishedCount: 4,
      failedCount: 2
    });

    expect(decision.shouldPause).toBe(true);
    expect(decision.failureRate).toBe(0.5);
    expect(decision.threshold).toBe(0.5);
    expect(decision.minRuns).toBe(4);
  });

  it('does not pause while the failure rate stays under the threshold', () => {
    const decision = computeAutoPauseDecision({
      threshold: 0.5,
      minRuns: 4,
      finishedCount: 4,
      failedCount: 1
    });

    expect(decision.shouldPause).toBe(false);
    expect(decision.failureRate).toBe(0.25);
  });

  it('does not pause before the minimum number of finished runs, whatever the rate', () => {
    const decision = computeAutoPauseDecision({
      threshold: 0.5,
      minRuns: 10,
      finishedCount: 3,
      failedCount: 3
    });

    expect(decision.shouldPause).toBe(false);
    expect(decision.failureRate).toBe(1);
    expect(decision.finishedCount).toBe(3);
  });

  it('applies the defaults when threshold and minimum runs are not stored', () => {
    const atDefault = computeAutoPauseDecision({
      threshold: null,
      minRuns: null,
      finishedCount: DEFAULT_AUTO_PAUSE_MIN_RUNS,
      failedCount: 5
    });

    expect(atDefault.threshold).toBe(DEFAULT_AUTO_PAUSE_THRESHOLD);
    expect(atDefault.minRuns).toBe(DEFAULT_AUTO_PAUSE_MIN_RUNS);
    expect(atDefault.shouldPause).toBe(true);

    // One run short of the default window is not enough evidence.
    const belowDefaultWindow = computeAutoPauseDecision({
      threshold: null,
      minRuns: null,
      finishedCount: DEFAULT_AUTO_PAUSE_MIN_RUNS - 1,
      failedCount: DEFAULT_AUTO_PAUSE_MIN_RUNS - 1
    });

    expect(belowDefaultWindow.shouldPause).toBe(false);
  });

  it('reads Postgres decimal thresholds that arrive as strings, and ignores unusable ones', () => {
    expect(computeAutoPauseDecision({
      threshold: '0.30',
      minRuns: 5,
      finishedCount: 5,
      failedCount: 2
    })).toMatchObject({ shouldPause: true, threshold: 0.3 });

    // 0, negative, above 1 and non-numeric thresholds would disable or never
    // trigger the feature; fall back to the documented default instead.
    for (const threshold of [0, -1, 2, 'abc']) {
      expect(computeAutoPauseDecision({
        threshold,
        minRuns: 2,
        finishedCount: 2,
        failedCount: 1
      }).threshold).toBe(DEFAULT_AUTO_PAUSE_THRESHOLD);
    }
  });

  it('treats a minimum below one as unset rather than pausing on a single failure', () => {
    const decision = computeAutoPauseDecision({
      threshold: 0.5,
      minRuns: 0,
      finishedCount: 1,
      failedCount: 1
    });

    expect(decision.minRuns).toBe(DEFAULT_AUTO_PAUSE_MIN_RUNS);
    expect(decision.shouldPause).toBe(false);
  });
});

describe('buildAutoPauseStatePatch', () => {
  it('reopens the window and clears the reason when a workflow is resumed', () => {
    const patch = buildAutoPauseStatePatch({
      wasPaused: true,
      nextPaused: false,
      wasEnabled: true,
      nextEnabled: true,
      now: '2026-12-02T10:00:00.000Z'
    });

    expect(patch).toEqual({
      auto_pause_eval_from: '2026-12-02T10:00:00.000Z',
      auto_paused_at: null,
      auto_pause_details: null
    });
  });

  it('reopens the window when the toggle is switched on, keeping any recorded reason', () => {
    const patch = buildAutoPauseStatePatch({
      wasPaused: false,
      nextPaused: false,
      wasEnabled: false,
      nextEnabled: true,
      now: '2026-12-02T10:00:00.000Z'
    });

    expect(patch).toEqual({ auto_pause_eval_from: '2026-12-02T10:00:00.000Z' });
  });

  it('leaves the window alone for unrelated edits, pausing, and an already-enabled toggle', () => {
    // Editing other settings while active.
    expect(buildAutoPauseStatePatch({ wasPaused: false, nextPaused: false, wasEnabled: true, nextEnabled: true })).toEqual({});
    // Pausing: the window only matters once the workflow runs again.
    expect(buildAutoPauseStatePatch({ wasPaused: false, nextPaused: true, wasEnabled: true, nextEnabled: true })).toEqual({});
    // Switching the toggle off.
    expect(buildAutoPauseStatePatch({ wasPaused: false, nextPaused: false, wasEnabled: true, nextEnabled: false })).toEqual({});
    // Missing/NULL columns on a pre-existing row behave like false.
    expect(buildAutoPauseStatePatch({})).toEqual({});
  });

  it('prefers the resume reset when a resume and an enable arrive together', () => {
    const patch = buildAutoPauseStatePatch({
      wasPaused: true,
      nextPaused: false,
      wasEnabled: false,
      nextEnabled: true,
      now: '2026-12-02T10:00:00.000Z'
    });

    expect(patch).toEqual({
      auto_pause_eval_from: '2026-12-02T10:00:00.000Z',
      auto_paused_at: null,
      auto_pause_details: null
    });
  });
});
