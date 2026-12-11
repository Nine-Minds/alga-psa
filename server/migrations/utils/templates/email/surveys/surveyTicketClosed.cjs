/**
 * Source-of-truth: survey-ticket-closed email template.
 *
 * On the shared layout like every other client-facing email (sibling to
 * tickets/ticketClosedClient.cjs): gradient header, white card, standard
 * footer, palette tokens only.
 *
 * The rating row is rendered *here*, from the `rating_options` array, rather
 * than injected as pre-built HTML from the service. That is what lets the
 * tenant palette rewrite and the template editor reach the tiles — a hardcoded
 * amber built in code could never be recoloured. `rating_buttons_html` is still
 * populated for tenant copies that were customised around it.
 *
 * Supports 10 languages: en, fr, es, de, nl, it, pl, pt, af, sv.
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');
const {
  BRAND_DARK,
  INFO_BOX_BG,
  INFO_BOX_BORDER,
} = require('../../_shared/constants.cjs');

const TEMPLATE_NAME = 'SURVEY_TICKET_CLOSED';
const SUBTYPE_NAME = 'survey-ticket-closed';
const SURVEY_CATEGORY_NAME = 'Surveys';

/* eslint-disable max-len */
const COPY = {
  en: {
    headerLabel: 'Feedback Request',
    askPrefix: 'How did we do?',
    intro: 'Hi {{contact_name}}, your ticket has been resolved and closed.',
    projectIntro: 'Hi {{contact_name}}, your project has been completed and closed.',
    badgePrefix: 'Ticket #',
    projectBadgePrefix: 'Project #',
    help: 'Pick a rating, then confirm it on the next page.',
    closed: 'Closed',
    assignedTo: 'Assigned To',
    fallbackPrefix: 'Buttons not working?',
    fallbackLink: 'Open the survey',
    footer: 'Powered by AlgaPSA &middot; Keeping teams aligned',
  },
  fr: {
    headerLabel: 'Demande d’avis',
    askPrefix: 'Comment avons-nous fait ?',
    intro: 'Bonjour {{contact_name}}, votre ticket a été résolu et fermé.',
    projectIntro: 'Bonjour {{contact_name}}, votre projet a été terminé et clôturé.',
    badgePrefix: 'Ticket n°',
    projectBadgePrefix: 'Projet n°',
    help: 'Choisissez une note, puis confirmez-la sur la page suivante.',
    closed: 'Fermé',
    assignedTo: 'Assigné à',
    fallbackPrefix: 'Les boutons ne fonctionnent pas ?',
    fallbackLink: 'Ouvrir l’enquête',
    footer: 'Powered by AlgaPSA &middot; Gardons les équipes alignées',
  },
  es: {
    headerLabel: 'Solicitud de opinión',
    askPrefix: '¿Cómo lo hicimos?',
    intro: 'Hola {{contact_name}}: su ticket se ha resuelto y cerrado.',
    projectIntro: 'Hola {{contact_name}}: su proyecto se ha completado y cerrado.',
    badgePrefix: 'Ticket #',
    projectBadgePrefix: 'Proyecto #',
    help: 'Elija una calificación y confírmela en la página siguiente.',
    closed: 'Cerrado',
    assignedTo: 'Asignado a',
    fallbackPrefix: '¿Los botones no funcionan?',
    fallbackLink: 'Abrir la encuesta',
    footer: 'Powered by AlgaPSA &middot; Manteniendo a los equipos alineados',
  },
  de: {
    headerLabel: 'Feedback-Anfrage',
    askPrefix: 'Wie haben wir uns geschlagen?',
    intro: 'Hallo {{contact_name}}, Ihr Ticket wurde gelöst und geschlossen.',
    projectIntro: 'Hallo {{contact_name}}, Ihr Projekt wurde abgeschlossen und geschlossen.',
    badgePrefix: 'Ticket Nr. ',
    projectBadgePrefix: 'Projekt Nr. ',
    help: 'Wählen Sie eine Bewertung und bestätigen Sie sie auf der nächsten Seite.',
    closed: 'Geschlossen',
    assignedTo: 'Zugewiesen an',
    fallbackPrefix: 'Schaltflächen funktionieren nicht?',
    fallbackLink: 'Umfrage öffnen',
    footer: 'Powered by AlgaPSA &middot; Teams auf Kurs halten',
  },
  nl: {
    headerLabel: 'Feedbackverzoek',
    askPrefix: 'Hoe hebben we het gedaan?',
    intro: 'Hallo {{contact_name}}, uw ticket is opgelost en gesloten.',
    projectIntro: 'Hallo {{contact_name}}, uw project is afgerond en gesloten.',
    badgePrefix: 'Ticket #',
    projectBadgePrefix: 'Project #',
    help: 'Kies een score en bevestig deze op de volgende pagina.',
    closed: 'Gesloten',
    assignedTo: 'Toegewezen aan',
    fallbackPrefix: 'Werken de knoppen niet?',
    fallbackLink: 'Enquête openen',
    footer: 'Powered by AlgaPSA &middot; Teams op één lijn houden',
  },
  it: {
    headerLabel: 'Richiesta di feedback',
    askPrefix: 'Come siamo andati?',
    intro: 'Buongiorno {{contact_name}}, il suo ticket è stato risolto e chiuso.',
    projectIntro: 'Buongiorno {{contact_name}}, il suo progetto è stato completato e chiuso.',
    badgePrefix: 'Ticket n. ',
    projectBadgePrefix: 'Progetto n. ',
    help: 'Scelga una valutazione e la confermi nella pagina successiva.',
    closed: 'Chiuso',
    assignedTo: 'Assegnato a',
    fallbackPrefix: 'I pulsanti non funzionano?',
    fallbackLink: 'Apri il sondaggio',
    footer: 'Powered by AlgaPSA &middot; Manteniamo i team allineati',
  },
  pl: {
    headerLabel: 'Prośba o opinię',
    askPrefix: 'Jak nam poszło?',
    intro: 'Cześć {{contact_name}}, Twoje zgłoszenie zostało rozwiązane i zamknięte.',
    projectIntro: 'Cześć {{contact_name}}, Twój projekt został ukończony i zamknięty.',
    badgePrefix: 'Zgłoszenie #',
    projectBadgePrefix: 'Projekt #',
    help: 'Wybierz ocenę, a następnie potwierdź ją na następnej stronie.',
    closed: 'Zamknięte',
    assignedTo: 'Przypisane do',
    fallbackPrefix: 'Przyciski nie działają?',
    fallbackLink: 'Otwórz ankietę',
    footer: 'Powered by AlgaPSA',
  },
  pt: {
    headerLabel: 'Pedido de opinião',
    askPrefix: 'Como nos saímos?',
    intro: 'Olá {{contact_name}}, seu ticket foi resolvido e encerrado.',
    projectIntro: 'Olá {{contact_name}}, seu projeto foi concluído e encerrado.',
    badgePrefix: 'Ticket #',
    projectBadgePrefix: 'Projeto #',
    help: 'Escolha uma nota e confirme na próxima página.',
    closed: 'Encerrado',
    assignedTo: 'Atribuído a',
    fallbackPrefix: 'Os botões não funcionam?',
    fallbackLink: 'Abrir a pesquisa',
    footer: 'Powered by AlgaPSA &middot; Mantendo as equipes alinhadas',
  },
  af: {
    headerLabel: 'Versoek om terugvoer',
    askPrefix: 'Hoe het ons gevaar?',
    intro: 'Goeiedag {{contact_name}}, ons het die probleem opgelos en u ondersteuningskaartjie gesluit.',
    projectIntro: 'Goeiedag {{contact_name}}, u projek is voltooi en gesluit.',
    badgePrefix: 'Ondersteuningskaartjie #',
    projectBadgePrefix: 'Projek #',
    help: 'Kies ’n gradering en bevestig dit op die volgende bladsy.',
    closed: 'Gesluit',
    assignedTo: 'Toegewys aan',
    fallbackPrefix: 'Werk die knoppies nie?',
    fallbackLink: 'Maak die opname oop',
    footer: 'Aangedryf deur AlgaPSA &middot; Ons hou spanne op dieselfde bladsy',
  },
  sv: {
    headerLabel: 'Begäran om återkoppling',
    askPrefix: 'Hur gick det för oss?',
    intro: 'Hej {{contact_name}}, ditt ärende har lösts och stängts.',
    projectIntro: 'Hej {{contact_name}}, ditt projekt har slutförts och stängts.',
    badgePrefix: 'Ärende #',
    projectBadgePrefix: 'Projekt #',
    help: 'Välj ett betyg och bekräfta det på nästa sida.',
    closed: 'Stängt',
    assignedTo: 'Tilldelat till',
    fallbackPrefix: 'Fungerar inte knapparna?',
    fallbackLink: 'Öppna enkäten',
    footer: 'Drivs av AlgaPSA &middot; För samspelta team',
  },
};
/* eslint-enable max-len */

/** The ticket variant's subject tokens; the project module passes its own. */
const TICKET_TOKENS = {
  titleVar: '{{ticket_subject}}',
  numberVar: '{{ticket_number}}',
  closedAtVar: '{{ticket_closed_at}}',
  closedAtName: 'ticket_closed_at',
  intro: (c) => c.intro,
  badgePrefix: (c) => c.badgePrefix,
};

const TILE_STYLE = `border-radius:10px;background:${INFO_BOX_BG};border:1px solid ${INFO_BOX_BORDER};color:${BRAND_DARK};text-decoration:none;font-weight:600;text-align:center;`;

/**
 * The rating row, as a table of equal cells.
 *
 * No flex, no grid, no inline-block: Outlook drops all three. The outer table
 * is fluid up to 600px and every cell carries an equal percentage width, so a
 * ten-option row compresses proportionally on a phone (~29px a tile at a 360px
 * viewport, ~25.6px at 320px, both clear of the 22px mark) instead of wrapping
 * into a ragged second row. Media queries are not an option here either, hence
 * the percentage widths and the stripped padding on the compact variant.
 */
function buildRatingRowHtml() {
  const cell = (markSize, padding, labelHtml, width) => `<td align="center" valign="top"${width ? ` width="${width}"` : ''} style="padding:0;">
                      <a href="{{this.url}}" style="display:block;padding:${padding};${TILE_STYLE}">
                        <span style="font-size:${markSize};line-height:1.1;">{{this.display}}</span>
                        <span style="display:block;margin-top:4px;font-size:${markSize === '30px' ? '12px' : '11px'};font-weight:600;">${labelHtml}</span>
                      </a>
                    </td>`;

  return `{{#if rating_compact}}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;border-collapse:collapse;margin:4px 0 10px 0;">
                  <tr>
                    {{#each rating_options}}${cell('22px', '6px 0', '{{this.rating}}', '10%')}{{/each}}
                  </tr>
                </table>
                <p style="margin:0 0 4px 0;font-size:12px;color:#475467;">1 = {{rating_low_label}} &middot; {{rating_scale}} = {{rating_high_label}}</p>{{else}}<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="width:100%;max-width:600px;border-collapse:separate;margin:4px 0 10px 0;">
                  <tr>
                    {{#each rating_options}}${cell('30px', '12px 4px', '{{this.label}}')}{{/each}}
                  </tr>
                </table>{{/if}}`;
}

function buildBodyHtml(c, tokens = TICKET_TOKENS) {
  return `<p style="margin:0 0 16px 0;font-size:15px;color:#1f2933;line-height:1.5;">${tokens.intro(c)}</p>
                <p style="margin:0 0 12px 0;font-size:16px;font-weight:600;color:#0f172a;line-height:1.5;">{{prompt_text}}</p>
                ${buildRatingRowHtml()}
                <p style="margin:0 0 24px 0;font-size:13px;color:#475467;">${c.help}</p>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px;color:#1f2933;">
                  {{#if ${tokens.closedAtName}}}<tr>
                    <td style="padding:12px 0;width:160px;font-weight:600;color:#475467;">${c.closed}</td>
                    <td style="padding:12px 0;">${tokens.closedAtVar}</td>
                  </tr>{{/if}}
                  {{#if technician_name}}<tr>
                    <td style="padding:12px 0;border-top:1px solid #eef2ff;width:160px;font-weight:600;color:#475467;">${c.assignedTo}</td>
                    <td style="padding:12px 0;border-top:1px solid #eef2ff;">{{technician_name}}</td>
                  </tr>{{/if}}
                </table>
                <p style="margin:24px 0 0 0;font-size:13px;color:#475467;">${c.fallbackPrefix} <a href="{{survey_url}}" style="color:${BRAND_DARK};font-weight:600;text-decoration:underline;">${c.fallbackLink}</a></p>`;
}

function buildText(c, tokens = TICKET_TOKENS) {
  return `${c.askPrefix}

${tokens.intro(c)}
{{prompt_text}}

${c.help}
{{rating_links_text}}

{{#if ${tokens.closedAtName}}}${c.closed}: ${tokens.closedAtVar}
{{/if}}{{#if technician_name}}${c.assignedTo}: {{technician_name}}
{{/if}}
${c.fallbackLink}: {{survey_url}}

{{tenant_name}}`;
}

/** Builds one template definition; shared with the project variant. */
function buildSurveyTemplate({ templateName, subtypeName, tokens }) {
  return {
    templateName,
    subtypeName,
    translations: Object.entries(COPY).map(([lang, copy]) => ({
      language: lang,
      subject: `${copy.askPrefix} • ${tokens.titleVar}`,
      htmlContent: wrapEmailLayout({
        language: lang,
        headerLabel: copy.headerLabel,
        headerTitle: tokens.titleVar,
        headerMeta: `${tokens.badgePrefix(copy)}${tokens.numberVar}`,
        bodyHtml: buildBodyHtml(copy, tokens),
        footerText: copy.footer,
      }),
      textContent: buildText(copy, tokens),
    })),
  };
}

function getTemplate() {
  return buildSurveyTemplate({
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    tokens: TICKET_TOKENS,
  });
}

module.exports = {
  TEMPLATE_NAME,
  SUBTYPE_NAME,
  SURVEY_CATEGORY_NAME,
  getTemplate,
  COPY,
  TICKET_TOKENS,
  buildSurveyTemplate,
  buildBodyHtml,
  buildText,
};
