import { describe, expect, it } from 'vitest';
import { classifySubjectPrefix } from '../subjectPrefix';

describe('classifySubjectPrefix', () => {
  it.each([
    'Re: Printer', 'RE: Printer', 're : Printer', '  AW: Drucker', 'SV: Skrivare', 'Antw: Printer', 'Odp: Drukarka',
    'R: Stampante', 'RIF: Stampante', 'RES: Impressora', 'Re[2]: Printer', 'Re(3): Printer', 'Re^2: Printer',
    'Re\uFF1APrinter', 'Re: Fwd: Printer',
  ])('reply: %j', (subject) => {
    expect(classifySubjectPrefix(subject)).toBe('reply');
  });

  it.each(['Fwd: Printer', 'FW: Printer', 'WG: Drucker', 'TR: Imprimante', 'I: Stampante', 'ENC: Impressora', 'Fwd: Re: Printer'])(
    'forward: %j',
    (subject) => {
      expect(classifySubjectPrefix(subject)).toBe('forward');
    }
  );

  it.each([
    '', null, undefined, 'Printer', 'Ticket 12 has been updated', 'New Comment on Ticket: Re: Printer',
    'Automatic reply: Printer', 'Request: Printer', '[Ticket 12] Re: Printer', 'Re Printer',
  ])('none: %j', (subject) => {
    expect(classifySubjectPrefix(subject)).toBe('none');
  });
});
