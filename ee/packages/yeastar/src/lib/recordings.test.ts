import { describe, expect, it } from 'vitest';
import {
  resolveResourceUrl,
  yeastarRecordingArtifacts,
  yeastarRecordingFileExtension,
  yeastarRecordingMimeType,
  yeastarRecordingStem,
} from './recordings';

const PBX = 'https://pbx.example.com';

describe('resolveResourceUrl', () => {
  it('builds a path the PBX returned onto the configured base URL', () => {
    expect(resolveResourceUrl(PBX, '/openapi/v1.0/resource/fetch?file=a.wav'))
      .toBe('https://pbx.example.com/openapi/v1.0/resource/fetch?file=a.wav');
    expect(resolveResourceUrl(PBX, 'openapi/v1.0/resource/fetch'))
      .toBe('https://pbx.example.com/openapi/v1.0/resource/fetch');
  });

  it('follows an absolute URL only on the PBX origin', () => {
    expect(resolveResourceUrl(PBX, 'https://pbx.example.com/download/a.wav'))
      .toBe('https://pbx.example.com/download/a.wav');
  });

  it('refuses an absolute URL off the PBX origin, token and all', () => {
    // The download appends the shared access token, so another host must never
    // be fetched on the PBX's word.
    expect(() => resolveResourceUrl(PBX, 'https://attacker.example/steal?x=1'))
      .toThrow(/outside https:\/\/pbx\.example\.com/);
    // A different scheme or port is a different origin.
    expect(() => resolveResourceUrl(PBX, 'http://pbx.example.com/a.wav')).toThrow(/refusing to follow/);
    expect(() => resolveResourceUrl(PBX, 'https://pbx.example.com:8443/a.wav')).toThrow(/refusing to follow/);
  });

  it('refuses a URL it cannot parse', () => {
    expect(() => resolveResourceUrl(PBX, 'https://')).toThrow(/could not be parsed/);
  });
});

describe('recording naming', () => {
  it('reads the mime type and extension from the file name', () => {
    expect(yeastarRecordingMimeType('call.mp3')).toBe('audio/mpeg');
    expect(yeastarRecordingMimeType('call.wav')).toBe('audio/wav');
    expect(yeastarRecordingMimeType(null)).toBe('audio/wav');
    expect(yeastarRecordingFileExtension('call.MP3')).toBe('mp3');
    expect(yeastarRecordingFileExtension('call.wav')).toBe('wav');
  });

  it('reduces the PBX name to a stem a download name can embed', () => {
    // The artifact id is itself a file name, so a naive name would read
    // `call-<id>-<file>.wav.wav`, and a `recording_path` fallback would embed
    // the PBX filesystem path.
    expect(yeastarRecordingStem('20261205140321-1000-call.wav')).toBe('20261205140321-1000-call');
    expect(yeastarRecordingStem('/mnt/recording/2026/12/20261205140321-1000-call.mp3'))
      .toBe('20261205140321-1000-call');
    expect(yeastarRecordingStem('C:\\records\\a.WAV')).toBe('a');
    expect(yeastarRecordingStem('')).toBe('recording');
    expect(yeastarRecordingStem(null)).toBe('recording');
  });

  it('keeps the call-end file name as the only handle on the recording', () => {
    expect(yeastarRecordingArtifacts({ recording: 'a.wav' }, '2026-12-05T14:03:21Z')).toEqual([
      {
        artifactType: 'recording',
        providerArtifactId: 'a.wav',
        contentUrl: 'a.wav',
        createdDateTime: '2026-12-05T14:03:21Z',
      },
    ]);
    expect(yeastarRecordingArtifacts({}, null)).toEqual([]);
  });
});
