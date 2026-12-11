/**
 * Source-of-truth: ticket-board-customer-reply email template.
 *
 * Sent to internal users (and plain addresses) selected by a board notification
 * rule when a customer replies to a ticket matching the rule's customer-reply
 * trigger. Built on the ticket-comment-added body so the reply itself is quoted
 * and the context variables are identical (ticket.board, ticket.url,
 * comment.content, ...).
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');
const { COPY: BASE_COPY, buildBodyHtml, buildText } = require('./ticketCommentAdded.cjs');

const TEMPLATE_NAME = 'ticket-board-customer-reply';
const SUBTYPE_NAME = 'Board Ticket Customer Reply';

/* eslint-disable max-len */
const LOCALIZED = {
  en: {
    subject: 'Customer Reply on {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Customer Reply on Board',
    intro: '<strong>{{comment.author}}</strong> replied for <strong>{{ticket.clientName}}</strong> on the <strong>{{ticket.board}}</strong> board. You are receiving this because of a notification rule for this board.',
    textHeader: 'Customer Reply on {{ticket.board}} for {{ticket.clientName}}',
  },
  fr: {
    subject: 'Réponse du client sur {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Réponse du client sur le tableau',
    intro: '<strong>{{comment.author}}</strong> a répondu pour <strong>{{ticket.clientName}}</strong> sur le tableau <strong>{{ticket.board}}</strong>. Vous recevez ce message en raison d\'une règle de notification pour ce tableau.',
    textHeader: 'Réponse du client sur {{ticket.board}} pour {{ticket.clientName}}',
  },
  es: {
    subject: 'Respuesta del cliente en {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Respuesta del cliente en el tablero',
    intro: '<strong>{{comment.author}}</strong> respondió por <strong>{{ticket.clientName}}</strong> en el tablero <strong>{{ticket.board}}</strong>. Recibe este mensaje por una regla de notificación de este tablero.',
    textHeader: 'Respuesta del cliente en {{ticket.board}} para {{ticket.clientName}}',
  },
  de: {
    subject: 'Kundenantwort auf {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Kundenantwort auf dem Board',
    intro: '<strong>{{comment.author}}</strong> hat für <strong>{{ticket.clientName}}</strong> auf dem Board <strong>{{ticket.board}}</strong> geantwortet. Sie erhalten diese Nachricht aufgrund einer Benachrichtigungsregel für dieses Board.',
    textHeader: 'Kundenantwort auf {{ticket.board}} für {{ticket.clientName}}',
  },
  nl: {
    subject: 'Reactie van de klant op {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Reactie van de klant op bord',
    intro: '<strong>{{comment.author}}</strong> heeft gereageerd voor <strong>{{ticket.clientName}}</strong> op het bord <strong>{{ticket.board}}</strong>. U ontvangt dit bericht vanwege een meldingsregel voor dit bord.',
    textHeader: 'Reactie van de klant op {{ticket.board}} voor {{ticket.clientName}}',
  },
  it: {
    subject: 'Risposta del cliente su {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Risposta del cliente sulla bacheca',
    intro: '<strong>{{comment.author}}</strong> ha risposto per <strong>{{ticket.clientName}}</strong> sulla bacheca <strong>{{ticket.board}}</strong>. Ricevi questo messaggio a causa di una regola di notifica per questa bacheca.',
    textHeader: 'Risposta del cliente su {{ticket.board}} per {{ticket.clientName}}',
  },
  pl: {
    subject: 'Odpowiedź klienta na tablicy {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Odpowiedź klienta na tablicy',
    intro: '<strong>{{comment.author}}</strong> odpowiedział(a) w imieniu <strong>{{ticket.clientName}}</strong> na tablicy <strong>{{ticket.board}}</strong>. Otrzymujesz tę wiadomość z powodu reguły powiadomień dla tej tablicy.',
    textHeader: 'Odpowiedź klienta na tablicy {{ticket.board}} dla {{ticket.clientName}}',
  },
  pt: {
    subject: 'Resposta do cliente em {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Resposta do cliente no quadro',
    intro: '<strong>{{comment.author}}</strong> respondeu por <strong>{{ticket.clientName}}</strong> no quadro <strong>{{ticket.board}}</strong>. Você está recebendo esta mensagem por causa de uma regra de notificação deste quadro.',
    textHeader: 'Resposta do cliente em {{ticket.board}} para {{ticket.clientName}}',
  },
  af: {
    subject: 'Antwoord van kliënt op {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Antwoord van kliënt op die bord',
    intro: '<strong>{{comment.author}}</strong> het namens <strong>{{ticket.clientName}}</strong> op die bord <strong>{{ticket.board}}</strong> geantwoord. U ontvang hierdie boodskap weens ’n kennisgewingreël vir hierdie bord.',
    textHeader: 'Antwoord van kliënt op {{ticket.board}} namens {{ticket.clientName}}',
  },
  sv: {
    subject: 'Kundsvar på {{ticket.board}} • {{ticket.title}}',
    headerLabel: 'Kundsvar på tavlan',
    intro: '<strong>{{comment.author}}</strong> svarade för <strong>{{ticket.clientName}}</strong> på tavlan <strong>{{ticket.board}}</strong>. Du får detta meddelande på grund av en aviseringsregel för tavlan.',
    textHeader: 'Kundsvar på {{ticket.board}} för {{ticket.clientName}}',
  },
};
/* eslint-enable max-len */

function getTemplate() {
  return {
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    translations: Object.entries(LOCALIZED).map(([lang, loc]) => {
      const copy = { ...BASE_COPY[lang], ...loc };
      return {
        language: lang,
        subject: loc.subject,
        htmlContent: wrapEmailLayout({
          language: lang,
          headerLabel: copy.headerLabel,
          headerTitle: '{{ticket.title}}',
          headerMeta: '{{ticket.metaLine}}',
          bodyHtml: buildBodyHtml(copy),
          footerText: copy.footer,
        }),
        textContent: buildText(copy),
      };
    }),
  };
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
