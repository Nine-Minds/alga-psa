/* @vitest-environment node */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IOnlineMeeting, IOnlineMeetingArtifact } from '@alga-psa/types';
import {
  captureMeetingArtifacts,
  fetchAndPersistMeetingArtifacts,
  isRecordingFetchDue,
  recordingFetchIntervalMs,
} from './onlineMeetingArtifactCapture';

function meeting(overrides: Partial<IOnlineMeeting> = {}): IOnlineMeeting {
  const now = new Date('2026-06-01T10:00:00.000Z');
  return {
    tenant: 'tenant-1',
    meeting_id: 'meeting-1',
    provider: 'teams',
    provider_meeting_id: 'provider-meeting-1',
    provider_event_id: 'event-1',
    organizer_upn: 'organizer@example.com',
    organizer_user_id: 'organizer-user-1',
    subject: 'Support Review',
    join_url: 'https://teams.example/join',
    start_time: new Date('2026-06-01T09:00:00.000Z'),
    end_time: new Date('2026-06-01T09:30:00.000Z'),
    status: 'ended',
    error_code: null,
    recording_fetch_attempts: 0,
    last_fetch_at: null,
    appointment_request_id: null,
    interaction_id: 'interaction-1',
    schedule_entry_id: null,
    created_by: 'creator-1',
    created_at: now,
    updated_at: now,
    artifacts: [],
    ...overrides,
  };
}

function artifact(overrides: Partial<IOnlineMeetingArtifact> = {}): IOnlineMeetingArtifact {
  const now = new Date('2026-06-01T10:00:00.000Z');
  return {
    tenant: 'tenant-1',
    artifact_id: overrides.artifact_id ?? `artifact-${overrides.provider_artifact_id ?? '1'}`,
    meeting_id: 'meeting-1',
    artifact_type: 'recording',
    provider_artifact_id: 'recording-1',
    content_url: 'https://graph.example/recording',
    document_id: null,
    file_id: null,
    created_date_time: new Date('2026-06-01T09:35:00.000Z'),
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function createDeps(options: {
  currentMeeting?: IOnlineMeeting;
  artifacts?: IOnlineMeetingArtifact[];
  fetchedArtifacts?: Array<any>;
  downloadRecordings?: boolean;
  exposeRecordingsInPortal?: boolean;
  createTranscriptDocument?: ReturnType<typeof vi.fn>;
  downloadRecording?: ReturnType<typeof vi.fn>;
}) {
  const currentMeeting = options.currentMeeting ?? meeting();
  const artifacts = options.artifacts ?? [];
  const createTranscriptDocument = options.createTranscriptDocument ?? vi.fn(async () => 'doc-new');
  const downloadRecording = options.downloadRecording ?? vi.fn(async () => 'file-new');
  const updates: any[] = [];

  return {
    artifacts,
    updates,
    deps: {
      getMeeting: vi.fn(async () => ({ ...currentMeeting, artifacts })),
      listArtifacts: vi.fn(async () => artifacts),
      upsertArtifact: vi.fn(async (_meetingId: string, input: any) => {
        const existing = artifacts.find((row) =>
          row.artifact_type === input.artifact_type &&
          row.provider_artifact_id === input.provider_artifact_id,
        );
        if (existing) {
          Object.assign(existing, input, { updated_at: new Date('2026-06-01T11:00:00.000Z') });
          return existing;
        }
        const row = artifact({
          artifact_id: `artifact-${artifacts.length + 1}`,
          artifact_type: input.artifact_type,
          provider_artifact_id: input.provider_artifact_id,
          content_url: input.content_url,
          document_id: input.document_id,
          file_id: input.file_id,
          created_date_time: input.created_date_time,
        });
        artifacts.push(row);
        return row;
      }),
      updateMeeting: vi.fn(async (_meetingId: string, input: any) => {
        updates.push(input);
        return { ...currentMeeting, ...input, artifacts };
      }),
      isEnterpriseEdition: vi.fn(() => true),
      fetchArtifacts: vi.fn(async () => options.fetchedArtifacts ?? []),
      loadSettings: vi.fn(async () => ({
        downloadRecordings: options.downloadRecordings ?? false,
        exposeRecordingsInPortal: options.exposeRecordingsInPortal ?? false,
      })),
      loadMeetingEntity: vi.fn(async () => ({ clientId: 'client-1', contactNameId: 'contact-1' })),
      createTranscriptDocument,
      downloadRecording,
      revalidate: vi.fn(),
      now: () => new Date('2026-06-01T12:00:00.000Z'),
    },
  };
}

describe('online meeting artifact capture', () => {
  it('T052/T053/T059 upserts multiple recordings and transcripts idempotently and marks recording_ready', async () => {
    const harness = createDeps({
      fetchedArtifacts: [
        { artifactType: 'recording', providerArtifactId: 'rec-1', contentUrl: 'https://graph/rec-1', createdDateTime: '2026-06-01T09:35:00.000Z' },
        { artifactType: 'recording', providerArtifactId: 'rec-2', contentUrl: 'https://graph/rec-2', createdDateTime: '2026-06-01T09:36:00.000Z' },
        { artifactType: 'transcript', providerArtifactId: 'tr-1', contentUrl: 'https://graph/tr-1', createdDateTime: '2026-06-01T09:37:00.000Z', transcriptContent: 'WEBVTT tr1' },
        { artifactType: 'transcript', providerArtifactId: 'tr-2', contentUrl: 'https://graph/tr-2', createdDateTime: '2026-06-01T09:38:00.000Z', transcriptContent: 'WEBVTT tr2' },
      ],
    });

    await fetchAndPersistMeetingArtifacts({ tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' }, harness.deps as any);
    await fetchAndPersistMeetingArtifacts({ tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' }, harness.deps as any);

    expect(harness.artifacts).toHaveLength(4);
    expect(harness.artifacts.map((row) => `${row.artifact_type}:${row.provider_artifact_id}`).sort()).toEqual([
      'recording:rec-1',
      'recording:rec-2',
      'transcript:tr-1',
      'transcript:tr-2',
    ]);
    expect(harness.updates.at(-1)).toMatchObject({ status: 'recording_ready' });
  });

  it('T054/T055/T056 stores transcript documents with explicit user/entity metadata and portal visibility setting', async () => {
    const createTranscriptDocument = vi.fn(async () => 'doc-visible');
    const harness = createDeps({
      exposeRecordingsInPortal: true,
      createTranscriptDocument,
      fetchedArtifacts: [
        { artifactType: 'transcript', providerArtifactId: 'tr-1', contentUrl: null, createdDateTime: null, transcriptContent: 'WEBVTT' },
      ],
    });

    await fetchAndPersistMeetingArtifacts({ tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' }, harness.deps as any);

    expect(createTranscriptDocument).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-1',
      actorUserId: 'actor-1',
      entity: { clientId: 'client-1', contactNameId: 'contact-1' },
      isClientVisible: true,
    }));

    const source = fs.readFileSync(path.resolve(__dirname, './onlineMeetingArtifactCapture.ts'), 'utf8');
    expect(source).not.toContain('uploadDocument');
    expect(source).toContain("tenantDb(trx, input.tenantId).table('documents').insert");
    expect(source).toContain("tenantDb(trx, input.tenantId).table('document_associations').insert");
    expect(source).toContain('...visibilityAudienceColumns(Boolean(input.isClientVisible))');
  });

  it('T057/T058 stores recording content_url and only downloads a file when download_recordings is enabled', async () => {
    const off = createDeps({
      downloadRecordings: false,
      fetchedArtifacts: [
        { artifactType: 'recording', providerArtifactId: 'rec-1', contentUrl: 'https://graph/rec-1', createdDateTime: null },
      ],
    });
    await fetchAndPersistMeetingArtifacts({ tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' }, off.deps as any);
    expect(off.deps.downloadRecording).not.toHaveBeenCalled();
    expect(off.artifacts[0]).toMatchObject({ content_url: 'https://graph/rec-1', file_id: null });

    const downloadRecording = vi.fn(async () => 'file-1');
    const on = createDeps({
      downloadRecordings: true,
      downloadRecording,
      fetchedArtifacts: [
        { artifactType: 'recording', providerArtifactId: 'rec-1', contentUrl: 'https://graph/rec-1', createdDateTime: null },
      ],
    });
    await fetchAndPersistMeetingArtifacts({ tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' }, on.deps as any);
    expect(downloadRecording).toHaveBeenCalledOnce();
    expect(on.artifacts[0]).toMatchObject({ content_url: 'https://graph/rec-1', file_id: 'file-1' });
  });

  it('T052 (teams-production-readiness): early empty artifact results never drive terminal no_recording inside the backoff window, regardless of attempt count', async () => {
    const harness = createDeps({
      currentMeeting: meeting({ recording_fetch_attempts: 7 }),
      fetchedArtifacts: [],
    });
    // now() is 2.5h after meeting end — well inside the 48h backoff window.

    await fetchAndPersistMeetingArtifacts({ tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' }, harness.deps as any);

    expect(harness.updates.at(-1)).toMatchObject({
      status: 'recording_pending',
      recording_fetch_attempts: 8,
    });
  });

  it('T053 (teams-production-readiness): reaches no_recording only after the full backoff window elapses with no artifacts', async () => {
    const harness = createDeps({
      currentMeeting: meeting({ recording_fetch_attempts: 2 }),
      fetchedArtifacts: [],
    });
    // Meeting ended 2026-06-01T09:30Z; probe 48h+ later.
    harness.deps.now = () => new Date('2026-06-03T10:00:00.000Z');

    await fetchAndPersistMeetingArtifacts({ tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' }, harness.deps as any);

    expect(harness.updates.at(-1)).toMatchObject({
      status: 'no_recording',
      recording_fetch_attempts: 3,
    });
  });

  it('T052: the polling backoff schedule is bounded and monotonic', () => {
    expect(recordingFetchIntervalMs(0)).toBe(5 * 60 * 1000);
    expect(recordingFetchIntervalMs(1)).toBe(10 * 60 * 1000);
    expect(recordingFetchIntervalMs(4)).toBe(80 * 60 * 1000);
    expect(recordingFetchIntervalMs(10)).toBe(6 * 60 * 60 * 1000);
    expect(recordingFetchIntervalMs(50)).toBe(6 * 60 * 60 * 1000);

    const base = meeting({ recording_fetch_attempts: 1, last_fetch_at: new Date('2026-06-01T10:00:00.000Z') });
    // Before the 10-minute interval has elapsed → not due; after → due.
    expect(isRecordingFetchDue(base as any, new Date('2026-06-01T10:05:00.000Z'))).toBe(false);
    expect(isRecordingFetchDue(base as any, new Date('2026-06-01T10:15:00.000Z'))).toBe(true);
    // Meetings that have not ended yet are never due.
    const future = meeting({ end_time: new Date('2026-06-01T14:00:00.000Z'), last_fetch_at: null });
    expect(isRecordingFetchDue(future as any, new Date('2026-06-01T12:00:00.000Z'))).toBe(false);
  });

  it('T061 does not create a second transcript document when the artifact already has document_id', async () => {
    const createTranscriptDocument = vi.fn(async () => 'doc-new');
    const harness = createDeps({
      createTranscriptDocument,
      artifacts: [artifact({
        artifact_type: 'transcript',
        provider_artifact_id: 'tr-1',
        content_url: null,
        document_id: 'doc-existing',
      })],
      fetchedArtifacts: [
        { artifactType: 'transcript', providerArtifactId: 'tr-1', contentUrl: null, createdDateTime: null, transcriptContent: 'WEBVTT' },
      ],
    });

    await fetchAndPersistMeetingArtifacts({ tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' }, harness.deps as any);

    expect(createTranscriptDocument).not.toHaveBeenCalled();
    expect(harness.artifacts).toHaveLength(1);
    expect(harness.artifacts[0].document_id).toBe('doc-existing');
  });

  it('T062 refreshMeetingRecordings invokes the shared capture handler with EE deps injected from the composition layer', () => {
    // refreshMeetingRecordings lives in @alga-psa/scheduling (it needs EE Graph access), and
    // injects the capture deps so the clients orchestrator never depends on ee-microsoft-teams.
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../scheduling/src/actions/onlineMeetingArtifactActions.ts'),
      'utf8',
    );

    expect(source).toContain('refreshMeetingRecordings');
    expect(source).toContain('captureMeetingArtifacts');
    expect(source).toContain('actorUserId: user.user_id');
    expect(source).toContain('buildTeamsArtifactCaptureDeps');
  });

  it('T077 does not fetch or mutate artifacts when Enterprise capture is disabled', async () => {
    const harness = createDeps({
      fetchedArtifacts: [
        { artifactType: 'recording', providerArtifactId: 'rec-1', contentUrl: 'https://graph/rec-1', createdDateTime: null },
        { artifactType: 'transcript', providerArtifactId: 'tr-1', contentUrl: null, createdDateTime: null, transcriptContent: 'WEBVTT' },
      ],
    });

    const result = await fetchAndPersistMeetingArtifacts(
      { tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' },
      {
        ...harness.deps,
        isEnterpriseEdition: () => false,
      } as any,
    );

    expect(result.meeting_id).toBe('meeting-1');
    expect(harness.deps.fetchArtifacts).not.toHaveBeenCalled();
    expect(harness.deps.loadSettings).not.toHaveBeenCalled();
    expect(harness.deps.upsertArtifact).not.toHaveBeenCalled();
    expect(harness.deps.updateMeeting).not.toHaveBeenCalled();
    expect(harness.artifacts).toHaveLength(0);
  });

  describe('when part of the fetch fails', () => {
    const INPUT = { tenantId: 'tenant-1', meetingId: 'meeting-1', actorUserId: 'actor-1' };
    const HOUR = 60 * 60 * 1000;
    // The fixture meeting ended at 2026-06-01T09:30Z.
    const hoursAfterEnd = (hours: number) => new Date(Date.parse('2026-06-01T09:30:00.000Z') + hours * HOUR);

    const RECORDING = { artifactType: 'recording', providerArtifactId: 'rec-1', contentUrl: 'https://graph/rec-1', createdDateTime: null };
    const TRANSCRIPT = { artifactType: 'transcript', providerArtifactId: 'tr-1', contentUrl: 'https://graph/tr-1', createdDateTime: null, transcriptContent: 'WEBVTT' };
    const failure = (artifactType: string, code: string, permanent = true) =>
      ({ artifactType, stage: 'list', status: permanent ? 403 : 503, code, permanent, message: code });
    const ACCESS_DISABLED = failure('transcript', 'transcript_access_disabled');
    const OUTAGE = [
      failure('recording', 'capture_temporarily_failed', false),
      failure('transcript', 'capture_temporarily_failed', false),
    ];

    function attempt(
      result: { artifacts?: unknown[]; failures?: unknown[] } | Error,
      hours: number,
      options: Parameters<typeof createDeps>[0] = {},
    ) {
      const harness = createDeps(options);
      harness.deps.fetchArtifacts = vi.fn(async () => {
        if (result instanceof Error) throw result;
        return { artifacts: result.artifacts ?? [], failures: result.failures ?? [] };
      }) as any;
      harness.deps.now = () => hoursAfterEnd(hours);
      return harness;
    }

    it('saves the recording and keeps waiting for a refused transcript, but only for 48 hours', async () => {
      const early = attempt({ artifacts: [RECORDING], failures: [ACCESS_DISABLED] }, 3);
      await captureMeetingArtifacts(INPUT, early.deps as any);
      expect(early.artifacts.map((row) => row.provider_artifact_id)).toEqual(['rec-1']);
      expect(early.updates).toEqual([{
        status: 'recording_pending',
        error_code: 'transcript_access_disabled',
        recording_fetch_attempts: 1,
        last_fetch_at: hoursAfterEnd(3),
      }]);

      const late = attempt({ artifacts: [RECORDING], failures: [ACCESS_DISABLED] }, 49);
      await captureMeetingArtifacts(INPUT, late.deps as any);
      expect(late.updates.at(-1)).toMatchObject({ status: 'recording_ready', error_code: 'transcript_access_disabled' });
    });

    it('saves the transcript when the recording is refused', async () => {
      const harness = attempt({
        artifacts: [TRANSCRIPT],
        failures: [failure('recording', 'recording_permission_denied')],
      }, 3);
      const { failures } = await captureMeetingArtifacts(INPUT, harness.deps as any);

      expect(harness.artifacts[0]).toMatchObject({ provider_artifact_id: 'tr-1', document_id: 'doc-new' });
      expect(harness.updates.at(-1)).toMatchObject({ status: 'recording_pending', error_code: 'recording_permission_denied' });
      expect(failures).toHaveLength(1);
    });

    it('records the attempt when the fetch throws, so the backoff applies', async () => {
      const harness = attempt(new Error('socket hang up'), 1);
      const result = await fetchAndPersistMeetingArtifacts(INPUT, harness.deps as any);

      expect(harness.updates.at(-1)).toMatchObject({
        status: 'recording_pending',
        error_code: 'capture_temporarily_failed',
        recording_fetch_attempts: 1,
        last_fetch_at: hoursAfterEnd(1),
      });
      expect(isRecordingFetchDue(result, new Date(hoursAfterEnd(1).getTime() + 9 * 60 * 1000))).toBe(false);
      expect(isRecordingFetchDue(result, new Date(hoursAfterEnd(1).getTime() + 10 * 60 * 1000))).toBe(true);
    });

    it('ends a refused meeting after 48 hours and keeps the reason', async () => {
      const notFound = [failure('recording', 'meeting_not_found'), failure('transcript', 'meeting_not_found')];

      const inside = attempt({ failures: notFound }, 47);
      await captureMeetingArtifacts(INPUT, inside.deps as any);
      expect(inside.updates.at(-1)).toMatchObject({ status: 'recording_pending' });

      const after = attempt({ failures: notFound }, 48);
      await captureMeetingArtifacts(INPUT, after.deps as any);
      expect(after.updates.at(-1)).toMatchObject({ status: 'no_recording', error_code: 'meeting_not_found' });
    });

    it('a temporary error does not end a meeting at 48 hours, only after seven days', async () => {
      const stillTrying = attempt({ failures: OUTAGE }, 49);
      await captureMeetingArtifacts(INPUT, stillTrying.deps as any);
      expect(stillTrying.updates.at(-1)).toMatchObject({ status: 'recording_pending' });

      // One temporary error among refusals is enough to keep trying.
      const mixed = attempt({ failures: [OUTAGE[0], ACCESS_DISABLED] }, 49);
      await captureMeetingArtifacts(INPUT, mixed.deps as any);
      expect(mixed.updates.at(-1)).toMatchObject({ status: 'recording_pending' });

      const givenUp = attempt({ failures: OUTAGE }, 7 * 24);
      await captureMeetingArtifacts(INPUT, givenUp.deps as any);
      expect(givenUp.updates.at(-1)).toMatchObject({ status: 'no_recording', error_code: 'capture_temporarily_failed' });
    });

    it('notes a transcript stored without speaker names and still finishes the meeting', async () => {
      const harness = attempt({ artifacts: [{ ...TRANSCRIPT, speakerAttributed: false }] }, 3);
      await captureMeetingArtifacts(INPUT, harness.deps as any);

      expect(harness.artifacts[0].document_id).toBe('doc-new');
      expect(harness.updates.at(-1)).toMatchObject({
        status: 'recording_ready',
        error_code: 'transcript_without_speaker_names',
      });
    });

    it('a complete attempt clears the stored reason but no other error code', async () => {
      const refused = attempt({ artifacts: [RECORDING] }, 3, {
        currentMeeting: meeting({ status: 'recording_pending', error_code: 'transcript_access_disabled' }),
      });
      await captureMeetingArtifacts(INPUT, refused.deps as any);
      expect(refused.updates.at(-1)).toMatchObject({ status: 'recording_ready', error_code: null });

      const other = attempt({ artifacts: [RECORDING] }, 3, {
        currentMeeting: meeting({ error_code: 'graph_throttled' }),
      });
      await captureMeetingArtifacts(INPUT, other.deps as any);
      expect(other.updates.at(-1)).not.toHaveProperty('error_code');
    });

    it.each(['no_recording', 'recording_ready'] as const)(
      'a manual refresh still fetches the transcript of a meeting that ended as %s',
      async (status) => {
        const currentMeeting = meeting({ status, error_code: 'transcript_access_disabled', recording_fetch_attempts: 14 });
        const fixed = attempt({ artifacts: [TRANSCRIPT] }, 30 * 24, { currentMeeting });
        await captureMeetingArtifacts(INPUT, fixed.deps as any);
        expect(fixed.artifacts[0]).toMatchObject({ provider_artifact_id: 'tr-1', document_id: 'doc-new' });
        expect(fixed.updates.at(-1)).toMatchObject({ status: 'recording_ready', error_code: null });

        // A refresh that fails must not put the meeting back into the sweep.
        const failed = attempt({ failures: OUTAGE }, 60, { currentMeeting });
        await captureMeetingArtifacts(INPUT, failed.deps as any);
        expect(failed.updates.at(-1).status).toBe('no_recording');
      },
    );

    it.each([
      [404, 'content', 'meeting_not_found', true],
      [503, 'content', 'capture_temporarily_failed', false],
      [undefined, 'store', 'capture_temporarily_failed', false],
    ])('a failed recording download (%s) keeps the recording link and the transcript', async (graphStatus, stage, code, permanent) => {
      const downloadRecording = vi.fn(async () => {
        throw Object.assign(new Error('download failed'), graphStatus ? { graphStatus } : {});
      });
      const harness = attempt({ artifacts: [RECORDING, TRANSCRIPT] }, 3, { downloadRecordings: true, downloadRecording });
      const { failures } = await captureMeetingArtifacts(INPUT, harness.deps as any);

      expect(harness.artifacts).toEqual([
        expect.objectContaining({ provider_artifact_id: 'rec-1', content_url: 'https://graph/rec-1', file_id: null }),
        expect.objectContaining({ provider_artifact_id: 'tr-1', document_id: 'doc-new' }),
      ]);
      expect(failures).toEqual([expect.objectContaining({ artifactType: 'recording', stage, code, permanent })]);
      expect(harness.updates.at(-1)).toMatchObject({ status: 'recording_pending', recording_fetch_attempts: 1 });
    });

    it('counts the attempt when the transcript document cannot be stored', async () => {
      const harness = attempt({ artifacts: [TRANSCRIPT] }, 3, {
        createTranscriptDocument: vi.fn(async () => { throw new Error('insert failed'); }),
      });
      await captureMeetingArtifacts(INPUT, harness.deps as any);

      expect(harness.artifacts[0].document_id).toBeNull();
      expect(harness.updates.at(-1)).toMatchObject({ status: 'recording_pending', recording_fetch_attempts: 1 });
    });
  });
});
