/**
 * Source-of-truth: project-closed email template.
 *
 * Uses the shared email layout wrapper. Body content is built from
 * per-language translated strings so that only text differs between locales.
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');
const { buildChangesBoxHtml, buildChangesText } = require('../../_shared/changesBox.cjs');
const {
  BRAND_PRIMARY,
  INFO_BOX_BG,
  INFO_BOX_BORDER,
  BRAND_DARK,
} = require('../../_shared/constants.cjs');

const TEMPLATE_NAME = 'project-closed';
const SUBTYPE_NAME = 'Project Closed';

const SUBJECTS = {
  en: 'Project Closed: {{project.name}}',
  fr: 'Projet cl\u00f4tur\u00e9 : {{project.name}}',
  es: 'Proyecto cerrado: {{project.name}}',
  de: 'Projekt abgeschlossen: {{project.name}}',
  nl: 'Project afgesloten: {{project.name}}',
  it: 'Progetto chiuso: {{project.name}}',
  pl: 'Projekt zamkni\u0119ty: {{project.name}}',
};

/* eslint-disable max-len */
const COPY = {
  en: {
    headerLabel: 'Project Closed',
    intro: 'A project has been closed:',
    projectName: 'Project Name',
    status: 'Status',
    changes: 'Changes',
    closedBy: 'Closed By',
    viewButton: 'View Project',
    footer: 'Powered by AlgaPSA &middot; Keeping teams aligned',
    textHeader: 'Project Closed',
    textIntro: 'A project has been closed:',
    textView: 'View project at',
  },
  fr: {
    headerLabel: 'Projet cl\u00f4tur\u00e9',
    intro: 'Un projet a \u00e9t\u00e9 cl\u00f4tur\u00e9 :',
    projectName: 'Nom du projet',
    status: 'Statut',
    changes: 'Modifications',
    closedBy: 'Cl\u00f4tur\u00e9 par',
    viewButton: 'Voir le projet',
    footer: 'Powered by AlgaPSA &middot; Gardons les \u00e9quipes align\u00e9es',
    textHeader: 'Projet cl\u00f4tur\u00e9',
    textIntro: 'Un projet a \u00e9t\u00e9 cl\u00f4tur\u00e9 :',
    textView: 'Voir le projet sur',
  },
  es: {
    headerLabel: 'Proyecto cerrado',
    intro: 'Se ha cerrado un proyecto:',
    projectName: 'Nombre del proyecto',
    status: 'Estado',
    changes: 'Cambios',
    closedBy: 'Cerrado por',
    viewButton: 'Ver proyecto',
    footer: 'Powered by AlgaPSA &middot; Manteniendo a los equipos alineados',
    textHeader: 'Proyecto cerrado',
    textIntro: 'Se ha cerrado un proyecto:',
    textView: 'Ver proyecto en',
  },
  de: {
    headerLabel: 'Projekt abgeschlossen',
    intro: 'Ein Projekt wurde abgeschlossen:',
    projectName: 'Projektname',
    status: 'Status',
    changes: '\u00c4nderungen',
    closedBy: 'Abgeschlossen von',
    viewButton: 'Projekt anzeigen',
    footer: 'Powered by AlgaPSA &middot; Teams auf Kurs halten',
    textHeader: 'Projekt abgeschlossen',
    textIntro: 'Ein Projekt wurde abgeschlossen:',
    textView: 'Projekt anzeigen unter',
  },
  nl: {
    headerLabel: 'Project afgesloten',
    intro: 'Een project is afgesloten:',
    projectName: 'Projectnaam',
    status: 'Status',
    changes: 'Wijzigingen',
    closedBy: 'Afgesloten door',
    viewButton: 'Project bekijken',
    footer: 'Powered by AlgaPSA &middot; Teams op \u00e9\u00e9n lijn houden',
    textHeader: 'Project afgesloten',
    textIntro: 'Een project is afgesloten:',
    textView: 'Project bekijken op',
  },
  it: {
    headerLabel: 'Progetto chiuso',
    intro: '\u00c8 stato chiuso un progetto:',
    projectName: 'Nome del progetto',
    status: 'Stato',
    changes: 'Modifiche',
    closedBy: 'Chiuso da',
    viewButton: 'Visualizza progetto',
    footer: 'Powered by AlgaPSA &middot; Manteniamo i team allineati',
    textHeader: 'Progetto chiuso',
    textIntro: '\u00c8 stato chiuso un progetto:',
    textView: 'Visualizza progetto su',
  },
  pl: {
    headerLabel: 'Projekt zamkni\u0119ty',
    intro: 'Projekt zosta\u0142 zamkni\u0119ty:',
    projectName: 'Nazwa projektu',
    status: 'Status',
    changes: 'Zmiany',
    closedBy: 'Zamkn\u0105\u0142(\u0119\u0142a)',
    viewButton: 'Zobacz projekt',
    footer: 'Powered by AlgaPSA',
    textHeader: 'Projekt zamkni\u0119ty',
    textIntro: 'Projekt zosta\u0142 zamkni\u0119ty:',
    textView: 'Zobacz projekt pod adresem',
  },
};
SUBJECTS.pt = 'Projeto encerrado: {{project.name}}';
SUBJECTS.af = 'Projek gesluit: {{project.name}}';
SUBJECTS.sv = 'Projekt avslutat: {{project.name}}';
COPY.pt = {
  headerLabel: 'Projeto encerrado',
  intro: 'Um projeto foi encerrado:',
  projectName: 'Nome do projeto',
  status: 'Status',
  changes: 'Alterações',
  closedBy: 'Encerrado por',
  viewButton: 'Ver projeto',
  footer: 'Powered by AlgaPSA &middot; Mantendo as equipes alinhadas',
  textHeader: 'Projeto encerrado',
  textIntro: 'Um projeto foi encerrado:',
  textView: 'Ver projeto em',
};
COPY.af = {
  headerLabel: 'Projek gesluit',
  intro: 'Die volgende projek is gesluit:',
  projectName: 'Projeknaam',
  status: 'Status',
  changes: 'Wysigings',
  closedBy: 'Gesluit deur',
  viewButton: 'Bekyk projek',
  footer: 'Aangedryf deur AlgaPSA &middot; Ons hou spanne op koers',
  textHeader: 'Projek gesluit',
  textIntro: 'Die volgende projek is gesluit:',
  textView: 'Bekyk die projek hier',
};
COPY.sv = {
  headerLabel: 'Projekt avslutat',
  intro: 'Ett projekt har avslutats:',
  projectName: 'Projektnamn',
  status: 'Status',
  changes: 'Ändringar',
  closedBy: 'Avslutat av',
  viewButton: 'Visa projekt',
  footer: 'Drivs av AlgaPSA &middot; För samspelta team',
  textHeader: 'Projekt avslutat',
  textIntro: 'Ett projekt har avslutats:',
  textView: 'Visa projekt på',
};

/* eslint-enable max-len */

function buildBodyHtml(c) {
  return `<p style="margin:0 0 16px 0;font-size:15px;color:#1f2933;line-height:1.5;">${c.intro}</p>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px;color:#1f2933;">
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;width:160px;font-weight:600;color:#475467;">${c.projectName}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">{{project.name}}</td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.status}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">{{project.status}}</td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.closedBy}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">{{project.closedBy}}</td>
                  </tr>
                </table>
                ${buildChangesBoxHtml({ label: c.changes, itemsPath: 'project.changeItems' })}
                <a href="{{project.url}}" style="display:inline-block;background:${BRAND_PRIMARY};color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:10px;font-weight:600;">${c.viewButton}</a>`;
}

function buildText(c) {
  return `${c.textHeader}

${c.textIntro}

${c.projectName}: {{project.name}}
${c.status}: {{project.status}}
${c.changes}:
${buildChangesText({ itemsPath: 'project.changeItems' })}
${c.closedBy}: {{project.closedBy}}

${c.textView}: {{project.url}}`;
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
        headerTitle: '{{project.name}}',
        bodyHtml: buildBodyHtml(copy),
        footerText: copy.footer,
      }),
      textContent: buildText(copy),
    })),
  };
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
