import { describe, expect, it } from 'vitest';
import {
  buildQuickCallHref,
  quickCallClaimsOnOpen,
  MAX_CALL_NUMBER_LENGTH,
  parseQuickCallDirection,
  parseQuickCallNumber,
  quickCallLinkTemplate,
} from './quickCallRoute';

describe('parseQuickCallNumber', () => {
  it('takes a normal E.164 number', () => {
    expect(parseQuickCallNumber('+15551234567')).toEqual({ number: '+15551234567', reason: 'ok' });
  });

  it('restores a raw + that the query string turned into a space', () => {
    // `?number=+15551234567` arrives as ' 15551234567'.
    expect(parseQuickCallNumber(' 15551234567')).toEqual({ number: '+15551234567', reason: 'ok' });
  });

  it('keeps a number a dialler formatted, for the matcher to normalize', () => {
    expect(parseQuickCallNumber('(555) 123-4567').number).toBe('(555) 123-4567');
    expect(parseQuickCallNumber('555.123.4567').number).toBe('555.123.4567');
  });

  it('reads an anonymous caller as anonymous, not as a bad number', () => {
    for (const value of ['anonymous', 'Anonymous', 'unknown', 'private', 'withheld']) {
      expect(parseQuickCallNumber(value)).toEqual({ number: null, reason: 'anonymous' });
    }
  });

  it('reports a missing number', () => {
    expect(parseQuickCallNumber(null).reason).toBe('missing');
    expect(parseQuickCallNumber(undefined).reason).toBe('missing');
    expect(parseQuickCallNumber('   ').reason).toBe('missing');
  });

  it('refuses malformed input instead of guessing', () => {
    expect(parseQuickCallNumber('not-a-number').reason).toBe('malformed');
    expect(parseQuickCallNumber('++').reason).toBe('malformed');
    expect(parseQuickCallNumber('12').reason).toBe('malformed');
    expect(parseQuickCallNumber('<script>alert(1)</script>').reason).toBe('malformed');
  });

  it('bounds the length', () => {
    expect(parseQuickCallNumber('1'.repeat(MAX_CALL_NUMBER_LENGTH + 1)).reason).toBe('too_long');
  });

  it('strips anything that is not part of a phone number', () => {
    expect(parseQuickCallNumber("+1555123456'; drop--").number).toBe('+1555123456');
  });
});

describe('parseQuickCallDirection', () => {
  it('defaults to inbound and only accepts the two it knows', () => {
    expect(parseQuickCallDirection('outbound')).toBe('outbound');
    expect(parseQuickCallDirection('inbound')).toBe('inbound');
    expect(parseQuickCallDirection('sideways')).toBe('inbound');
    expect(parseQuickCallDirection(null)).toBe('inbound');
  });
});

describe('buildQuickCallHref', () => {
  it('encodes what it is given and nothing else', () => {
    expect(buildQuickCallHref({ number: '+15551234567', callId: 'c 1', provider: 'yeastar' }))
      .toBe('/msp/call?number=%2B15551234567&callId=c+1&provider=yeastar');
    expect(buildQuickCallHref()).toBe('/msp/call');
  });
});

describe('quickCallClaimsOnOpen', () => {
  it('is true only for the card’s own "New ticket", which is what claims the call', () => {
    // The template pasted into a softphone carries no `claim`, so opening it
    // creates nothing at all — not even a claim row.
    expect(quickCallClaimsOnOpen(buildQuickCallHref({ number: '+15551234567' }).includes('claim=') ? '1' : null))
      .toBe(false);
    const fromCard = new URL(`https://example.test${buildQuickCallHref({ number: '+1', claim: true })}`);
    expect(quickCallClaimsOnOpen(fromCard.searchParams.get('claim'))).toBe(true);
    expect(quickCallClaimsOnOpen('yes')).toBe(false);
    expect(quickCallClaimsOnOpen(undefined)).toBe(false);
  });
});

describe('quickCallLinkTemplate', () => {
  it('is a pasteable template, whatever trailing slashes the origin has', () => {
    expect(quickCallLinkTemplate('https://app.example.com/')).toBe('https://app.example.com/msp/call?number={number}');
    expect(quickCallLinkTemplate('https://app.example.com')).toBe('https://app.example.com/msp/call?number={number}');
  });
});
