'use strict';

/**
 * Source-of-truth: quote-accepted-msp-email.
 *
 * Sent to the MSP staff who own a quote when a client accepts it. Every
 * supported locale is covered; the notification email service resolves the
 * recipient's locale (falling back to English).
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');

const TEMPLATE_NAME = 'quote-accepted-msp-email';
const SUBTYPE_NAME = 'Quote Accepted';

const COPY = {
  en: {
    subject: 'Quote {{quoteNumber}} accepted by {{clientName}}',
    headerLabel: 'Quote accepted',
    headerMeta: 'From {{clientName}}',
    heading: 'A client accepted your quote',
    intro: '{{clientName}} has accepted the following quote.',
    clientLabel: 'Client',
    quoteLabel: 'Quote',
    totalLabel: 'Total',
    signerLabel: 'Signed by',
    cta: 'Open the quote',
    footer: 'Powered by AlgaPSA',
    textHeading: 'A client accepted your quote',
    textCta: 'Open the quote',
  },
  fr: {
    subject: 'Devis {{quoteNumber}} accepté par {{clientName}}',
    headerLabel: 'Devis accepté',
    headerMeta: 'De {{clientName}}',
    heading: 'Un client a accepté votre devis',
    intro: '{{clientName}} a accepté le devis suivant.',
    clientLabel: 'Client',
    quoteLabel: 'Devis',
    totalLabel: 'Total',
    signerLabel: 'Signé par',
    cta: 'Ouvrir le devis',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Un client a accepté votre devis',
    textCta: 'Ouvrir le devis',
  },
  es: {
    subject: 'Cotización {{quoteNumber}} aceptada por {{clientName}}',
    headerLabel: 'Cotización aceptada',
    headerMeta: 'De {{clientName}}',
    heading: 'Un cliente ha aceptado su cotización',
    intro: '{{clientName}} ha aceptado la siguiente cotización.',
    clientLabel: 'Cliente',
    quoteLabel: 'Cotización',
    totalLabel: 'Total',
    signerLabel: 'Firmado por',
    cta: 'Abrir la cotización',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Un cliente ha aceptado su cotización',
    textCta: 'Abrir la cotización',
  },
  de: {
    subject: 'Angebot {{quoteNumber}} von {{clientName}} angenommen',
    headerLabel: 'Angebot angenommen',
    headerMeta: 'Von {{clientName}}',
    heading: 'Ein Kunde hat Ihr Angebot angenommen',
    intro: '{{clientName}} hat das folgende Angebot angenommen.',
    clientLabel: 'Kunde',
    quoteLabel: 'Angebot',
    totalLabel: 'Gesamtbetrag',
    signerLabel: 'Unterzeichnet von',
    cta: 'Angebot öffnen',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Ein Kunde hat Ihr Angebot angenommen',
    textCta: 'Angebot öffnen',
  },
  nl: {
    subject: 'Offerte {{quoteNumber}} geaccepteerd door {{clientName}}',
    headerLabel: 'Offerte geaccepteerd',
    headerMeta: 'Van {{clientName}}',
    heading: 'Een klant heeft uw offerte geaccepteerd',
    intro: '{{clientName}} heeft de volgende offerte geaccepteerd.',
    clientLabel: 'Klant',
    quoteLabel: 'Offerte',
    totalLabel: 'Totaal',
    signerLabel: 'Ondertekend door',
    cta: 'Offerte openen',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Een klant heeft uw offerte geaccepteerd',
    textCta: 'Offerte openen',
  },
  it: {
    subject: 'Preventivo {{quoteNumber}} accettato da {{clientName}}',
    headerLabel: 'Preventivo accettato',
    headerMeta: 'Da {{clientName}}',
    heading: 'Un cliente ha accettato il tuo preventivo',
    intro: '{{clientName}} ha accettato il seguente preventivo.',
    clientLabel: 'Cliente',
    quoteLabel: 'Preventivo',
    totalLabel: 'Totale',
    signerLabel: 'Firmato da',
    cta: 'Apri il preventivo',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Un cliente ha accettato il tuo preventivo',
    textCta: 'Apri il preventivo',
  },
  pl: {
    subject: 'Wycena {{quoteNumber}} zaakceptowana przez {{clientName}}',
    headerLabel: 'Wycena zaakceptowana',
    headerMeta: 'Od {{clientName}}',
    heading: 'Klient zaakceptował Twoją wycenę',
    intro: '{{clientName}} zaakceptował następującą wycenę.',
    clientLabel: 'Klient',
    quoteLabel: 'Wycena',
    totalLabel: 'Suma',
    signerLabel: 'Podpisane przez',
    cta: 'Otwórz wycenę',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Klient zaakceptował Twoją wycenę',
    textCta: 'Otwórz wycenę',
  },
  pt: {
    subject: 'Cotação {{quoteNumber}} aceita por {{clientName}}',
    headerLabel: 'Cotação aceita',
    headerMeta: 'De {{clientName}}',
    heading: 'Um cliente aceitou a sua cotação',
    intro: '{{clientName}} aceitou a seguinte cotação.',
    clientLabel: 'Cliente',
    quoteLabel: 'Cotação',
    totalLabel: 'Total',
    signerLabel: 'Assinado por',
    cta: 'Abrir a cotação',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Um cliente aceitou a sua cotação',
    textCta: 'Abrir a cotação',
  },
  af: {
    subject: 'Kwotasie {{quoteNumber}} is deur {{clientName}} aanvaar',
    headerLabel: 'Kwotasie aanvaar',
    headerMeta: 'Van {{clientName}}',
    heading: '’n Kliënt het u kwotasie aanvaar',
    intro: '{{clientName}} het die volgende kwotasie aanvaar.',
    clientLabel: 'Kliënt',
    quoteLabel: 'Kwotasie',
    totalLabel: 'Totaal',
    signerLabel: 'Onderteken deur',
    cta: 'Maak die kwotasie oop',
    footer: 'Moontlik gemaak deur AlgaPSA',
    textHeading: '’n Kliënt het u kwotasie aanvaar',
    textCta: 'Maak die kwotasie oop',
  },
  sv: {
    subject: 'Offert {{quoteNumber}} accepterad av {{clientName}}',
    headerLabel: 'Offert accepterad',
    headerMeta: 'Från {{clientName}}',
    heading: 'En kund har accepterat din offert',
    intro: '{{clientName}} har accepterat följande offert.',
    clientLabel: 'Kund',
    quoteLabel: 'Offert',
    totalLabel: 'Totalt',
    signerLabel: 'Signerad av',
    cta: 'Öppna offerten',
    footer: 'Powered by AlgaPSA',
    textHeading: 'En kund har accepterat din offert',
    textCta: 'Öppna offerten',
  },
};

const row = (label, value) =>
  `<tr><td style="padding:6px 0;color:#64748b;">${label}</td><td style="padding:6px 0;text-align:right;"><strong>${value}</strong></td></tr>`;

function buildBodyHtml(c) {
  return `
    <h1 style="margin:0 0 16px;font-size:22px;line-height:30px;">${c.heading}</h1>
    <p style="margin:0 0 16px;">${c.intro}</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 16px;">
      ${row(c.clientLabel, '{{clientName}}')}
      ${row(c.quoteLabel, '{{quoteNumber}}')}
      ${row(c.totalLabel, '{{quoteTotal}}')}
      {{#if signerName}}
      ${row(c.signerLabel, '{{signerName}}{{#if signerTitle}} ({{signerTitle}}){{/if}}')}
      {{/if}}
    </table>
    <p style="margin:20px 0 0;"><a href="{{quoteUrl}}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#8A4DEA;color:#ffffff;text-decoration:none;font-weight:600;">${c.cta}</a></p>
  `;
}

function buildText(c) {
  return [
    c.textHeading,
    '',
    '{{clientName}}',
    c.quoteLabel + ': {{quoteNumber}}',
    c.totalLabel + ': {{quoteTotal}}',
    '{{#if signerName}}' + c.signerLabel + ': {{signerName}}{{#if signerTitle}} ({{signerTitle}}){{/if}}{{/if}}',
    '',
    c.textCta + ': {{quoteUrl}}',
  ].join('\n');
}

function getTemplate() {
  return {
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    translations: Object.entries(COPY).map(([language, copy]) => ({
      language,
      subject: copy.subject,
      htmlContent: wrapEmailLayout({
        language,
        headerLabel: copy.headerLabel,
        headerTitle: '{{quoteNumber}}',
        headerMeta: copy.headerMeta,
        bodyHtml: buildBodyHtml(copy),
        footerText: copy.footer,
      }),
      textContent: buildText(copy),
    })),
  };
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
