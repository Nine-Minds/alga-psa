import type { IOnlineMeeting, OnlineMeetingCaptureCode } from '@alga-psa/types';

// A meeting only becomes terminal `no_recording` after this much time has
// passed since the meeting ended with no artifacts found — attempt counts do
// not drive the terminal state (early empty webhook notifications while Teams
// is still processing must not exhaust the meeting's chances).
const RECORDING_BACKOFF_WINDOW_MS = 48 * 60 * 60 * 1000;

// A temporary error proves nothing about the recording, so it does not end the
// retries at 48h. This outlasts any realistic Microsoft outage and still ends.
const RECORDING_RETRY_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

// Bounded backoff pacing for repeated fetches (webhook retries + polling
// sweeps): 5m, 10m, 20m, 40m, ... capped at 6h between attempts.
const RECORDING_FETCH_BASE_INTERVAL_MS = 5 * 60 * 1000;
const RECORDING_FETCH_MAX_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Values the capture writes to `online_meetings.error_code`. When several apply
 * to one attempt, the first in this order is stored.
 */
export const ONLINE_MEETING_CAPTURE_CODES = [
  'recording_permission_denied',
  'transcript_access_disabled',
  'transcript_permission_denied',
  'meeting_not_found',
  'capture_temporarily_failed',
  'transcript_without_speaker_names',
] as const satisfies readonly OnlineMeetingCaptureCode[];

export function recordingFetchIntervalMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts, 20));
  return Math.min(
    RECORDING_FETCH_BASE_INTERVAL_MS * 2 ** exponent,
    RECORDING_FETCH_MAX_INTERVAL_MS,
  );
}

/**
 * Whether a fetch attempt is due for the meeting per the backoff schedule.
 * Used by the polling sweep so it does not hammer Graph on every pass.
 */
export function isRecordingFetchDue(
  meeting: Pick<IOnlineMeeting, 'recording_fetch_attempts' | 'last_fetch_at' | 'end_time'>,
  now: Date = new Date(),
): boolean {
  if (new Date(meeting.end_time).getTime() > now.getTime()) {
    return false;
  }
  if (!meeting.last_fetch_at) {
    return true;
  }
  const lastFetch = new Date(meeting.last_fetch_at).getTime();
  return now.getTime() >= lastFetch + recordingFetchIntervalMs(meeting.recording_fetch_attempts ?? 0);
}

export function hasRecordingWindowElapsed(
  meeting: Pick<IOnlineMeeting, 'end_time'>,
  now: Date = new Date(),
): boolean {
  return now.getTime() >= new Date(meeting.end_time).getTime() + RECORDING_BACKOFF_WINDOW_MS;
}

export function hasRecordingRetryLimitElapsed(
  meeting: Pick<IOnlineMeeting, 'end_time'>,
  now: Date = new Date(),
): boolean {
  return now.getTime() >= new Date(meeting.end_time).getTime() + RECORDING_RETRY_LIMIT_MS;
}
