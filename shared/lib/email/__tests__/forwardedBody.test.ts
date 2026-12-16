import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { extractNewTicketBody } from '../forwardedBody';
import { newTicketBodyForDescription, replyBodyForComment } from '../../../services/email/inboundReplyBody';
import { isOriginalEmailArchivable } from '../../../services/email/inboundEmailArtifactHelpers';

const dir = path.dirname(fileURLToPath(import.meta.url));
const fx = (name: string) => fs.readFileSync(path.join(dir, '..', '__fixtures__', name), 'utf8');

describe('extractNewTicketBody', () => {
  it('mode A: Gmail dashed marker returns the note only', () => {
    const r = extractNewTicketBody({ text: fx('forward-gmail-note.txt'), archiveConfirmed: true });
    expect(r.mode).toBe('A');
    expect(r.text).toBe('Please look at this one today.');
    expect(r.warnings).toEqual([]);
  });

  it('mode A: Apple "Begin forwarded message:" returns the note only', () => {
    const r = extractNewTicketBody({ text: fx('forward-apple-note.txt'), archiveConfirmed: true });
    expect(r.mode).toBe('A');
    expect(r.text).toBe('Can you take this?');
  });

  it('mode A: HTML cut at divRplyFwdMsg (with its hr) when confident', () => {
    const html = fx('forward-outlook-html-only.html');
    const r = extractNewTicketBody({ html, archiveConfirmed: true });
    expect(r.mode).toBe('A');
    expect(r.text).toBe('Please handle.');
    expect(r.html).toBe('<html><body><div>Please handle.</div>');
  });

  it('mode A: HTML is derived from text when the container is not recognised', () => {
    const r = extractNewTicketBody({
      text: 'Note here\n\n________________________________\nFrom: A <a@x.example>\nSent: Monday\nTo: b@x.example\nSubject: S\n\nbody',
      html: '<div>Note here</div><p><b>From:</b> A</p>',
      archiveConfirmed: true,
    });
    expect(r.mode).toBe('A');
    expect(r.html).toBeUndefined();
    expect(r.warnings).toContain('forward-html-derived-from-text');
  });

  it('mode B: bare Outlook forward with 3-deep chain keeps first message and attribution only', () => {
    const r = extractNewTicketBody({ text: fx('forward-outlook-bare-nested.txt'), archiveConfirmed: true });
    expect(r.mode).toBe('B');
    expect(r.text).toBe(
      'From: Dana Client <dana@client.example> · Sent: Monday, December 1, 2025 9:00 AM · Subject: FW: Printer down\n\nThe printer on floor 2 is offline.',
    );
    expect(r.text).not.toMatch(/Second level|Third level|Deep Signature|Acme/);
  });

  it('mode B: a mid-message "Thanks!" does not drop the actual issue', () => {
    const text = '---------- Forwarded message ---------\nFrom: Bob <bob@client.example>\nDate: Mon, Dec 1, 2025\nSubject: Jam\nTo: help@msp.example\n\nHi team,\nThanks!\nThe printer on floor 2 is jammed again.\nIt shows error 50.\nCan someone look today?\nBob';
    const r = extractNewTicketBody({ text, archiveConfirmed: true });
    expect(r.mode).toBe('B');
    expect(r.text).toContain('The printer on floor 2 is jammed again.');
    expect(r.text).toContain('Can someone look today?');
  });

  it('mode B: a real sign-off block is still trimmed', () => {
    const text = '---------- Forwarded message ---------\nFrom: Bob <bob@client.example>\nDate: Mon, Dec 1, 2025\nSubject: Jam\nTo: help@msp.example\n\nPrinter is jammed.\n\nThanks,\nBob Smith\nAcme IT\n555-1234';
    const r = extractNewTicketBody({ text, archiveConfirmed: true });
    expect(r.mode).toBe('B');
    expect(r.text).toContain('Printer is jammed.');
    expect(r.text).not.toMatch(/Bob Smith|Acme IT|555-1234/);
  });

  it('mode A: a mid-note "Thanks!" keeps the note', () => {
    const text = 'Hi,\nThanks!\nPlease handle this printer issue today.\nPat\n\n---------- Forwarded message ---------\nFrom: Bob <bob@client.example>\nDate: d\nSubject: s\nTo: h@msp.example\n\nbody';
    const r = extractNewTicketBody({ text, archiveConfirmed: true });
    expect(r.mode).toBe('A');
    expect(r.text).toContain('Please handle this printer issue today.');
  });

  it('mode B: HTML-only Outlook (<b>From:</b>) takes text from visible HTML', () => {
    const r = extractNewTicketBody({ html: fx('forward-outlook-html-bare.html'), archiveConfirmed: true });
    expect(r.mode).toBe('B');
    expect(r.text).toContain('From: Dana Client <dana@client.example>');
    expect(r.text).toContain('Subject: Disk full');
    expect(r.text).toContain('The disk is full.');
  });

  it('mode C: archive not confirmed keeps today\'s body and warns', () => {
    const input = { text: fx('forward-gmail-note.txt'), archiveConfirmed: false };
    const r = extractNewTicketBody(input);
    expect(r.mode).toBe('C');
    expect(r.text).toBe(input.text);
    expect(r.warnings).toContain('forward-extract-fallback');
  });

  it('mode C: empty mail warns', () => {
    const r = extractNewTicketBody({ text: '  ', html: '', archiveConfirmed: true });
    expect(r.mode).toBe('C');
    expect(r.warnings).toContain('forward-extract-fallback');
  });

  it('mode C: marker without a coherent envelope is ambiguous', () => {
    const text = '---------- Forwarded message ---------\nsomething odd\nno headers';
    const r = extractNewTicketBody({ text, archiveConfirmed: true });
    expect(r.mode).toBe('C');
    expect(r.text).toBe(text);
    expect(r.warnings).toContain('forward-extract-fallback');
  });

  it('mode B: keeps the first paragraph when it runs straight on from the envelope', () => {
    const r = extractNewTicketBody({ text: fx('forward-outlook-bare-no-blank.txt'), archiveConfirmed: true });
    expect(r.mode).toBe('B');
    expect(r.text).toBe(
      'From: Jane Doe <jane@client.example> · Sent: Monday, November 3, 2026 9:00 AM · Subject: Printer down\n\n'
        + 'The printer on floor 2 is down again.\nPlease help.\n\nIt started after the update last night.',
    );
    expect(r.text).not.toMatch(/Did you try restarting|Earlier Person/);
  });

  it('mode C: a pasted envelope inside a new mail keeps the whole body', () => {
    const text = fx('new-mail-pasted-envelope.txt');
    const r = extractNewTicketBody({ text, archiveConfirmed: true });
    expect(r.mode).toBe('C');
    expect(r.text).toBe(text);
    expect(r.warnings).toEqual(['forward-envelope-unseparated', 'forward-extract-fallback']);
  });

  it('mode A: an envelope under a note still trims when a recognised HTML container confirms it', () => {
    const r = extractNewTicketBody({
      text: 'Please handle.\n\nFrom: Dana <dana@client.example>\nSent: Monday\nTo: help@msp.example\nSubject: Disk\n\nThe disk is full.',
      html: fx('forward-outlook-html-only.html'),
      archiveConfirmed: true,
    });
    expect(r.mode).toBe('A');
    expect(r.text).toBe('Please handle.');
  });

  it('mode C without warning when the mail is not a forward', () => {
    const r = extractNewTicketBody({ text: 'My printer is broken.', archiveConfirmed: true });
    expect(r.mode).toBe('C');
    expect(r.warnings).toEqual([]);
  });
});

describe('newTicketBodyForDescription', () => {
  const body = { text: fx('forward-gmail-note.txt') };
  const parsed = { sanitizedText: 'PARSED', sanitizedHtml: undefined };

  it('trims when the archive is confirmed', () => {
    expect(newTicketBodyForDescription(parsed, body, { archiveConfirmed: true }).text).toBe('Please look at this one today.');
  });

  it('is identical to replyBodyForComment otherwise', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(newTicketBodyForDescription(parsed, body, { archiveConfirmed: false })).toEqual(replyBodyForComment(parsed, body));
    expect(newTicketBodyForDescription(undefined, body, { archiveConfirmed: false })).toEqual(replyBodyForComment(undefined, body));
  });
});

describe('isOriginalEmailArchivable', () => {
  const raw = Buffer.from('From: a@x.example\nSubject: s\n\nbody').toString('base64');
  it('requires raw MIME within the cap and no over-cap skip', () => {
    expect(isOriginalEmailArchivable({ rawMimeBase64: raw })).toBe(true);
    expect(isOriginalEmailArchivable({ rawMimeBase64: raw }, 5)).toBe(false);
    expect(isOriginalEmailArchivable({})).toBe(false);
    expect(isOriginalEmailArchivable({ rawMimeBase64: raw, ingressSkipReasons: [{ reason: 'raw_mime_over_max_bytes' }] })).toBe(false);
  });
});
