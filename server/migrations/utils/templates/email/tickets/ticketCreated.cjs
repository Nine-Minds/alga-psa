/**
 * Source-of-truth: ticket-created email template.
 *
 * Uses the shared email layout wrapper. Body content is built from
 * per-language translated strings so that only text differs between locales.
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');
const { htmlBodyCopy } = require('../../_shared/descriptionHtmlOverride.cjs');
const {
  BADGE_BG,
  BRAND_DARK,
  BRAND_PRIMARY,
  INFO_BOX_BG,
  INFO_BOX_BORDER,
} = require('../../_shared/constants.cjs');

const TEMPLATE_NAME = 'ticket-created';
const SUBTYPE_NAME = 'Ticket Created';

const SUBJECTS = {
  en: 'New Ticket • {{ticket.title}} ({{ticket.priority}})',
  fr: 'Nouveau Ticket • {{ticket.title}} ({{ticket.priority}})',
  es: 'Nuevo Ticket • {{ticket.title}} ({{ticket.priority}})',
  de: 'Neues Ticket • {{ticket.title}} ({{ticket.priority}})',
  nl: 'Nieuw Ticket • {{ticket.title}} ({{ticket.priority}})',
  it: 'Nuovo ticket • {{ticket.title}} ({{ticket.priority}})',
  pl: 'Nowe zgłoszenie • {{ticket.title}} ({{ticket.priority}})',
};

/* eslint-disable max-len */
const COPY = {
  en: {
    headerLabel: 'New Ticket Created',
    intro: 'A new ticket has been logged for <strong>{{ticket.clientName}}</strong>. Review the summary below and follow the link to take action.',
    badgePrefix: 'Ticket #',
    priority: 'Priority',
    status: 'Status',
    created: 'Created',
    assignedTo: 'Assigned To',
    requester: 'Requester',
    board: 'Board',
    category: 'Category',
    location: 'Location',
    descriptionLabel: 'Description',
    descriptionVar: '{{{ticket.description}}}',
    viewButton: 'View Ticket',
    footer: 'Powered by AlgaPSA &middot; Keeping teams aligned',
    textHeader: 'New Ticket Created for {{ticket.clientName}}',
    textCreated: 'Created',
    textAssigned: 'Assigned To',
    textRequester: 'Requester',
    textDescription: 'Description',
    textView: 'View ticket',
  },
  fr: {
    headerLabel: 'Nouveau Ticket Créé',
    intro: 'Un nouveau ticket a été enregistré pour <strong>{{ticket.clientName}}</strong>. Consultez le résumé ci-dessous et suivez le lien pour agir.',
    badgePrefix: 'Ticket #',
    priority: 'Priorité',
    status: 'Statut',
    created: 'Créé',
    assignedTo: 'Assigné à',
    requester: 'Demandeur',
    board: 'Tableau',
    category: 'Catégorie',
    location: 'Emplacement',
    descriptionLabel: 'Description',
    descriptionVar: '{{{ticket.description}}}',
    viewButton: 'Voir le Ticket',
    footer: 'Powered by AlgaPSA &middot; Maintenir les équipes alignées',
    textHeader: 'Nouveau Ticket Créé pour {{ticket.clientName}}',
    textCreated: 'Créé',
    textAssigned: 'Assigné à',
    textRequester: 'Demandeur',
    textDescription: 'Description',
    textView: 'Voir le ticket',
  },
  es: {
    headerLabel: 'Nuevo Ticket Creado',
    intro: 'Se ha registrado un nuevo ticket para <strong>{{ticket.clientName}}</strong>. Revisa el resumen a continuación y sigue el enlace para tomar acción.',
    badgePrefix: 'Ticket #',
    priority: 'Prioridad',
    status: 'Estado',
    created: 'Creado',
    assignedTo: 'Asignado a',
    requester: 'Solicitante',
    board: 'Tablero',
    category: 'Categoría',
    location: 'Ubicación',
    descriptionLabel: 'Descripción',
    descriptionVar: '{{{ticket.description}}}',
    viewButton: 'Ver Ticket',
    footer: 'Powered by AlgaPSA &middot; Manteniendo a los equipos alineados',
    textHeader: 'Nuevo Ticket Creado para {{ticket.clientName}}',
    textCreated: 'Creado',
    textAssigned: 'Asignado a',
    textRequester: 'Solicitante',
    textDescription: 'Descripción',
    textView: 'Ver ticket',
  },
  de: {
    headerLabel: 'Neues Ticket Erstellt',
    intro: 'Ein neues Ticket wurde für <strong>{{ticket.clientName}}</strong> registriert. Überprüfen Sie die Zusammenfassung unten und folgen Sie dem Link, um Maßnahmen zu ergreifen.',
    badgePrefix: 'Ticket #',
    priority: 'Priorität',
    status: 'Status',
    created: 'Erstellt',
    assignedTo: 'Zugewiesen an',
    requester: 'Anforderer',
    board: 'Board',
    category: 'Kategorie',
    location: 'Standort',
    descriptionLabel: 'Beschreibung',
    descriptionVar: '{{{ticket.description}}}',
    viewButton: 'Ticket Anzeigen',
    footer: 'Powered by AlgaPSA &middot; Teams auf Kurs halten',
    textHeader: 'Neues Ticket Erstellt für {{ticket.clientName}}',
    textCreated: 'Erstellt',
    textAssigned: 'Zugewiesen an',
    textRequester: 'Anforderer',
    textDescription: 'Beschreibung',
    textView: 'Ticket anzeigen',
  },
  nl: {
    headerLabel: 'Nieuw Ticket Aangemaakt',
    intro: 'Een nieuw ticket is geregistreerd voor <strong>{{ticket.clientName}}</strong>. Bekijk de samenvatting hieronder en volg de link om actie te ondernemen.',
    badgePrefix: 'Ticket #',
    priority: 'Prioriteit',
    status: 'Status',
    created: 'Aangemaakt',
    assignedTo: 'Toegewezen aan',
    requester: 'Aanvrager',
    board: 'Bord',
    category: 'Categorie',
    location: 'Locatie',
    descriptionLabel: 'Beschrijving',
    descriptionVar: '{{{ticket.description}}}',
    viewButton: 'Ticket Bekijken',
    footer: 'Powered by AlgaPSA &middot; Teams op één lijn houden',
    textHeader: 'Nieuw Ticket Aangemaakt voor {{ticket.clientName}}',
    textCreated: 'Aangemaakt',
    textAssigned: 'Toegewezen aan',
    textRequester: 'Aanvrager',
    textDescription: 'Beschrijving',
    textView: 'Ticket bekijken',
  },
  it: {
    headerLabel: 'Nuovo ticket Creato',
    intro: 'È stato registrato un nuovo ticket per <strong>{{ticket.clientName}}</strong>. Consulta il riepilogo qui sotto e utilizza il link per intervenire.',
    badgePrefix: 'Ticket #',
    priority: 'Priorità',
    status: 'Stato',
    created: 'Creato',
    assignedTo: 'Assegnato a',
    requester: 'Richiedente',
    board: 'Bacheca',
    category: 'Categoria',
    location: 'Sede',
    descriptionLabel: 'Descrizione',
    descriptionVar: '{{{ticket.description}}}',
    viewButton: 'Apri ticket',
    footer: 'Powered by AlgaPSA &middot; Manteniamo i team allineati',
    textHeader: 'Nuovo ticket creato per {{ticket.clientName}}',
    textCreated: 'Creato',
    textAssigned: 'Assegnato a',
    textRequester: 'Richiedente',
    textDescription: 'Descrizione',
    textView: 'Apri ticket',
  },
  pl: {
    headerLabel: 'Nowe zgłoszenie',
    intro: 'Utworzono nowe zgłoszenie dla <strong>{{ticket.clientName}}</strong>. Zapoznaj się z podsumowaniem i przejdź do zgłoszenia.',
    badgePrefix: 'Zgłoszenie #',
    priority: 'Priorytet',
    status: 'Status',
    created: 'Utworzono',
    assignedTo: 'Przypisane do',
    requester: 'Zgłaszający',
    board: 'Tablica',
    category: 'Kategoria',
    location: 'Lokalizacja',
    descriptionLabel: 'Podsumowanie zgłoszenia',
    descriptionVar: '{{{ticket.description}}}',
    viewButton: 'Zobacz zgłoszenie',
    footer: 'Powered by AlgaPSA',
    textHeader: 'Nowe zgłoszenie dla {{ticket.clientName}}',
    textCreated: 'Utworzono',
    textAssigned: 'Przypisane do',
    textRequester: 'Zgłaszający',
    textDescription: 'Podsumowanie',
    textView: 'Zobacz zgłoszenie',
  },
};
SUBJECTS.pt = 'Novo ticket • {{ticket.title}} ({{ticket.priority}})';
SUBJECTS.af = 'Nuwe ondersteuningskaartjie • {{ticket.title}} ({{ticket.priority}})';
SUBJECTS.sv = 'Nytt ärende • {{ticket.title}} ({{ticket.priority}})';
COPY.pt = {
  headerLabel: 'Novo ticket criado',
  intro: 'Um novo ticket foi registrado para <strong>{{ticket.clientName}}</strong>. Revise o resumo abaixo e acesse o link para tomar as próximas ações.',
  badgePrefix: 'Ticket #',
  priority: 'Prioridade',
  status: 'Status',
  created: 'Criado',
  assignedTo: 'Atribuído a',
  requester: 'Solicitante',
  board: 'Quadro',
  category: 'Categoria',
  location: 'Localização',
  descriptionLabel: 'Descrição',
  descriptionVar: '{{{ticket.description}}}',
  viewButton: 'Ver ticket',
  footer: 'Powered by AlgaPSA &middot; Mantendo as equipes alinhadas',
  textHeader: 'Novo ticket criado para {{ticket.clientName}}',
  textCreated: 'Criado',
  textAssigned: 'Atribuído a',
  textRequester: 'Solicitante',
  textDescription: 'Descrição',
  textView: 'Ver ticket',
};
COPY.af = {
  headerLabel: 'Nuwe ondersteuningskaartjie geskep',
  intro: '’n Nuwe ondersteuningskaartjie is vir <strong>{{ticket.clientName}}</strong> aangeteken. Gaan die opsomming hieronder na en volg die skakel om die nodige te doen.',
  badgePrefix: 'Ondersteuningskaartjie #',
  priority: 'Prioriteit',
  status: 'Status',
  created: 'Geskep',
  assignedTo: 'Toegewys aan',
  requester: 'Versoeker',
  board: 'Bord',
  category: 'Kategorie',
  location: 'Ligging',
  descriptionLabel: 'Beskrywing',
  descriptionVar: '{{{ticket.description}}}',
  viewButton: 'Bekyk ondersteuningskaartjie',
  footer: 'Aangedryf deur AlgaPSA &middot; Ons hou spanne in pas',
  textHeader: 'Nuwe ondersteuningskaartjie vir {{ticket.clientName}} geskep',
  textCreated: 'Geskep',
  textAssigned: 'Toegewys aan',
  textRequester: 'Versoeker',
  textDescription: 'Beskrywing',
  textView: 'Bekyk ondersteuningskaartjie',
};
COPY.sv = {
  headerLabel: 'Nytt ärende skapat',
  intro: 'Ett nytt ärende har registrerats för <strong>{{ticket.clientName}}</strong>. Granska sammanfattningen nedan och följ länken för att vidta åtgärder.',
  badgePrefix: 'Ärende #',
  priority: 'Prioritet',
  status: 'Status',
  created: 'Skapat',
  assignedTo: 'Tilldelat till',
  requester: 'Beställare',
  board: 'Tavla',
  category: 'Kategori',
  location: 'Plats',
  descriptionLabel: 'Beskrivning',
  descriptionVar: '{{{ticket.description}}}',
  viewButton: 'Visa ärende',
  footer: 'Drivs av AlgaPSA &middot; För samspelta team',
  textHeader: 'Nytt ärende skapat för {{ticket.clientName}}',
  textCreated: 'Skapat',
  textAssigned: 'Tilldelat till',
  textRequester: 'Beställare',
  textDescription: 'Beskrivning',
  textView: 'Visa ärende',
};

/* eslint-enable max-len */

function buildBodyHtml(c) {
  return `<p style="margin:0 0 16px 0;font-size:15px;color:#1f2933;line-height:1.5;">${c.intro}</p>
                <div style="margin-bottom:24px;">
                  <div style="display:inline-block;padding:6px 12px;border-radius:999px;background:${BADGE_BG};color:${BRAND_DARK};font-size:12px;font-weight:600;letter-spacing:0.02em;">${c.badgePrefix}{{ticket.id}}</div>
                </div>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px;color:#1f2933;">
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;width:160px;font-weight:600;color:#475467;">${c.priority}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">
                      <span style="display:inline-block;padding:6px 12px;border-radius:999px;background-color:{{ticket.priorityColor}};color:#ffffff;font-weight:600;">{{ticket.priority}}</span>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.status}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">{{ticket.status}}</td>
                  </tr>${c.extraRowsHtml || ''}
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.created}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">{{ticket.createdAt}} &middot; {{ticket.createdBy}}</td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.assignedTo}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">
                      <div style="font-weight:600;">{{ticket.assignedToName}}</div>
                      <div style="color:#667085;font-size:13px;">{{ticket.assignedToEmail}}</div>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.requester}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">
                      <div style="font-weight:600;">{{ticket.requesterName}}</div>
                      <div style="color:#667085;font-size:13px;">{{ticket.requesterContact}}</div>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.board}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">{{ticket.board}}</td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.category}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">{{ticket.categoryDetails}}</td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;font-weight:600;color:#475467;">${c.location}</td>
                    <td style="padding:12px 0;">{{ticket.locationSummary}}</td>
                  </tr>
                </table>
                <div style="margin:28px 0 16px 0;padding:18px 20px;border-radius:12px;background:${INFO_BOX_BG};border:1px solid ${INFO_BOX_BORDER};">
                  <div style="font-weight:600;color:${BRAND_DARK};margin-bottom:8px;">${c.descriptionLabel}</div>
                  <div style="color:#475467;line-height:1.5;">${c.descriptionVar}</div>
                </div>
                <a href="{{ticket.url}}" style="display:inline-block;background:${BRAND_PRIMARY};color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:10px;font-weight:600;">${c.viewButton}</a>`;
}

function buildText(c) {
  return `${c.textHeader}

{{ticket.metaLine}}
${c.textCreated}: {{ticket.createdAt}} · {{ticket.createdBy}}

${c.priority}: {{ticket.priority}}
${c.status}: {{ticket.status}}
${c.extraText || ''}${c.textAssigned}: {{ticket.assignedDetails}}
${c.textRequester}: {{ticket.requesterDetails}}
${c.board}: {{ticket.board}}
${c.category}: {{ticket.categoryDetails}}
${c.location}: {{ticket.locationSummary}}

${c.textDescription}:
${c.descriptionVar}

${c.textView}: {{ticket.url}}`;
}

function getTemplate() {
  return {
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    translations: Object.entries(COPY).map(([lang, copy]) => ({
      language: lang,
      subject: SUBJECTS[lang],
      htmlContent: wrapEmailLayout({
        language: lang,
        headerLabel: copy.headerLabel,
        headerTitle: '{{ticket.title}}',
        headerMeta: '{{ticket.metaLine}}',
        bodyHtml: buildBodyHtml(htmlBodyCopy(copy)),
        footerText: copy.footer,
      }),
      textContent: buildText(copy),
    })),
  };
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, COPY, buildBodyHtml, buildText, getTemplate };
