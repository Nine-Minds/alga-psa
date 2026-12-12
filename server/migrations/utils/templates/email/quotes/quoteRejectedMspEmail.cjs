'use strict';

/**
 * Source-of-truth: quote-rejected-msp-email.
 *
 * Sent to the MSP staff who own a quote when a client rejects it. Every
 * supported locale is covered; the notification email service resolves the
 * recipient's locale (falling back to English).
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');

const TEMPLATE_NAME = 'quote-rejected-msp-email';
const SUBTYPE_NAME = 'Quote Rejected';

const COPY = {
  en: {
    subject: 'Quote {{quoteNumber}} rejected by {{clientName}}',
    headerLabel: 'Quote rejected',
    headerMeta: 'From {{clientName}}',
    heading: 'A client rejected your quote',
    intro: '{{clientName}} has rejected the following quote.',
    clientLabel: 'Client',
    quoteLabel: 'Quote',
    totalLabel: 'Total',
    reasonLabel: 'Reason',
    signerLabel: 'Decision by',
    cta: 'Open the quote',
    footer: 'Powered by AlgaPSA',
    textHeading: 'A client rejected your quote',
    textCta: 'Open the quote',
  },
  fr: {
    subject: 'Devis {{quoteNumber}} refusé par {{clientName}}',
    headerLabel: 'Devis refusé',
    headerMeta: 'De {{clientName}}',
    heading: 'Un client a refusé votre devis',
    intro: '{{clientName}} a refusé le devis suivant.',
    clientLabel: 'Client',
    quoteLabel: 'Devis',
    totalLabel: 'Total',
    reasonLabel: 'Motif',
    signerLabel: 'Décision de',
    cta: 'Ouvrir le devis',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Un client a refusé votre devis',
    textCta: 'Ouvrir le devis',
  },
  es: {
    subject: 'Cotización {{quoteNumber}} rechazada por {{clientName}}',
    headerLabel: 'Cotización rechazada',
    headerMeta: 'De {{clientName}}',
    heading: 'Un cliente ha rechazado su cotización',
    intro: '{{clientName}} ha rechazado la siguiente cotización.',
    clientLabel: 'Cliente',
    quoteLabel: 'Cotización',
    totalLabel: 'Total',
    reasonLabel: 'Motivo',
    signerLabel: 'Decisión de',
    cta: 'Abrir la cotización',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Un cliente ha rechazado su cotización',
    textCta: 'Abrir la cotización',
  },
  de: {
    subject: 'Angebot {{quoteNumber}} von {{clientName}} abgelehnt',
    headerLabel: 'Angebot abgelehnt',
    headerMeta: 'Von {{clientName}}',
    heading: 'Ein Kunde hat Ihr Angebot abgelehnt',
    intro: '{{clientName}} hat das folgende Angebot abgelehnt.',
    clientLabel: 'Kunde',
    quoteLabel: 'Angebot',
    totalLabel: 'Gesamtbetrag',
    reasonLabel: 'Grund',
    signerLabel: 'Entscheidung von',
    cta: 'Angebot öffnen',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Ein Kunde hat Ihr Angebot abgelehnt',
    textCta: 'Angebot öffnen',
  },
  nl: {
    subject: 'Offerte {{quoteNumber}} afgewezen door {{clientName}}',
    headerLabel: 'Offerte afgewezen',
    headerMeta: 'Van {{clientName}}',
    heading: 'Een klant heeft uw offerte afgewezen',
    intro: '{{clientName}} heeft de volgende offerte afgewezen.',
    clientLabel: 'Klant',
    quoteLabel: 'Offerte',
    totalLabel: 'Totaal',
    reasonLabel: 'Reden',
    signerLabel: 'Beslissing door',
    cta: 'Offerte openen',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Een klant heeft uw offerte afgewezen',
    textCta: 'Offerte openen',
  },
  it: {
    subject: 'Preventivo {{quoteNumber}} rifiutato da {{clientName}}',
    headerLabel: 'Preventivo rifiutato',
    headerMeta: 'Da {{clientName}}',
    heading: 'Un cliente ha rifiutato il tuo preventivo',
    intro: '{{clientName}} ha rifiutato il seguente preventivo.',
    clientLabel: 'Cliente',
    quoteLabel: 'Preventivo',
    totalLabel: 'Totale',
    reasonLabel: 'Motivo',
    signerLabel: 'Decisione di',
    cta: 'Apri il preventivo',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Un cliente ha rifiutato il tuo preventivo',
    textCta: 'Apri il preventivo',
  },
  pl: {
    subject: 'Wycena {{quoteNumber}} odrzucona przez {{clientName}}',
    headerLabel: 'Wycena odrzucona',
    headerMeta: 'Od {{clientName}}',
    heading: 'Klient odrzucił Twoją wycenę',
    intro: '{{clientName}} odrzucił następującą wycenę.',
    clientLabel: 'Klient',
    quoteLabel: 'Wycena',
    totalLabel: 'Suma',
    reasonLabel: 'Powód',
    signerLabel: 'Decyzja',
    cta: 'Otwórz wycenę',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Klient odrzucił Twoją wycenę',
    textCta: 'Otwórz wycenę',
  },
  pt: {
    subject: 'Cotação {{quoteNumber}} rejeitada por {{clientName}}',
    headerLabel: 'Cotação rejeitada',
    headerMeta: 'De {{clientName}}',
    heading: 'Um cliente rejeitou a sua cotação',
    intro: '{{clientName}} rejeitou a seguinte cotação.',
    clientLabel: 'Cliente',
    quoteLabel: 'Cotação',
    totalLabel: 'Total',
    reasonLabel: 'Motivo',
    signerLabel: 'Decisão de',
    cta: 'Abrir a cotação',
    footer: 'Powered by AlgaPSA',
    textHeading: 'Um cliente rejeitou a sua cotação',
    textCta: 'Abrir a cotação',
  },
  af: {
    subject: 'Kwotasie {{quoteNumber}} is deur {{clientName}} afgewys',
    headerLabel: 'Kwotasie afgewys',
    headerMeta: 'Van {{clientName}}',
    heading: '’n Kliënt het u kwotasie afgewys',
    intro: '{{clientName}} het die volgende kwotasie afgewys.',
    clientLabel: 'Kliënt',
    quoteLabel: 'Kwotasie',
    totalLabel: 'Totaal',
    reasonLabel: 'Rede',
    signerLabel: 'Besluit geneem deur',
    cta: 'Maak die kwotasie oop',
    footer: 'Moontlik gemaak deur AlgaPSA',
    textHeading: '’n Kliënt het u kwotasie afgewys',
    textCta: 'Maak die kwotasie oop',
  },
  sv: {
    subject: 'Offert {{quoteNumber}} avvisad av {{clientName}}',
    headerLabel: 'Offert avvisad',
    headerMeta: 'Från {{clientName}}',
    heading: 'En kund har avvisat din offert',
    intro: '{{clientName}} har avvisat följande offert.',
    clientLabel: 'Kund',
    quoteLabel: 'Offert',
    totalLabel: 'Totalt',
    reasonLabel: 'Orsak',
    signerLabel: 'Beslut av',
    cta: 'Öppna offerten',
    footer: 'Powered by AlgaPSA',
    textHeading: 'En kund har avvisat din offert',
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
      {{#if rejectionReason}}
      ${row(c.reasonLabel, '{{rejectionReason}}')}
      {{/if}}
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
    '{{#if rejectionReason}}' + c.reasonLabel + ': {{rejectionReason}}{{/if}}',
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
