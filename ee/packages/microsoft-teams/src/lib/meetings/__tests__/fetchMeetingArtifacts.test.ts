import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  token: vi.fn(),
}));

vi.mock('../meetingConfig', () => ({ resolveTeamsMeetingExecutionConfig: mocks.config }));
vi.mock('../../graphAuth', () => ({ fetchMicrosoftGraphAppToken: mocks.token }));

import { fetchMeetingArtifacts, fetchMeetingArtifactsDetailed } from '../fetchMeetingArtifacts';
import {
  MEETING_NOT_FOUND_BODY,
  SPEAKER_ATTRIBUTION_NOT_ALLOWED_BODY,
  TRANSCRIPT_ACCESS_DISABLED_BODY,
  UNATTRIBUTED_TRANSCRIPT,
} from './fixtures/graphTranscriptErrors';

const INPUT = { tenantId: 'tenant-1', meetingId: 'meeting-1', organizerUserId: 'organizer-1' };
const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:04.000\n<v Dorothy Gale>Hello.</v>';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Route = (accept: string | undefined) => Response | Promise<Response>;

/** Answer by the end of the path, so each request can succeed or fail on its own. */
function stubGraph(routes: Record<string, Route>) {
  const fetchMock = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
    const route = Object.entries(routes).find(([suffix]) => url.endsWith(suffix));
    if (!route) throw new Error(`Unexpected request: ${url}`);
    return route[1](init?.headers?.Accept);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const recordings: Route = () => json({ value: [{ id: 'rec-1', createdDateTime: '2026-12-29T10:00:00Z' }] });
const transcripts: Route = () => json({ value: [{ id: 'tr-1' }, { id: 'tr-2' }] });
const vtt: Route = () => new Response(VTT);

describe('fetchMeetingArtifactsDetailed', () => {
  beforeEach(() => {
    mocks.config.mockResolvedValue({ microsoftTenantId: 'aad', clientId: 'client', clientSecret: 'secret' });
    mocks.token.mockResolvedValue('app-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the recording when transcript access is turned off for the tenant', async () => {
    stubGraph({ '/recordings': recordings, '/transcripts': () => json(TRANSCRIPT_ACCESS_DISABLED_BODY, 403) });

    const { artifacts, failures } = await fetchMeetingArtifactsDetailed(INPUT);

    expect(artifacts.map((artifact) => artifact.providerArtifactId)).toEqual(['rec-1']);
    expect(failures).toEqual([
      expect.objectContaining({
        artifactType: 'transcript',
        stage: 'list',
        status: 403,
        code: 'transcript_access_disabled',
        permanent: true,
      }),
    ]);
    // Logs name the reason; Microsoft's raw JSON stays out of them.
    expect(failures[0].message).toContain('GraphAccessToTranscriptsDisabled');
    expect(failures[0].message).not.toContain('{');
  });

  it('keeps the transcripts when the recordings are refused', async () => {
    stubGraph({
      '/recordings': () => json({ error: { code: 'Forbidden', message: 'denied' } }, 403),
      '/transcripts': transcripts,
      '/content': vtt,
    });

    const { artifacts, failures } = await fetchMeetingArtifactsDetailed(INPUT);

    expect(artifacts.map((artifact) => artifact.providerArtifactId)).toEqual(['tr-1', 'tr-2']);
    expect(failures).toEqual([
      expect.objectContaining({ artifactType: 'recording', code: 'recording_permission_denied', permanent: true }),
    ]);
  });

  it('one failing transcript download does not lose the others', async () => {
    stubGraph({
      '/recordings': recordings,
      '/transcripts': transcripts,
      '/tr-1/content': () => new Response('boom', { status: 500 }),
      '/tr-2/content': vtt,
    });

    const { artifacts, failures } = await fetchMeetingArtifactsDetailed(INPUT);

    expect(artifacts.map((artifact) => artifact.providerArtifactId)).toEqual(['rec-1', 'tr-2']);
    expect(failures).toEqual([
      expect.objectContaining({
        artifactType: 'transcript',
        stage: 'content',
        status: 500,
        code: 'capture_temporarily_failed',
        permanent: false,
        providerArtifactId: 'tr-1',
      }),
    ]);
  });

  it('asks for the format without speaker names when the tenant does not allow them', async () => {
    const fetchMock = stubGraph({
      '/recordings': () => json({ value: [] }),
      '/transcripts': () => json({ value: [{ id: 'tr-1' }] }),
      '/content': (accept) => (accept === 'text/vtt'
        ? json(SPEAKER_ATTRIBUTION_NOT_ALLOWED_BODY, 403)
        : new Response(UNATTRIBUTED_TRANSCRIPT)),
    });

    const { artifacts, failures } = await fetchMeetingArtifactsDetailed(INPUT);

    expect(failures).toEqual([]);
    expect(artifacts).toEqual([
      expect.objectContaining({
        artifactType: 'transcript',
        transcriptContent: UNATTRIBUTED_TRANSCRIPT,
        speakerAttributed: false,
      }),
    ]);
    const contentCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/content'));
    expect(contentCalls.map(([, init]) => init?.headers?.Accept)).toEqual([
      'text/vtt',
      'application/vnd.microsoft.graph.transcript+text',
    ]);
    // Only the header selects this format.
    expect(contentCalls.some(([url]) => String(url).includes('$format'))).toBe(false);
  });

  it('does not ask again when the transcript is refused for another reason', async () => {
    const fetchMock = stubGraph({
      '/recordings': () => json({ value: [] }),
      '/transcripts': () => json({ value: [{ id: 'tr-1' }] }),
      '/content': () => json({ error: { code: 'Forbidden' } }, 403),
    });

    const { failures } = await fetchMeetingArtifactsDetailed(INPUT);

    expect(failures).toEqual([expect.objectContaining({ code: 'transcript_permission_denied', permanent: true })]);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/content'))).toHaveLength(1);
  });

  it.each([
    ['a deleted meeting', () => json(MEETING_NOT_FOUND_BODY, 404), 'meeting_not_found', true],
    ['an expired token', () => json({ error: { code: 'InvalidAuthenticationToken' } }, 401), 'capture_temporarily_failed', false],
    ['throttling', () => json({ error: { code: 'TooManyRequests' } }, 429), 'capture_temporarily_failed', false],
    ['an outage', () => new Response('<html>', { status: 503 }), 'capture_temporarily_failed', false],
    ['a network error', () => { throw new TypeError('fetch failed'); }, 'capture_temporarily_failed', false],
  ] as Array<[string, Route, string, boolean]>)('classifies %s', async (_name, answer, code, permanent) => {
    stubGraph({ '/recordings': answer, '/transcripts': answer });

    const { artifacts, failures } = await fetchMeetingArtifactsDetailed(INPUT);

    expect(artifacts).toEqual([]);
    expect(failures.map((failure) => [failure.artifactType, failure.code, failure.permanent])).toEqual([
      ['recording', code, permanent],
      ['transcript', code, permanent],
    ]);
  });

  it('reports token and configuration problems as temporary for both kinds', async () => {
    mocks.token.mockRejectedValueOnce(new Error('AADSTS7000222: secret expired'));
    const tokenFailure = await fetchMeetingArtifactsDetailed(INPUT);
    expect(tokenFailure.failures.map((failure) => failure.permanent)).toEqual([false, false]);

    mocks.config.mockResolvedValueOnce(null);
    const notConfigured = await fetchMeetingArtifactsDetailed(INPUT);
    expect(notConfigured.failures.map((failure) => failure.code)).toEqual([
      'capture_temporarily_failed',
      'capture_temporarily_failed',
    ]);
  });

  it('fetchMeetingArtifacts throws only when a failure left nothing to return', async () => {
    stubGraph({ '/recordings': recordings, '/transcripts': () => json(TRANSCRIPT_ACCESS_DISABLED_BODY, 403) });
    await expect(fetchMeetingArtifacts(INPUT)).resolves.toHaveLength(1);

    stubGraph({ '/recordings': () => json({ value: [] }), '/transcripts': () => json({ value: [] }) });
    await expect(fetchMeetingArtifacts(INPUT)).resolves.toEqual([]);

    stubGraph({ '/recordings': () => json({ value: [] }), '/transcripts': () => new Response('', { status: 503 }) });
    await expect(fetchMeetingArtifacts(INPUT)).rejects.toThrow(/503/);
  });
});
