import { describe, expect, it } from 'vitest';
import { summarizeRecordingCaptureHealth } from '../recordingCaptureHealth';

const NOW = new Date('2026-12-29T18:00:00.000Z');
const row = (error_code: string | null, hoursAgo: number) => ({
  error_code,
  last_fetch_at: new Date(NOW.getTime() - hoursAgo * 60 * 60 * 1000),
});

describe('summarizeRecordingCaptureHealth', () => {
  it('reports a recent refusal with how many meetings it affected', () => {
    expect(summarizeRecordingCaptureHealth([
      row('transcript_access_disabled', 5),
      row('transcript_access_disabled', 2),
      row(null, 20),
    ], NOW)).toEqual({
      reason: 'transcript_access_disabled',
      affectedMeetings: 2,
      lastSeenAt: '2026-12-29T16:00:00.000Z',
    });
  });

  it('clears once a later meeting was fetched without a refusal', () => {
    expect(summarizeRecordingCaptureHealth([
      row('transcript_access_disabled', 5),
      row(null, 1),
    ], NOW)).toBeNull();
  });

  it('a later outage or deleted meeting does not hide the refusal', () => {
    expect(summarizeRecordingCaptureHealth([
      row('capture_temporarily_failed', 1),
      row('meeting_not_found', 2),
      row('transcript_access_disabled', 3),
    ], NOW)?.reason).toBe('transcript_access_disabled');
  });

  it('forgets refusals older than seven days', () => {
    expect(summarizeRecordingCaptureHealth([row('transcript_access_disabled', 7 * 24 + 1)], NOW)).toBeNull();
  });

  it('reports missing speaker names while recent transcripts were stored without them', () => {
    expect(summarizeRecordingCaptureHealth([
      row(null, 1),
      row('transcript_without_speaker_names', 4),
    ], NOW)?.reason).toBe('speaker_attribution_disabled');
    // A transcript without names proves that access itself is on again.
    expect(summarizeRecordingCaptureHealth([
      row('transcript_without_speaker_names', 1),
      row('transcript_access_disabled', 4),
    ], NOW)?.reason).toBe('speaker_attribution_disabled');
  });

  it('is quiet when there is nothing to report', () => {
    expect(summarizeRecordingCaptureHealth([], NOW)).toBeNull();
    expect(summarizeRecordingCaptureHealth([{ error_code: null, last_fetch_at: null }], NOW)).toBeNull();
  });
});
