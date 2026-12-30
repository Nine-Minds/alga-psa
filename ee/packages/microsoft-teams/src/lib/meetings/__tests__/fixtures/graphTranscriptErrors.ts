/**
 * Microsoft's own error bodies. The first two were copied from production logs on
 * 2026-12-29 (request ids replaced); the third is from the Graph documentation:
 * https://learn.microsoft.com/en-us/microsoftteams/meeting-transcript-api-access
 */
const requestInfo = {
  date: '2026-12-29T18:31:02',
  'request-id': '00000000-0000-4000-8000-000000000001',
  'client-request-id': '00000000-0000-4000-8000-000000000002',
};

export const TRANSCRIPT_ACCESS_DISABLED_BODY = {
  error: {
    code: 'Forbidden',
    message: 'Graph API access to transcripts is disabled for this tenant.',
    innerError: {
      code: 'GraphAccessToTranscriptsDisabled',
      message: 'Graph API access to transcripts is disabled for this tenant.',
      ...requestInfo,
    },
  },
};

export const MEETING_NOT_FOUND_BODY = {
  error: {
    code: 'NotFound',
    message: '3004: Specified meeting is not found',
    innerError: requestInfo,
  },
};

const ATTRIBUTION_MESSAGE =
  "Speaker-attributed transcript content is disabled for this tenant. Retry with Accept 'application/vnd.microsoft.graph.transcript+text'.";

export const SPEAKER_ATTRIBUTION_NOT_ALLOWED_BODY = {
  error: {
    code: 'Forbidden',
    message: ATTRIBUTION_MESSAGE,
    innerError: {
      code: 'SpeakerAttributionNotAllowed',
      message: ATTRIBUTION_MESSAGE,
      ...requestInfo,
    },
  },
};

/** The format without speaker names: no `WEBVTT` header and no `<v>` tags. */
export const UNATTRIBUTED_TRANSCRIPT =
  '00:00:16.246 --> 00:00:17.726\nThis is a transcript test.\n\n00:00:18.000 --> 00:00:20.500\nIt has two lines.';
