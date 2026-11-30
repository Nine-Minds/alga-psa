import { describe, expect, it } from 'vitest';

import { htmlToVisibleText, parseEmailReply } from '../replyParser';
// The comment gate is pure string handling (no database, no BlockNote), so the parser's own
// suites assert the decision it makes on a parse result rather than only the parse itself.
import { hasSubstantiveReplyContent } from '../../../services/email/inboundReplyBody';

describe('replyParser provider-header heuristics', () => {
  it.each(['', '\n--- Please reply above this line ---\nOld notification'])(
    'preserves an authored inline error quotation with boundary %j',
    (boundary) => {
      const authored = 'The console reports the following error:\n> ACCESS DENIED (code 5)\n'
        + '> Retry failed.\nPlease investigate this failure.';
      const result = parseEmailReply({ text: authored + boundary });

      expect(result.sanitizedText).toBe(authored);
      expect(result.appliedHeuristics).not.toContain('quote-prefix');
    },
  );

  it('preserves header-like fields in an authored Ninja support request', () => {
    const text = `New support request from

First Name: Ada
Last Name: Example
Email: nick@example.com
Phone: 5550100
Subject: Test
Problem Description: Test Support ticket after update
Device: WORKSTATION-01
Ninja URL: https://example.rmmservice.com/#/deviceDashboard/38/overview
Device Role: WINDOWS_WORKSTATION
Organization: Example Office

Environment Variables
COMPUTERNAME: WORKSTATION-01
OS: Microsoft Windows 11 Pro Edition`;

    const result = parseEmailReply({ text });

    expect(result.strategy).toBe('fallback');
    expect(result.sanitizedText).toBe(text);
    expect(result.sanitizedText).toContain('Problem Description: Test Support ticket after update');
    expect(result.sanitizedText).toContain('OS: Microsoft Windows 11 Pro Edition');
  });

  it('trims a coherent Outlook quoted-message header block', () => {
    const result = parseEmailReply({
      text: `The restart fixed the issue. Thank you.

From: Alga Support <support@example.com>
Sent: Sunday, July 26, 2026 9:15 AM
To: Nick Green <nick@example.com>
Subject: Server offline

Previous ticket content that should not be copied.`,
    });

    expect(result.strategy).toBe('provider-header');
    expect(result.appliedHeuristics).toContain('provider-header');
    expect(result.sanitizedText).toBe('The restart fixed the issue. Thank you.');
  });

  it('trims a Gmail attribution wrapped over two lines', () => {
    const result = parseEmailReply({
      text: `Thursday afternoon works for us.

On Mon, Nov 17, 2026 at 8:42 AM Jane Client <
jane.client@example.test> wrote:

> Tell us what you need from our side before the install day.
> The laptops are still sealed in their shipping boxes.`,
    });

    expect(result.appliedHeuristics).toContain('provider-header');
    expect(result.sanitizedText).toBe('Thursday afternoon works for us.');
  });

  it('trims a single-line attribution above quoted history', () => {
    const result = parseEmailReply({
      text: `Thursday afternoon works for us.

On Mon, Nov 17, 2026 at 8:42 AM Jane Client <jane.client@example.test> wrote:

> Tell us what you need from our side before the install day.
> The laptops are still sealed in their shipping boxes.`,
    });

    expect(result.appliedHeuristics).toContain('provider-header');
    expect(result.sanitizedText).toBe('Thursday afternoon works for us.');
  });

  it('trims a Gmail attribution wrapped over three lines', () => {
    const result = parseEmailReply({
      text: `Thursday afternoon works for us.

On Mon, Nov 17, 2026 at 8:42 AM
Jane Client <
jane.client@example.test> wrote:

> Tell us what you need from our side before the install day.
> The laptops are still sealed in their shipping boxes.`,
    });

    expect(result.sanitizedText).toBe('Thursday afternoon works for us.');
    expect(result.appliedHeuristics).toContain('provider-header');
  });

  it('keeps authored text that introduces a quote of its own', () => {
    // The wrapped-attribution heuristic looks for the address Gmail wraps on and the previous
    // message below it. An author who writes "On Friday … He wrote:" above one quoted line has
    // neither, and the text after their quote is theirs to keep.
    const result = parseEmailReply({
      text: `Here is the update you asked for.

On Friday I spoke to the vendor.
He wrote:
> We ship Monday.

Please confirm the Wednesday install.`,
    });

    expect(result.sanitizedText).toContain('Here is the update you asked for.');
    expect(result.sanitizedText).toContain('On Friday I spoke to the vendor.');
    expect(result.sanitizedText).toContain('Please confirm the Wednesday install.');
  });

  it('keeps the last line when an authored sentence names an address above a quote', () => {
    // "On Tuesday I emailed <addr> …" / "She wrote:" carries an address and introduces two
    // quoted lines, but the address is not the one a provider puts right before "wrote:",
    // and the author keeps writing below the quote. Nothing here may be cut.
    const result = parseEmailReply({
      text: `On Tuesday I emailed jane.client@example.com about the invoice.
She wrote:
> please send it again
> to the new address
We have now sent it twice. Can you confirm which address is right?`,
    });

    expect(result.sanitizedText).toContain('On Tuesday I emailed jane.client@example.com about the invoice.');
    expect(result.sanitizedText).toContain('She wrote:');
    expect(result.sanitizedText).toContain('We have now sent it twice. Can you confirm which address is right?');
    // Authored lines survive on their own merit, not because the blunt keep-everything
    // fallback restored the raw body with its quoted lines.
    expect(result.sanitizedText).not.toContain('please send it again');
  });

  it('keeps an inline provider-shaped quote followed by more authored text', () => {
    // A pasted attribution with a real date and address can still be an inline quote: the
    // author writes on below it. Trailing history never has authored text after it.
    const result = parseEmailReply({
      text: `Here is where we landed with the vendor.

On Mon, Nov 17, 2026 at 8:42 AM Vendor Rep <
rep@vendor.test> wrote:

> The replacement chassis ships Monday.
> Tracking follows on Tuesday.

That timeline works for us, so please book the Wednesday install.`,
    });

    expect(result.sanitizedText).toContain('Here is where we landed with the vendor.');
    expect(result.sanitizedText).toContain('That timeline works for us, so please book the Wednesday install.');
  });

  it('keeps an answer following a three-line provider attribution', () => {
    const result = parseEmailReply({
      text: `Answers inline.
On Mon, Nov 17, 2026 at 8:42 AM
Jane Client <
jane.client@example.test> wrote:
> Do you want monitors?
> How many?
Yes please, two of them.`,
    });

    expect(result.sanitizedText).toContain('Yes please, two of them.');
    expect(result.sanitizedText).not.toContain('Do you want monitors?');
  });

  it('keeps the answer under a single-line attribution the author quoted inline', () => {
    // A reply to an Alga notification: the Alga boundary cuts the notification off, and the
    // attribution above the author's own inline quote must not take their answer with it.
    // Co-managed replies store this text verbatim, so losing it here loses the customer's words.
    const result = parseEmailReply({
      text: `Answers inline.

On Mon, Nov 17, 2026 at 8:42 AM Dana Tech <dana@msp.test> wrote:
> do you want the monitors too?

Yes please, two of them.

--- Please reply above this line ---
Ticket Update: monitor order`,
    });

    expect(result.sanitizedText).toContain('Answers inline.');
    expect(result.sanitizedText).toContain('Yes please, two of them.');
    // The question stays with the answer it belongs to: an attribution classed as introducing
    // an inline quote supplies that first run, so dropping it left the answer answering
    // nothing (alga-2026-0003353).
    expect(result.sanitizedText).toContain('do you want the monitors too?');
    expect(result.sanitizedText).not.toContain('Ticket Update');
  });

  it('keeps the answer under a single-line attribution with no Alga boundary', () => {
    const result = parseEmailReply({
      text: `Answers inline.

On Mon, Nov 17, 2026 at 8:42 AM Dana Tech <dana@msp.test> wrote:
> do you want the monitors too?

Yes please, two of them.`,
    });

    expect(result.sanitizedText).toContain('Yes please, two of them.');
  });

  it('still trims an attribution whose quoted history carries no > prefix', () => {
    // An html-to-text rendition quotes by position, not with `>`. There is no inline-quote
    // run to spot, so the attribution keeps ending the reply as it always has.
    const result = parseEmailReply({
      text: `Rebooted and all good now.

On Mon, Nov 17, 2026 at 8:42 AM Dana Tech <dana@msp.test> wrote:

Ticket Update: Printer offline
We have dispatched a technician to floor 3.`,
    });

    expect(result.appliedHeuristics).toContain('provider-header');
    expect(result.sanitizedText).toBe('Rebooted and all good now.');
  });

  // A client or gateway footer below the quote it created is furniture, not the author writing
  // on. Reading it as authored text kept the whole quoted run (and the attribution above it),
  // and the longer text then rejected a correct HTML blockquote trim (alga-2026-0003353).
  describe('a footer below trailing quoted history', () => {
    const QUOTED = [
      'Ticket Update: Printer offline',
      'We have dispatched a technician to floor 3.',
      'Please leave the machine powered on.',
    ];
    const quotedHtml = (lines: string[]) => '<div>Rebooted and all good now.</div>'
      + `<blockquote class="gmail_quote">${lines.map((line) => `<p>${line}</p>`).join('')}</blockquote>`;

    it.each([
      'Sent from my Galaxy',
      'Sent from my Galaxy S24 Ultra',
      'Sent via my BlackBerry',
      'Get Outlook for Android',
      'Confidentiality notice: this message is intended for the addressee only.',
      'This email and any attachments are confidential and intended solely for the addressee.',
      // The same stock sign-offs in the languages this parser already reads attributions in.
      // Recognizing them in English alone left every non-English client leaking the quoted
      // notification into the comment (alga-2026-0003353).
      'Von meinem iPhone gesendet',
      'Gesendet von meinem Samsung Galaxy-Smartphone',
      'Envoyé de mon iPhone',
      'Enviado desde mi iPhone',
      'Enviado do meu iPhone',
      'Inviato dal mio iPhone',
      'Obtenir Outlook pour Android',
      'Obtener Outlook para Android',
      'Holen Sie sich Outlook für Android',
      'Outlook für Android herunterladen',
      'Cette communication est confidentielle et destinée au seul destinataire.',
      'Diese E-Mail ist vertraulich und ausschliesslich für den Empfänger bestimmt.',
      'Este mensaje es confidencial y va dirigido únicamente al destinatario.',
    ])('trims the quote and keeps the HTML trim below footer %j', (footer) => {
      const body = {
        text: `Rebooted and all good now.\n\n${QUOTED.map((line) => `> ${line}`).join('\n')}\n\n${footer}`,
        html: `${quotedHtml(QUOTED)}<div>${footer}</div>`,
      };
      const result = parseEmailReply(body);

      expect(result.sanitizedText).toBe(`Rebooted and all good now.\n\n${footer}`);
      expect(result.sanitizedHtml).toBeDefined();
      expect(result.sanitizedHtml).not.toContain('blockquote');
      expect(result.appliedHeuristics).not.toContain('html-trim-rejected');
      for (const line of QUOTED) {
        expect(result.sanitizedText).not.toContain(line);
        expect(htmlToVisibleText(result.sanitizedHtml ?? '')).not.toContain(line);
      }
      // The comment gate still sees a reply, exactly as it did before PR 4533.
      expect(hasSubstantiveReplyContent(result, body)).toBe(true);
    });

    it('keeps the HTML trim when the retained quote would dwarf the authored text', () => {
      const long = Array.from({ length: 14 }, (_, index) => (
        `Line ${index + 1}: the dispatcher will call the site contact before arriving.`
      ));
      const result = parseEmailReply({
        text: `Rebooted and all good now.\n\n${long.map((line) => `> ${line}`).join('\n')}\n\nSent from my Galaxy`,
        html: `${quotedHtml(long)}<div>Sent from my Galaxy</div>`,
      });

      expect(result.sanitizedText).toBe('Rebooted and all good now.\n\nSent from my Galaxy');
      expect(result.sanitizedHtml).toBeDefined();
      expect(result.appliedHeuristics).not.toContain('html-trim-rejected');
    });

    it.each(['Lähetetty iPhonesta', 'Verzonden vanaf mijn iPhone'])(
      'discounts a quote kept only because of unrecognized sign-off %j',
      (signOff) => {
        // No pattern can list every locale's sign-off, and an unrecognized one still makes the
        // text side read the quote above it as an inline quotation. That retained quote must not
        // be measured against the HTML rendition: doing so rejected a correct blockquote trim and
        // stored the quoted history instead (alga-2026-0003353). The text keeps the quote (the
        // parser believes the author wrote below it); the stored body comes from the clean HTML.
        const result = parseEmailReply({
          text: `Rebooted and all good now.\n\n${QUOTED.map((line) => `> ${line}`).join('\n')}\n\n${signOff}`,
          html: `${quotedHtml(QUOTED)}<div>${signOff}</div>`,
        });

        expect(result.sanitizedHtml).toBeDefined();
        expect(result.appliedHeuristics).not.toContain('html-trim-rejected');
        for (const line of QUOTED) {
          expect(htmlToVisibleText(result.sanitizedHtml ?? '')).not.toContain(line);
        }
      },
    );

    it('still rejects a trim that would drop a quotation kept as authored evidence', () => {
      // The counterpart to the discount above: above our own boundary an unattributed quotation
      // is the customer's pasted evidence, so the text rendition is the one holding their
      // content and the HTML cut has to stay rejected.
      const result = parseEmailReply({
        text: 'The deployment failed with this error:\n> ACCESS DENIED (code 5).\n'
          + '> Retry failed. No machines were updated.\n\n--- Please reply above this line ---\nOld notification',
        html: '<p>The deployment failed with this error:</p><blockquote class="gmail_quote">'
          + '<p>ACCESS DENIED (code 5).</p><p>Retry failed. No machines were updated.</p></blockquote>',
      });

      expect(result.appliedHeuristics).toContain('html-trim-rejected');
      expect(result.sanitizedHtml).toBeUndefined();
      expect(result.sanitizedText).toContain('ACCESS DENIED (code 5).');
    });

    it('cuts an attribution and its history when only a footer follows the quote', () => {
      const result = parseEmailReply({
        text: 'Rebooted and all good now.\n\n'
          + 'On Mon, Nov 17, 2026 at 8:42 AM Dana Tech <dana@msp.test> wrote:\n'
          + `${QUOTED.map((line) => `> ${line}`).join('\n')}\n\nSent from my Galaxy`,
      });

      expect(result.sanitizedText).toBe('Rebooted and all good now.');
      expect(result.appliedHeuristics).toContain('provider-header');
    });
  });

  it('keeps every quoted question with the answer below it', () => {
    // An attribution classed as introducing inline quotes supplies the first question, so
    // dropping that one run left the first answer answering nothing (alga-2026-0003353).
    const text = 'On Mon, Nov 17, 2026 at 8:42 AM Dana Tech <dana@msp.test> wrote:\n'
      + '> Do you want monitors?\nYes\n> How many?\nTwo\n> Which size?\n27 inch';
    const result = parseEmailReply({ text });

    expect(result.sanitizedText).toBe(text);
  });
});
