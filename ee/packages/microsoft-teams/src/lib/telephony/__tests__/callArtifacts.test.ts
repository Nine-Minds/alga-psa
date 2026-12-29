import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const graphConfig = vi.hoisted(() => ({
  value: {
    microsoftTenantId: 'contoso.onmicrosoft.com',
    clientId: 'client-id',
    clientSecret: 'client-secret',
  } as Record<string, string> | null,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../graphAuth', () => ({
  fetchMicrosoftGraphAppToken: vi.fn(async () => 'app-token'),
}));

vi.mock('../../meetings/meetingConfig', () => ({
  resolveTeamsMeetingGraphConfig: vi.fn(async () => graphConfig.value),
}));

import { downloadTeamsCallArtifactContent, fetchTeamsCallArtifacts } from '../callArtifacts';
import {
  SPEAKER_ATTRIBUTION_NOT_ALLOWED_BODY,
  TRANSCRIPT_ACCESS_DISABLED_BODY,
  UNATTRIBUTED_TRANSCRIPT,
} from '../../meetings/__tests__/fixtures/graphTranscriptErrors';

const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:04.000\n<v Caller>The printer is on fire again.';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('fetchTeamsCallArtifacts', () => {
  const previousMode = process.env.TEAMS_EMULATOR_MODE;
  const previousBaseUrl = process.env.MICROSOFT_GRAPH_BASE_URL;

  beforeEach(() => {
    graphConfig.value = {
      microsoftTenantId: 'contoso.onmicrosoft.com',
      clientId: 'client-id',
      clientSecret: 'client-secret',
    };
    process.env.TEAMS_EMULATOR_MODE = 'true';
    process.env.MICROSOFT_GRAPH_BASE_URL = 'http://localhost:4010/v1.0';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (previousMode === undefined) delete process.env.TEAMS_EMULATOR_MODE;
    else process.env.TEAMS_EMULATOR_MODE = previousMode;
    if (previousBaseUrl === undefined) delete process.env.MICROSOFT_GRAPH_BASE_URL;
    else process.env.MICROSOFT_GRAPH_BASE_URL = previousBaseUrl;
  });

  it('T073: enumerates via the documented getAll functions and keeps only this call, never a per-call list', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('getAllRecordings(')) {
        return jsonResponse({ value: [
          { id: 'rec-1', callId: 'call-1', createdDateTime: '2026-08-24T10:05:00Z' },
          { id: 'rec-other', callId: 'call-2', createdDateTime: '2026-08-24T09:00:00Z' },
        ] });
      }
      if (url.includes('getAllTranscripts(')) {
        return jsonResponse({ value: [{ id: 'tr-1', callId: 'call-1', createdDateTime: '2026-08-24T10:06:00Z' }] });
      }
      return new Response(VTT, { status: 200, headers: { 'content-type': 'text/vtt' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { artifacts, failures } = await fetchTeamsCallArtifacts({
      tenantId: 'tenant-1',
      providerCallId: 'call-1',
      organizerUserId: 'agent-object-id',
      startedAt: '2026-08-24T10:00:00Z',
    });

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    // Enumeration = the documented function endpoints, bound + windowed.
    expect(urls.some((url) => url.includes('/users/agent-object-id/adhocCalls/getAllRecordings(userId=agent-object-id,startDateTime='))).toBe(true);
    expect(urls.some((url) => url.includes('/users/agent-object-id/adhocCalls/getAllTranscripts(userId=agent-object-id,startDateTime='))).toBe(true);
    // The fictitious per-call list endpoint is never requested.
    expect(urls.some((url) => /adhocCalls\/call-1\/(recordings|transcripts)$/.test(url))).toBe(false);
    expect(urls.some((url) => url.includes('onlineMeetings'))).toBe(false);

    // Only this call's artifacts survive the callId filter; content URLs stay
    // on the documented single-item endpoints.
    expect(artifacts).toEqual([
      {
        artifactType: 'recording',
        providerArtifactId: 'rec-1',
        contentUrl: 'http://localhost:4010/v1.0/users/agent-object-id/adhocCalls/call-1/recordings/rec-1/content',
        createdDateTime: '2026-08-24T10:05:00Z',
      },
      {
        artifactType: 'transcript',
        providerArtifactId: 'tr-1',
        contentUrl: 'http://localhost:4010/v1.0/users/agent-object-id/adhocCalls/call-1/transcripts/tr-1/content',
        createdDateTime: '2026-08-24T10:06:00Z',
        transcriptContent: VTT,
      },
    ]);
    expect(failures).toEqual([]);
  });

  describe('when Microsoft refuses the transcript', () => {
    const input = { tenantId: 'tenant-1', providerCallId: 'call-1', organizerUserId: 'agent-object-id' };
    const recording = { value: [{ id: 'rec-1', callId: 'call-1' }] };

    it('keeps the recording and reports that transcript access is turned off', async () => {
      vi.stubGlobal('fetch', vi.fn(async (url: string) =>
        (url.includes('getAllRecordings(')
          ? jsonResponse(recording)
          : new Response(JSON.stringify(TRANSCRIPT_ACCESS_DISABLED_BODY), { status: 403 }))));

      const { artifacts, failures } = await fetchTeamsCallArtifacts(input);

      expect(artifacts.map((artifact) => artifact.providerArtifactId)).toEqual(['rec-1']);
      expect(failures).toEqual([
        expect.objectContaining({ artifactType: 'transcript', code: 'transcript_access_disabled', permanent: true }),
      ]);
    });

    it('stores the transcript without speaker names when the tenant does not allow them', async () => {
      const fetchMock = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        if (url.includes('getAllRecordings(')) return jsonResponse(recording);
        if (url.includes('getAllTranscripts(')) return jsonResponse({ value: [{ id: 'tr-1', callId: 'call-1' }] });
        return init?.headers?.Accept === 'text/vtt'
          ? new Response(JSON.stringify(SPEAKER_ATTRIBUTION_NOT_ALLOWED_BODY), { status: 403 })
          : new Response(UNATTRIBUTED_TRANSCRIPT);
      });
      vi.stubGlobal('fetch', fetchMock);

      const { artifacts, failures } = await fetchTeamsCallArtifacts(input);

      expect(failures).toEqual([]);
      expect(artifacts.map((artifact) => artifact.transcriptContent)).toEqual([undefined, UNATTRIBUTED_TRANSCRIPT]);
    });

    it('keeps the recording when a transcript download fails for now', async () => {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.includes('getAllRecordings(')) return jsonResponse(recording);
        if (url.includes('getAllTranscripts(')) return jsonResponse({ value: [{ id: 'tr-1', callId: 'call-1' }] });
        return new Response('boom', { status: 503 });
      }));

      const { artifacts, failures } = await fetchTeamsCallArtifacts(input);

      expect(artifacts.map((artifact) => artifact.providerArtifactId)).toEqual(['rec-1']);
      expect(failures).toEqual([expect.objectContaining({ stage: 'content', permanent: false })]);
    });
  });

  it('T073: treats 403/404 as "nothing recorded", because Teams Phone recording is off by default', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      (url.endsWith('/recordings')
        ? new Response('{}', { status: 403 })
        : new Response('{}', { status: 404 })));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchTeamsCallArtifacts({
      tenantId: 'tenant-1',
      providerCallId: 'call-1',
      organizerUserId: 'agent-object-id',
    })).resolves.toEqual({ artifacts: [], failures: [] });
  });

  it('T073: a real Graph failure throws, so a transient error is never read as "no recording"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));

    await expect(fetchTeamsCallArtifacts({
      tenantId: 'tenant-1',
      providerCallId: 'call-1',
      organizerUserId: 'agent-object-id',
    })).rejects.toThrow(/500/);
  });

  it('T073: skips the fetch entirely when Teams is not configured for the tenant', async () => {
    graphConfig.value = null;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchTeamsCallArtifacts({
      tenantId: 'tenant-1',
      providerCallId: 'call-1',
      organizerUserId: 'agent-object-id',
    })).resolves.toEqual({ artifacts: [], failures: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('T073: downloads recording bytes with the app token', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('mp4-bytes', {
      status: 200,
      headers: { 'content-type': 'video/mp4' },
    })));

    const content = await downloadTeamsCallArtifactContent({
      tenantId: 'tenant-1',
      contentUrl: 'http://localhost:4010/v1.0/users/u/adhocCalls/call-1/recordings/rec-1/content',
    });

    expect(content?.contentType).toBe('video/mp4');
    expect(content?.buffer.toString()).toBe('mp4-bytes');
  });
});
