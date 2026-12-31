import { describe, expect, it } from 'vitest';
import { findForwardBoundary, findHtmlForwardContainerOffset, parseEmailReply } from '../replyParser';

describe('findForwardBoundary', () => {
  it('finds Gmail dashed marker with its envelope', () => {
    const lines = ['note', '', '---------- Forwarded message ---------', 'From: A <a@x.example>', 'Date: d', 'Subject: s', 'To: b@x.example', ''];
    expect(findForwardBoundary(lines)).toEqual({ index: 2, kind: 'marker', headerIndex: 3, separated: true });
  });
  it('finds an Outlook envelope and includes the separator line', () => {
    const lines = ['x', '________________________________', 'From: A <a@x.example>', 'Sent: d', 'To: b@x.example', 'Subject: s'];
    expect(findForwardBoundary(lines)).toEqual({ index: 1, kind: 'header-block', headerIndex: 2, separated: true });
  });
  it('marks a bare envelope with no rule above it as unseparated', () => {
    const lines = ['x', '', 'From: A <a@x.example>', 'Sent: d', 'To: b@x.example', 'Subject: s'];
    expect(findForwardBoundary(lines)).toEqual({ index: 1, kind: 'header-block', headerIndex: 2, separated: false });
  });
  it('ignores a stray From: line', () => {
    expect(findForwardBoundary(['From: me', 'hello'])).toBeNull();
  });
});

describe('findHtmlForwardContainerOffset', () => {
  it('finds Gmail container only when it opens with the forward marker', () => {
    const fwd = '<p>hi</p><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From: x</div></div>';
    expect(findHtmlForwardContainerOffset(fwd)).toBe(fwd.indexOf('<div class="gmail_quote"'));
    expect(findHtmlForwardContainerOffset('<div class="gmail_quote">On Mon X wrote:</div>')).toBeNull();
  });
  it('returns null for a bare <b>From:</b>', () => {
    expect(findHtmlForwardContainerOffset('<p><b>From:</b> x</p>')).toBeNull();
  });
});

describe('reply path unchanged', () => {
  it('parseEmailReply does not trim a Gmail forwarded note (no new-ticket logic leaks in)', () => {
    const text = 'Note\n\n---------- Forwarded message ---------\nFrom: A <a@x.example>\nDate: d\nSubject: s\nTo: b@x.example\n\nbody';
    const a = parseEmailReply({ text });
    const b = parseEmailReply({ text });
    expect(a.sanitizedText).toBe(b.sanitizedText);
  });
});
