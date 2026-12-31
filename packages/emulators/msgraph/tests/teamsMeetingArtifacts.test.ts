import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import msgraph from '../src/index';

const config = vi.hoisted(() => ({
  microsoftTenantId: 'meeting-tenant',
  clientId: 'meeting-client',
  clientSecret: 'synthetic-secret',
}));
// Only tenant configuration is replaced: the token client, the endpoint guard and
// both artifact fetchers are the real application code.
vi.mock('../../../../ee/packages/microsoft-teams/src/lib/meetings/meetingConfig', () => ({
  resolveTeamsMeetingExecutionConfig: async () => config,
  resolveTeamsMeetingGraphConfig: async () => config,
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn() } }));
import { fetchMeetingArtifactsDetailed } from '../../../../ee/packages/microsoft-teams/src/lib/meetings/fetchMeetingArtifacts';
import { fetchTeamsCallArtifacts } from '../../../../ee/packages/microsoft-teams/src/lib/telephony/callArtifacts';

const ORGANIZER = 'organizer-id';
const UNATTRIBUTED = 'application/vnd.microsoft.graph.transcript+text';
const VTT = 'WEBVTT\n\n00:00:16.246 --> 00:00:17.726\n<v Dorothy Gale>This is a transcript test.</v>';

let host: EmulatorHost;
let base: string;
let control: string;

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

async function graph(path: string, accept?: string): Promise<Response> {
  const token = (await (await fetch(`${base}/${config.microsoftTenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: 'client_credentials',
      scope: 'https://graph.microsoft.com/.default',
    }),
  })).json()) as { access_token: string };
  return fetch(`${base}/v1.0/users/${ORGANIZER}/${path}`, {
    headers: { Authorization: `Bearer ${token.access_token}`, ...(accept && { Accept: accept }) },
  });
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [msgraph], controlPort: 0, ports: { msgraph: 0 } });
  const started = await host.start();
  base = `http://127.0.0.1:${started.ports.msgraph}`;
  control = `http://127.0.0.1:${started.controlPort}`;
});

beforeEach(async () => {
  await command('reset', {});
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('TEAMS_EMULATOR_MODE', 'true');
  vi.stubEnv('MICROSOFT_GRAPH_BASE_URL', `${base}/v1.0`);
  vi.stubEnv('MICROSOFT_LOGIN_BASE_URL', base);
  await command('seed/client', { clientId: config.clientId, clientSecret: config.clientSecret });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await host?.stop();
});

describe('online meeting transcripts', () => {
  let meetingId: string;

  beforeEach(async () => {
    meetingId = (await command('seed/meeting', { organizerUserId: ORGANIZER, subject: 'Standup' })).id;
    await command('seed/meeting-recording', { meetingId, id: 'rec-1' });
    await command('seed/meeting-transcript', { meetingId, id: 'tr-1', content: VTT });
  });

  it('answers a disabled tenant with the body Microsoft sends, for the list and the content', async () => {
    await configure({ enableGraphTranscriptAccess: false });

    for (const path of ['transcripts', 'transcripts/tr-1/content']) {
      const response = await graph(`onlineMeetings/${meetingId}/${path}`, UNATTRIBUTED);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: {
          code: 'Forbidden',
          message: 'Graph API access to transcripts is disabled for this tenant.',
          innerError: {
            code: 'GraphAccessToTranscriptsDisabled',
            message: 'Graph API access to transcripts is disabled for this tenant.',
            date: expect.any(String),
            'request-id': expect.any(String),
            'client-request-id': expect.any(String),
          },
        },
      });
    }
    expect((await graph(`onlineMeetings/${meetingId}/recordings`)).status).toBe(200);
  });

  it('refuses only the format with speaker names when attribution is off', async () => {
    await configure({ enableAttributedTranscripts: false });
    const content = `onlineMeetings/${meetingId}/transcripts/tr-1/content`;

    expect((await graph(`onlineMeetings/${meetingId}/transcripts`)).status).toBe(200);

    const attributed = await graph(content, 'text/vtt');
    expect(attributed.status).toBe(403);
    expect(((await attributed.json()) as any).error.innerError.code).toBe('SpeakerAttributionNotAllowed');

    const unattributed = await graph(content, UNATTRIBUTED);
    expect(unattributed.headers.get('content-type')).toContain(UNATTRIBUTED);
    expect(await unattributed.text()).toBe('00:00:16.246 --> 00:00:17.726\nThis is a transcript test.');

    // The header selects this format; $format does not.
    expect((await graph(`${content}?$format=${encodeURIComponent(UNATTRIBUTED)}`)).status).toBe(400);
  });

  it('starts with both settings on, and reset restores them', async () => {
    await configure({ enableGraphTranscriptAccess: false, enableAttributedTranscripts: false });
    await command('reset', {});
    const state = await (await fetch(`${control}/control/msgraph/state/teams-meeting-configuration`)).json() as any;
    expect(state.result).toEqual({ enableGraphTranscriptAccess: true, enableAttributedTranscripts: true });
  });

  it('the real fetcher follows the settings', async () => {
    const input = { tenantId: 'tenant-1', meetingId, organizerUserId: ORGANIZER };

    await configure({ enableGraphTranscriptAccess: false });
    const refused = await fetchMeetingArtifactsDetailed(input);
    expect(refused.artifacts.map((artifact) => artifact.artifactType)).toEqual(['recording']);
    expect(refused.failures).toEqual([
      expect.objectContaining({ code: 'transcript_access_disabled', permanent: true }),
    ]);

    await configure({ enableGraphTranscriptAccess: true, enableAttributedTranscripts: false });
    const unattributed = await fetchMeetingArtifactsDetailed(input);
    expect(unattributed.failures).toEqual([]);
    expect(unattributed.artifacts[1]).toMatchObject({ artifactType: 'transcript', speakerAttributed: false });
    expect(unattributed.artifacts[1].transcriptContent).not.toContain('Dorothy Gale');

    await configure({ enableAttributedTranscripts: true });
    const attributed = await fetchMeetingArtifactsDetailed(input);
    expect(attributed.artifacts[1].transcriptContent).toBe(VTT);
  });

  it('the real fetcher reports a deleted meeting as permanent', async () => {
    const { failures } = await fetchMeetingArtifactsDetailed({
      tenantId: 'tenant-1',
      meetingId: 'no-such-meeting',
      organizerUserId: ORGANIZER,
    });
    expect(failures.map((failure) => failure.code)).toEqual(['meeting_not_found', 'meeting_not_found']);
  });
});

it('Teams Phone call transcripts follow the same settings', async () => {
  const { callRecord } = await command('seed/call-record', { organizerUserId: ORGANIZER });
  await command('seed/call-recording', { callId: callRecord.id, id: 'rec-1' });
  await command('seed/call-transcript', { callId: callRecord.id, id: 'tr-1', content: VTT });
  const input = { tenantId: 'tenant-1', providerCallId: callRecord.id, organizerUserId: ORGANIZER };

  await configure({ enableGraphTranscriptAccess: false });
  const refused = await fetchTeamsCallArtifacts(input);
  expect(refused.artifacts.map((artifact) => artifact.artifactType)).toEqual(['recording']);
  expect(refused.failures.map((failure) => failure.code)).toEqual(['transcript_access_disabled']);

  await configure({ enableGraphTranscriptAccess: true, enableAttributedTranscripts: false });
  const unattributed = await fetchTeamsCallArtifacts(input);
  expect(unattributed.failures).toEqual([]);
  expect(unattributed.artifacts[1].transcriptContent).toBe(
    '00:00:16.246 --> 00:00:17.726\nThis is a transcript test.',
  );
});
