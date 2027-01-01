import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IOnlineMeeting, IOnlineMeetingArtifact } from '@alga-psa/types';
import { EmulatorHost } from '@alga-psa/emulator-host';
import msgraph from '@alga-psa/emulator-msgraph';

/**
 * The Teams sweep against the Microsoft Graph emulator, with Microsoft's tenant
 * settings for transcripts turned off and on. The sweep, the capture, the backoff
 * and the Graph client are the real code; only the database tables and the
 * tenant's Microsoft profile are replaced.
 */
const hoisted = vi.hoisted(() => {
  process.env.EDITION = 'enterprise';
  return {
    config: {
      microsoftTenantId: 'sweep-tenant',
      clientId: 'sweep-client',
      clientSecret: 'synthetic-secret',
    },
    warn: vi.fn(),
    meetings: new Map<string, any>(),
    artifacts: [] as any[],
    documents: [] as string[],
  };
});

vi.mock('@alga-psa/core/features', () => ({ isEnterprise: true }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: hoisted.warn, error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/core/capability', () => ({ serves: vi.fn(async () => ({ served: false })) }));

// In-memory rows behind the real OnlineMeetingModel, capture settings and documents.
vi.mock('@alga-psa/db', () => {
  const rowsOf = (table: string): any[] => {
    if (table === 'online_meetings') return [...hoisted.meetings.values()];
    if (table === 'online_meeting_artifacts') return hoisted.artifacts;
    return [];
  };
  const query = (table: string) => {
    let rows = rowsOf(table);
    let inserted: any;
    const time = (value: any) => (value == null ? null : new Date(value).getTime());
    const sorts: Array<(a: any, b: any) => number> = [];
    const result = () => [...rows].sort((a, b) => sorts.reduce((order, sort) => order || sort(a, b), 0));
    const chain: any = {
      where: (criteria: any, _operator?: string, value?: any) => {
        rows = typeof criteria === 'string'
          ? rows.filter((row) => time(row[criteria])! <= time(value)!)
          : rows.filter((row) => Object.entries(criteria).every(([key, expected]) => row[key] === expected));
        return chain;
      },
      andWhere: (...args: [any, string, any]) => chain.where(...args),
      whereIn: (column: string, values: any[]) => { rows = rows.filter((row) => values.includes(row[column])); return chain; },
      orderBy: (column: string, direction: string) => {
        sorts.push((a, b) => {
          const [left, right] = [time(a[column]) ?? -Infinity, time(b[column]) ?? -Infinity];
          return left === right ? 0 : (left < right ? -1 : 1) * (direction === 'desc' ? -1 : 1);
        });
        return chain;
      },
      limit: (count: number) => { const all = result(); rows = all.slice(0, count); return chain; },
      first: async () => result()[0],
      update: (values: any) => { rows.forEach((row) => Object.assign(row, values)); return { returning: async () => rows }; },
      insert: (values: any) => {
        inserted = values;
        if (table === 'document_block_content') hoisted.documents.push(JSON.parse(values.block_data)[0].content[0].text);
        return chain;
      },
      onConflict: () => chain,
      merge: (values: any) => {
        const existing = hoisted.artifacts.find((row) =>
          row.meeting_id === inserted.meeting_id && row.provider_artifact_id === inserted.provider_artifact_id);
        if (existing) Object.assign(existing, values);
        else hoisted.artifacts.push({ artifact_id: `artifact-${hoisted.artifacts.length + 1}`, ...inserted });
        return { returning: async () => [existing ?? hoisted.artifacts.at(-1)] };
      },
      then: (resolve: any, reject: any) => Promise.resolve(result()).then(resolve, reject),
    };
    return chain;
  };
  return {
    getConnection: vi.fn(),
    createTenantKnex: async (tenant: string) => ({ knex: {}, tenant }),
    tenantDb: () => ({ table: query }),
    withTransaction: async (_knex: unknown, run: (trx: unknown) => Promise<unknown>) => run({}),
  };
});
vi.mock('@alga-psa/clients/models', async () => ({
  OnlineMeetingModel: (await vi.importActual<any>('../../../../../packages/clients/src/models/onlineMeeting')).default,
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/meetings/meetingConfig', () => ({
  resolveTeamsMeetingExecutionConfig: async () => hoisted.config,
}));
vi.mock('@alga-psa/ee-microsoft-teams/lib', () => ({
  resolveTeamsMeetingGraphConfig: async () => hoisted.config,
}));
vi.mock('@alga-psa/scheduling/actions', () => ({
  buildTeamsArtifactCaptureDeps: async () => ({
    fetchArtifacts: (await import('@alga-psa/ee-microsoft-teams/lib/meetings/fetchMeetingArtifacts')).fetchMeetingArtifactsDetailed,
    revalidate: () => {},
  }),
}));
vi.mock('@alga-psa/jobs/handlers/teamsMeetingCleanupHandler', () => ({ teamsMeetingCleanupHandler: vi.fn() }));

import { teamsMeetingSweepHandler } from '@alga-psa/jobs/handlers/teamsMeetingSweepHandler';
import { summarizeRecordingCaptureHealth } from '@alga-psa/ee-microsoft-teams/lib/meetings/recordingCaptureHealth';

const TENANT = 'tenant-1';
const ORGANIZER = 'organizer-id';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const NOW = new Date('2026-12-29T18:00:00.000Z').getTime();

const realFetch = globalThis.fetch;
let host: EmulatorHost;
let control: string;
let base: string;

async function command(path: string, body: unknown): Promise<any> {
  const response = await fetch(`${control}/control/msgraph/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as any;
  expect(payload.ok).toBe(true);
  return payload.result;
}

const configure = (settings: Record<string, boolean>) => command('actions/teams-meeting-configuration', settings);

function addMeeting(meetingId: string, providerMeetingId: string, endedHoursAgo: number, overrides: Partial<IOnlineMeeting> = {}) {
  hoisted.meetings.set(meetingId, {
    tenant: TENANT,
    meeting_id: meetingId,
    provider: 'teams',
    provider_meeting_id: providerMeetingId,
    organizer_user_id: ORGANIZER,
    subject: 'Standup',
    end_time: new Date(NOW - endedHoursAgo * HOUR),
    status: 'ended',
    error_code: null,
    recording_fetch_attempts: 0,
    last_fetch_at: null,
    interaction_id: null,
    appointment_request_id: null,
    created_by: 'user-1',
    ...overrides,
  });
}

async function seedMeeting(meetingId: string, endedHoursAgo = 1) {
  const provider = await command('seed/meeting', { organizerUserId: ORGANIZER, subject: 'Standup' });
  await command('seed/meeting-recording', { meetingId: provider.id, id: 'rec-1' });
  await command('seed/meeting-transcript', { meetingId: provider.id, id: 'tr-1' });
  addMeeting(meetingId, provider.id, endedHoursAgo);
}

const row = (meetingId: string) => hoisted.meetings.get(meetingId) as IOnlineMeeting;
const stored = () => (hoisted.artifacts as IOnlineMeetingArtifact[]).map((artifact) => artifact.artifact_type).sort();
const health = () => summarizeRecordingCaptureHealth([...hoisted.meetings.values()], new Date());

/** Only the clock is faked: the HTTP calls to the emulator are real. */
const sweepAt = async (offsetMs: number) => {
  vi.setSystemTime(NOW + offsetMs);
  await teamsMeetingSweepHandler({ tenantId: TENANT });
};

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [msgraph], controlPort: 0, ports: { msgraph: 0 } });
  const started = await host.start();
  base = `http://127.0.0.1:${started.ports.msgraph}`;
  control = `http://127.0.0.1:${started.controlPort}`;
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterAll(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await host?.stop();
});

beforeEach(async () => {
  // Per test: the shared setup removes env stubs after each one, and without them
  // the Graph client would call Microsoft.
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('TEAMS_EMULATOR_MODE', 'true');
  vi.stubEnv('MICROSOFT_GRAPH_BASE_URL', `${base}/v1.0`);
  vi.stubEnv('MICROSOFT_LOGIN_BASE_URL', base);
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    if (!String(input).startsWith('http://127.0.0.1:')) throw new Error(`Unexpected request to ${input}`);
    return realFetch(input, init);
  });
  vi.setSystemTime(NOW);
  hoisted.meetings.clear();
  hoisted.artifacts.length = 0;
  hoisted.documents.length = 0;
  hoisted.warn.mockClear();
  await command('reset', {});
  await command('seed/client', { clientId: hoisted.config.clientId, clientSecret: hoisted.config.clientSecret });
});

describe('Teams sweep when Microsoft refuses transcripts', () => {
  it('saves the recording while access is off, and the transcript once it is turned on', async () => {
    await seedMeeting('meeting-1');
    await configure({ enableGraphTranscriptAccess: false });

    await sweepAt(0);

    expect(stored()).toEqual(['recording']);
    expect(row('meeting-1')).toMatchObject({
      status: 'recording_pending',
      error_code: 'transcript_access_disabled',
      recording_fetch_attempts: 1,
    });
    expect(health()).toMatchObject({ reason: 'transcript_access_disabled', affectedMeetings: 1 });

    await configure({ enableGraphTranscriptAccess: true });
    await sweepAt(9 * MINUTE); // the backoff after one attempt is 10 minutes
    expect(row('meeting-1').recording_fetch_attempts).toBe(1);

    await sweepAt(10 * MINUTE);
    expect(stored()).toEqual(['recording', 'transcript']);
    expect(row('meeting-1')).toMatchObject({ status: 'recording_ready', error_code: null });
    expect(hoisted.documents).toEqual([expect.stringContaining('<v Emulated Speaker>')]);
    expect(health()).toBeNull();
  });

  it('stores a transcript without speaker names when attribution is off', async () => {
    await seedMeeting('meeting-1');
    await configure({ enableAttributedTranscripts: false });

    await sweepAt(0);

    expect(row('meeting-1')).toMatchObject({ status: 'recording_ready', error_code: 'transcript_without_speaker_names' });
    expect(hoisted.documents).toEqual(['00:00:00.000 --> 00:00:04.000\nHello from the algasim transcript.']);
    expect(health()).toMatchObject({ reason: 'speaker_attribution_disabled' });
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('settles old refused meetings on the first sweep and logs one line for all of them', async () => {
    await configure({ enableGraphTranscriptAccess: false });
    for (let index = 0; index < 3; index += 1) await seedMeeting(`old-${index}`, 28 * 24);
    await sweepAt(0);

    expect(row('old-0')).toMatchObject({ status: 'recording_ready', error_code: 'transcript_access_disabled' });
    expect(hoisted.warn.mock.calls.map(([, details]) => [details.reason, details.meetings])).toEqual([
      ['transcript_access_disabled', 3],
    ]);

    // Nothing is left for the next sweep.
    hoisted.warn.mockClear();
    await sweepAt(24 * HOUR);
    expect(row('old-0').recording_fetch_attempts).toBe(1);
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('ends a meeting Microsoft no longer has as no recording, with the reason', async () => {
    addMeeting('deleted', 'no-such-meeting', 3 * 24);
    await sweepAt(0);
    expect(row('deleted')).toMatchObject({ status: 'no_recording', error_code: 'meeting_not_found' });
  });

  it('fetches a new meeting although 120 older ones keep failing', async () => {
    await command('faults/operation-fault/arm', {
      operation: `GET /users/${ORGANIZER}/onlineMeetings/stuck*`,
      status: 503,
    });
    for (let index = 0; index < 120; index += 1) {
      addMeeting(`stuck-${index}`, `stuck-${index}`, 72, {
        status: 'recording_pending',
        recording_fetch_attempts: 20,
        last_fetch_at: new Date(NOW - 7 * HOUR),
      });
    }
    await seedMeeting('new');

    await sweepAt(0);

    expect(row('new').status).toBe('recording_ready');
    // A temporary error keeps the old ones pending, with the attempt counted.
    const tried = [...hoisted.meetings.values()].filter((meeting) => meeting.recording_fetch_attempts === 21);
    expect(tried).toHaveLength(99);
    expect(tried[0]).toMatchObject({ status: 'recording_pending', error_code: 'capture_temporarily_failed' });
    expect(hoisted.warn).toHaveBeenCalledTimes(1);

    // The ones left out go first next time.
    await sweepAt(10 * MINUTE);
    expect([...hoisted.meetings.values()].filter((meeting) => meeting.recording_fetch_attempts === 21)).toHaveLength(120);
  });
});
