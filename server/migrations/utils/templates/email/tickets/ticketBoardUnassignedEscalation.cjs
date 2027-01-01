/**
 * Source-of-truth: ticket-board-unassigned-escalation email template.
 *
 * Sent to internal users (and plain addresses) selected by a board notification
 * rule when a ticket remains unassigned past the rule's configured escalation
 * threshold. Built on the ticket-created body with two extra rows:
 * {{escalation.elapsedMinutes}} and {{escalation.reminderNumber}}.
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');
const { htmlBodyCopy } = require('../../_shared/descriptionHtmlOverride.cjs');
const { COPY: BASE_COPY, buildBodyHtml, buildText } = require('./ticketCreated.cjs');

const TEMPLATE_NAME = 'ticket-board-unassigned-escalation';
const SUBTYPE_NAME = 'Board Ticket Unassigned Escalation';

/* eslint-disable max-len */
const LOCALIZED = {
  en: {
    subject: 'Unassigned Ticket Escalation on {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Unassigned Ticket Escalation',
    intro: 'A ticket for <strong>{{ticket.clientName}}</strong> on the <strong>{{ticket.board}}</strong> board has remained unassigned for <strong>{{escalation.elapsedMinutes}} minutes</strong>. Assigning this ticket acknowledges it and stops further unassigned reminders.',
    textHeader: 'Unassigned ticket escalation on {{ticket.board}} for {{ticket.clientName}}',
    unassignedFor: 'Unassigned For',
    unassignedForValue: '{{escalation.elapsedMinutes}} min',
    reminder: 'Reminder',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
  fr: {
    subject: 'Escalade de ticket non assigné sur {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Escalade de ticket non assigné',
    intro: 'Un ticket pour <strong>{{ticket.clientName}}</strong> sur le tableau <strong>{{ticket.board}}</strong> reste sans responsable depuis <strong>{{escalation.elapsedMinutes}} minutes</strong>. L\'affectation de ce ticket confirme sa prise en charge et arrête les rappels suivants.',
    textHeader: 'Escalade de ticket non assigné sur {{ticket.board}} pour {{ticket.clientName}}',
    unassignedFor: 'Non assigné depuis',
    unassignedForValue: '{{escalation.elapsedMinutes}} min',
    reminder: 'Rappel',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
  es: {
    subject: 'Escalación de ticket sin asignar en {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Escalación de ticket sin asignar',
    intro: 'Un ticket de <strong>{{ticket.clientName}}</strong> en el tablero <strong>{{ticket.board}}</strong> lleva <strong>{{escalation.elapsedMinutes}} minutos</strong> sin responsable asignado. Asignar este ticket lo reconoce y detiene futuros recordatorios.',
    textHeader: 'Escalación de ticket sin asignar en {{ticket.board}} para {{ticket.clientName}}',
    unassignedFor: 'Sin asignar durante',
    unassignedForValue: '{{escalation.elapsedMinutes}} min',
    reminder: 'Recordatorio',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
  de: {
    subject: 'Eskalation nicht zugewiesenes Ticket auf {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Eskalation: Ticket ohne Zuweisung',
    intro: 'Ein Ticket für <strong>{{ticket.clientName}}</strong> auf dem Board <strong>{{ticket.board}}</strong> ist seit <strong>{{escalation.elapsedMinutes}} Minuten</strong> nicht zugewiesen. Durch die Zuweisung wird das Ticket bestätigt und weitere Erinnerungen werden gestoppt.',
    textHeader: 'Eskalation nicht zugewiesenes Ticket auf {{ticket.board}} für {{ticket.clientName}}',
    unassignedFor: 'Nicht zugewiesen seit',
    unassignedForValue: '{{escalation.elapsedMinutes}} Min.',
    reminder: 'Erinnerung',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
  nl: {
    subject: 'Escalatie niet-toegewezen ticket op {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Escalatie niet-toegewezen ticket',
    intro: 'Een ticket voor <strong>{{ticket.clientName}}</strong> op het bord <strong>{{ticket.board}}</strong> is al <strong>{{escalation.elapsedMinutes}} minuten</strong> niet toegewezen. Door dit ticket toe te wijzen bevestigt u de opvolging en stopt u verdere herinneringen.',
    textHeader: 'Escalatie niet-toegewezen ticket op {{ticket.board}} voor {{ticket.clientName}}',
    unassignedFor: 'Niet toegewezen sinds',
    unassignedForValue: '{{escalation.elapsedMinutes}} min',
    reminder: 'Herinnering',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
  it: {
    subject: 'Escalation ticket non assegnato su {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Escalation ticket non assegnato',
    intro: 'Un ticket per <strong>{{ticket.clientName}}</strong> sulla bacheca <strong>{{ticket.board}}</strong> è rimasto senza assegnatario per <strong>{{escalation.elapsedMinutes}} minuti</strong>. L\'assegnazione di questo ticket ne conferma la presa in carico e interrompe ulteriori promemoria.',
    textHeader: 'Escalation ticket non assegnato su {{ticket.board}} per {{ticket.clientName}}',
    unassignedFor: 'Non assegnato da',
    unassignedForValue: '{{escalation.elapsedMinutes}} min',
    reminder: 'Promemoria',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
  pl: {
    subject: 'Eskalacja nieprzypisanego zgłoszenia na tablicy {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Eskalacja nieprzypisanego zgłoszenia',
    intro: 'Zgłoszenie dla <strong>{{ticket.clientName}}</strong> na tablicy <strong>{{ticket.board}}</strong> pozostaje nieprzypisane od <strong>{{escalation.elapsedMinutes}} minut</strong>. Przypisanie tego zgłoszenia potwierdza jego przyjęcie i zatrzymuje kolejne przypomnienia.',
    textHeader: 'Eskalacja nieprzypisanego zgłoszenia na tablicy {{ticket.board}} dla {{ticket.clientName}}',
    unassignedFor: 'Nieprzypisane od',
    unassignedForValue: '{{escalation.elapsedMinutes}} min',
    reminder: 'Przypomnienie',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
  pt: {
    subject: 'Escalação de ticket sem responsável em {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Escalação de ticket sem responsável',
    intro: 'Um ticket de <strong>{{ticket.clientName}}</strong> no quadro <strong>{{ticket.board}}</strong> está sem responsável há <strong>{{escalation.elapsedMinutes}} minutos</strong>. Atribuir este ticket confirma o recebimento e interrompe novos lembretes.',
    textHeader: 'Escalação de ticket sem responsável em {{ticket.board}} para {{ticket.clientName}}',
    unassignedFor: 'Sem responsável há',
    unassignedForValue: '{{escalation.elapsedMinutes}} min',
    reminder: 'Lembrete',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
  af: {
    subject: 'Eskalering op {{ticket.board}} – ondersteuningskaartjie nog nie toegewys nie • {{ticket.title}}',
    headerLabel: 'Eskalering – ondersteuningskaartjie nog nie toegewys nie',
    intro: '’n Ondersteuningskaartjie vir <strong>{{ticket.clientName}}</strong> op die bord <strong>{{ticket.board}}</strong> wag al <strong>{{escalation.elapsedMinutes}} minute</strong> op toewysing. Deur die ondersteuningskaartjie toe te wys, bevestig u ontvangs daarvan en voorkom u verdere herinnerings oor die toewysing.',
    textHeader: 'Eskalering op {{ticket.board}} – ondersteuningskaartjie vir {{ticket.clientName}} nog nie toegewys nie',
    unassignedFor: 'Tyd sonder toewysing',
    unassignedForValue: '{{escalation.elapsedMinutes}} min',
    reminder: 'Herinnering',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
  sv: {
    subject: 'Eskalering av otilldelat ärende på {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Eskalering av otilldelat ärende',
    intro: 'Ett ärende för <strong>{{ticket.clientName}}</strong> på tavlan <strong>{{ticket.board}}</strong> har varit otilldelat i <strong>{{escalation.elapsedMinutes}} minuter</strong>. Att tilldela ärendet bekräftar mottagandet och stoppar ytterligare påminnelser.',
    textHeader: 'Eskalering av otilldelat ärende på {{ticket.board}} för {{ticket.clientName}}',
    unassignedFor: 'Otilldelat i',
    unassignedForValue: '{{escalation.elapsedMinutes}} min',
    reminder: 'Påminnelse',
    reminderValue: '#{{escalation.reminderNumber}}',
  },
};
/* eslint-enable max-len */

function escalationRows(loc) {
  const row = (label, value) => `
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${label}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">${value}</td>
                  </tr>`;
  return row(loc.unassignedFor, loc.unassignedForValue) + row(loc.reminder, loc.reminderValue);
}

function getTemplate() {
  return {
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    translations: Object.entries(LOCALIZED).map(([lang, loc]) => {
      const copy = {
        ...BASE_COPY[lang],
        ...loc,
        extraRowsHtml: escalationRows(loc),
        extraText: `${loc.unassignedFor}: ${loc.unassignedForValue}\n${loc.reminder}: ${loc.reminderValue}\n`,
      };
      return {
        language: lang,
        subject: loc.subject,
        htmlContent: wrapEmailLayout({
          language: lang,
          headerLabel: copy.headerLabel,
          headerTitle: '{{ticket.title}}',
          headerMeta: '{{ticket.metaLine}}',
          bodyHtml: buildBodyHtml(htmlBodyCopy(copy)),
          footerText: copy.footer,
        }),
        textContent: buildText(copy),
      };
    }),
  };
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
