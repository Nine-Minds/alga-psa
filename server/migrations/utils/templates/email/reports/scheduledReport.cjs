'use strict';

/**
 * The mail a scheduled report arrives in.
 *
 * The report itself is the attachment; this is the covering note. The live-report
 * link block renders only when `reportLink` is non-empty, which is how a client
 * contact's copy carries no MSP deep link at all (the send handler passes an
 * empty string for them).
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');

const TEMPLATE_NAME = 'scheduled-report';
const SUBTYPE_NAME = 'Scheduled Report Delivery';

const COPY = {
  af: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Geskeduleerde verslag',
    heading: '{{reportTitle}}',
    intro: 'Hallo {{recipientName}}, hier is die verslag wat u volgens die skedule ontvang.',
    windowLabel: 'Tydperk gedek',
    scheduleLabel: 'Skedule',
    attachmentNote: 'Die verslag is by hierdie boodskap aangeheg.',
    cta: 'Maak die huidige verslag oop',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Aangedryf deur AlgaPSA',
    textOpen: 'Maak die huidige verslag oop',
  },
  en: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Scheduled report',
    heading: '{{reportTitle}}',
    intro: 'Hello {{recipientName}}, here is the report you are scheduled to receive.',
    windowLabel: 'Period covered',
    scheduleLabel: 'Schedule',
    attachmentNote: 'The report is attached to this message.',
    cta: 'Open the live report',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Powered by AlgaPSA',
    textOpen: 'Open the live report',
  },
  fr: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Rapport planifié',
    heading: '{{reportTitle}}',
    intro: 'Bonjour {{recipientName}}, voici le rapport que vous devez recevoir.',
    windowLabel: 'Période couverte',
    scheduleLabel: 'Planification',
    attachmentNote: 'Le rapport est joint à ce message.',
    cta: 'Ouvrir le rapport en direct',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Propulsé par AlgaPSA',
    textOpen: 'Ouvrir le rapport en direct',
  },
  es: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Informe programado',
    heading: '{{reportTitle}}',
    intro: 'Hola {{recipientName}}, aquí tiene el informe que está programado para recibir.',
    windowLabel: 'Período cubierto',
    scheduleLabel: 'Programación',
    attachmentNote: 'El informe se adjunta a este mensaje.',
    cta: 'Abra el informe en vivo',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Con tecnología de AlgaPSA',
    textOpen: 'Abra el informe en vivo',
  },
  de: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Geplanter Bericht',
    heading: '{{reportTitle}}',
    intro: 'Hallo {{recipientName}}, hier ist der Bericht, den Sie planmäßig erhalten.',
    windowLabel: 'Abgedeckter Zeitraum',
    scheduleLabel: 'Zeitplan',
    attachmentNote: 'Der Bericht ist dieser Nachricht beigefügt.',
    cta: 'Öffnen Sie den Live-Bericht',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Bereitgestellt von AlgaPSA',
    textOpen: 'Öffnen Sie den Live-Bericht',
  },
  nl: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Gepland rapport',
    heading: '{{reportTitle}}',
    intro: 'Hallo {{recipientName}}, hier is het rapport dat u volgens planning ontvangt.',
    windowLabel: 'Bestreken periode',
    scheduleLabel: 'Planning',
    attachmentNote: 'Het rapport is bij dit bericht gevoegd.',
    cta: 'Open het live rapport',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Mogelijk gemaakt door AlgaPSA',
    textOpen: 'Open het live rapport',
  },
  it: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Report pianificato',
    heading: '{{reportTitle}}',
    intro: 'Ciao {{recipientName}}, ecco il report che dovevi ricevere.',
    windowLabel: 'Periodo coperto',
    scheduleLabel: 'Pianificazione',
    attachmentNote: 'Il report è allegato a questo messaggio.',
    cta: 'Apri il report dal vivo',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Con tecnologia AlgaPSA',
    textOpen: 'Apri il report dal vivo',
  },
  pl: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Zaplanowany raport',
    heading: '{{reportTitle}}',
    intro: 'Witaj {{recipientName}}, oto raport, który masz otrzymywać.',
    windowLabel: 'Objęty okres',
    scheduleLabel: 'Harmonogram',
    attachmentNote: 'Raport jest załączony do tej wiadomości.',
    cta: 'Otwórz raport na żywo',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Obsługiwane przez AlgaPSA',
    textOpen: 'Otwórz raport na żywo',
  },
  pt: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Relatório agendado',
    heading: '{{reportTitle}}',
    intro: 'Olá {{recipientName}}, aqui está o relatório que você deve receber.',
    windowLabel: 'Período abrangido',
    scheduleLabel: 'Agendamento',
    attachmentNote: 'O relatório está anexado a esta mensagem.',
    cta: 'Abra o relatório ao vivo',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Com tecnologia AlgaPSA',
    textOpen: 'Abra o relatório ao vivo',
  },
  sv: {
    subject: '{{scheduleName}} — {{reportWindow}}',
    headerLabel: 'Schemalagd rapport',
    heading: '{{reportTitle}}',
    intro: 'Hej {{recipientName}}, här är rapporten du är schemalagd att få.',
    windowLabel: 'Omfattad period',
    scheduleLabel: 'Schema',
    attachmentNote: 'Rapporten är bifogad detta meddelande.',
    cta: 'Öppna den aktuella rapporten',
    footer: '&copy; {{currentYear}} {{companyName}} &middot; Drivs av AlgaPSA',
    textOpen: 'Öppna den aktuella rapporten',
  },
};

function buildBodyHtml(c) {
  return `
    <p style="margin:0 0 16px;">${c.intro}</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-size:14px;">
      <tr><td style="color:#64748b;">${c.windowLabel}</td><td align="right"><strong>{{reportWindow}}</strong></td></tr>
      <tr><td style="color:#64748b;">${c.scheduleLabel}</td><td align="right"><strong>{{scheduleName}}</strong></td></tr>
    </table>
    <p style="margin:18px 0 0;font-size:14px;color:#475569;">${c.attachmentNote}</p>
    {{#if reportLink}}<p style="margin:20px 0 0;"><a href="{{reportLink}}">${c.cta}</a></p>{{/if}}
  `;
}

function buildText(c) {
  return [
    c.intro,
    '',
    `${c.windowLabel}: {{reportWindow}}`,
    `${c.scheduleLabel}: {{scheduleName}}`,
    '',
    c.attachmentNote,
    '{{#if reportLink}}',
    `${c.textOpen}: {{reportLink}}`,
    '{{/if}}',
  ].join('\n');
}

function getTemplate() {
  return {
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    translations: Object.entries(COPY).map(([lang, copy]) => ({
      language: lang,
      subject: copy.subject,
      htmlContent: wrapEmailLayout({
        language: lang,
        headerLabel: copy.headerLabel,
        headerTitle: copy.heading,
        bodyHtml: buildBodyHtml(copy),
        footerText: copy.footer,
      }),
      textContent: buildText(copy),
    })),
  };
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
