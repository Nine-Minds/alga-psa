import type { OnlineMeetingCaptureCode } from '@alga-psa/types';

export const RECORDING_CAPTURE_HEALTH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const REFUSAL_CODES = [
  'recording_permission_denied',
  'transcript_access_disabled',
  'transcript_permission_denied',
] as const satisfies readonly OnlineMeetingCaptureCode[];

export type RecordingCaptureProblem = (typeof REFUSAL_CODES)[number] | 'speaker_attribution_disabled';

export interface RecordingCaptureRow {
  error_code: string | null;
  last_fetch_at: Date | string | null;
}

export interface RecordingCaptureHealth {
  reason: RecordingCaptureProblem;
  affectedMeetings: number;
  lastSeenAt: string;
}

/**
 * What Microsoft currently refuses, read from the last fetch of each recent
 * meeting. The newest attempt that says anything about access decides, so the
 * warning goes away once a later meeting is fetched without a refusal. Temporary
 * errors and deleted meetings say nothing about the tenant's settings.
 */
export function summarizeRecordingCaptureHealth(
  rows: RecordingCaptureRow[],
  now: Date = new Date(),
): RecordingCaptureHealth | null {
  const recent = rows
    .map((row) => ({ code: row.error_code, at: row.last_fetch_at ? new Date(row.last_fetch_at).getTime() : Number.NaN }))
    .filter((row) => row.at >= now.getTime() - RECORDING_CAPTURE_HEALTH_WINDOW_MS)
    .sort((left, right) => right.at - left.at);

  const describe = (code: string, reason: RecordingCaptureProblem): RecordingCaptureHealth | null => {
    const matching = recent.filter((row) => row.code === code);
    return matching.length > 0
      ? { reason, affectedMeetings: matching.length, lastSeenAt: new Date(matching[0].at).toISOString() }
      : null;
  };

  for (const { code } of recent) {
    const refusal = REFUSAL_CODES.find((candidate) => candidate === code);
    if (refusal) {
      return describe(refusal, refusal);
    }
    if (code === null || code === 'transcript_without_speaker_names') {
      break;
    }
  }
  return describe('transcript_without_speaker_names', 'speaker_attribution_disabled');
}
