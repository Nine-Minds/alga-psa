import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OnlineMeetingArtifactFailure } from '@alga-psa/types';

const captureMeetingArtifacts = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) => action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: {} }));
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: false }));
vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/clients/lib/onlineMeetingArtifactCapture', () => ({ captureMeetingArtifacts }));

import { refreshMeetingRecordings } from '../src/actions/onlineMeetingArtifactActions';

const failure = (overrides: Partial<OnlineMeetingArtifactFailure>): OnlineMeetingArtifactFailure => ({
  artifactType: 'recording',
  stage: 'list',
  status: 503,
  code: 'capture_temporarily_failed',
  permanent: false,
  message: 'failed',
  ...overrides,
});
const refusedTranscript = failure({
  artifactType: 'transcript',
  status: 403,
  code: 'transcript_access_disabled',
  permanent: true,
});

const refresh = (failures: OnlineMeetingArtifactFailure[], artifacts: unknown[] = []) => {
  const meeting = { meeting_id: 'meeting-1', artifacts };
  captureMeetingArtifacts.mockResolvedValue({ meeting, failures });
  return refreshMeetingRecordings('meeting-1') as Promise<any>;
};
const errorKey = (name: string) => `msp/schedule:errors.meetingArtifacts.${name}`;

beforeEach(() => vi.clearAllMocks());

describe('refreshMeetingRecordings', () => {
  it('returns the meeting when only the transcript is refused', async () => {
    expect(await refresh([refusedTranscript], [{ artifact_type: 'recording' }])).toMatchObject({ meeting_id: 'meeting-1' });
    expect(await refresh([refusedTranscript])).toMatchObject({ meeting_id: 'meeting-1' });
  });

  it.each([
    [403, 'graphForbidden'],
    [404, 'graphNotFound'],
    [429, 'graphThrottled'],
    [502, 'graphHttpStatus'],
    [null, 'refreshFailed'],
  ])('explains a recording download that failed with %s', async (status, key) => {
    const result = await refresh([failure({ stage: 'content', status })], [{ artifact_type: 'transcript' }]);
    expect(JSON.stringify(result)).toContain(errorKey(key));
  });

  it('explains a refused recording list only when nothing was saved', async () => {
    const refused = failure({ status: 403, code: 'recording_permission_denied', permanent: true });
    expect(JSON.stringify(await refresh([refused]))).toContain(errorKey('graphForbidden'));
    expect(await refresh([refused], [{ artifact_type: 'transcript' }])).toMatchObject({ meeting_id: 'meeting-1' });
  });

  it('asks to try again when Microsoft could not be reached', async () => {
    const result = await refresh(
      [failure({}), failure({ artifactType: 'transcript' })],
      [{ artifact_type: 'recording' }],
    );
    expect(JSON.stringify(result)).toContain(errorKey('refreshFailed'));
  });
});
