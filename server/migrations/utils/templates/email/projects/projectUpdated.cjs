/**
 * Source-of-truth: project-updated email template.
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

const TEMPLATE_NAME = 'project-updated';
const SUBTYPE_NAME = 'Project Updated';

const SUBJECTS = {
  en: 'Project Updated: {{project.name}}',
  fr: 'Projet mis \u00e0 jour : {{project.name}}',
  es: 'Proyecto actualizado: {{project.name}}',
  de: 'Projekt aktualisiert: {{project.name}}',
  nl: 'Project bijgewerkt: {{project.name}}',
  it: 'Progetto aggiornato: {{project.name}}',
  pl: 'Projekt zaktualizowany: {{project.name}}',
};

/* eslint-disable max-len */
const COPY = {
  en: {
    headerLabel: 'Project Updated',
    intro: 'A project has been updated:',
    projectName: 'Project Name',
    status: 'Status',
    changes: 'Changes',
    updatedBy: 'Updated By',
    viewButton: 'View Project',
    footer: 'Powered by AlgaPSA &middot; Keeping teams aligned',
    textHeader: 'Project Updated',
    textIntro: 'A project has been updated:',
    textView: 'View project at',
  },
  fr: {
    headerLabel: 'Projet mis \u00e0 jour',
    intro: 'Un projet a \u00e9t\u00e9 mis \u00e0 jour :',
    projectName: 'Nom du projet',
    status: 'Statut',
    changes: 'Modifications',
    updatedBy: 'Mis \u00e0 jour par',
    viewButton: 'Voir le projet',
    footer: 'Powered by AlgaPSA &middot; Gardons les \u00e9quipes align\u00e9es',
    textHeader: 'Projet mis \u00e0 jour',
    textIntro: 'Un projet a \u00e9t\u00e9 mis \u00e0 jour :',
    textView: 'Voir le projet sur',
  },
  es: {
    headerLabel: 'Proyecto actualizado',
    intro: 'Se ha actualizado un proyecto:',
    projectName: 'Nombre del proyecto',
    status: 'Estado',
    changes: 'Cambios',
    updatedBy: 'Actualizado por',
    viewButton: 'Ver proyecto',
    footer: 'Powered by AlgaPSA &middot; Manteniendo a los equipos alineados',
    textHeader: 'Proyecto actualizado',
    textIntro: 'Se ha actualizado un proyecto:',
    textView: 'Ver proyecto en',
  },
  de: {
    headerLabel: 'Projekt aktualisiert',
    intro: 'Ein Projekt wurde aktualisiert:',
    projectName: 'Projektname',
    status: 'Status',
    changes: '\u00c4nderungen',
    updatedBy: 'Aktualisiert von',
    viewButton: 'Projekt anzeigen',
    footer: 'Powered by AlgaPSA &middot; Teams auf Kurs halten',
    textHeader: 'Projekt aktualisiert',
    textIntro: 'Ein Projekt wurde aktualisiert:',
    textView: 'Projekt anzeigen unter',
  },
  nl: {
    headerLabel: 'Project bijgewerkt',
    intro: 'Een project is bijgewerkt:',
    projectName: 'Projectnaam',
    status: 'Status',
    changes: 'Wijzigingen',
    updatedBy: 'Bijgewerkt door',
    viewButton: 'Project bekijken',
    footer: 'Powered by AlgaPSA &middot; Teams op \u00e9\u00e9n lijn houden',
    textHeader: 'Project bijgewerkt',
    textIntro: 'Een project is bijgewerkt:',
    textView: 'Project bekijken op',
  },
  it: {
    headerLabel: 'Progetto aggiornato',
    intro: '\u00c8 stato aggiornato un progetto:',
    projectName: 'Nome del progetto',
    status: 'Stato',
    changes: 'Modifiche',
    updatedBy: 'Aggiornato da',
    viewButton: 'Visualizza progetto',
    footer: 'Powered by AlgaPSA &middot; Manteniamo i team allineati',
    textHeader: 'Progetto aggiornato',
    textIntro: '\u00c8 stato aggiornato un progetto:',
    textView: 'Visualizza progetto su',
  },
  pl: {
    headerLabel: 'Projekt zaktualizowany',
    intro: 'Projekt zosta\u0142 zaktualizowany:',
    projectName: 'Nazwa projektu',
    status: 'Status',
    changes: 'Zmiany',
    updatedBy: 'Zaktualizowa\u0142(a)',
    viewButton: 'Zobacz projekt',
    footer: 'Powered by AlgaPSA',
    textHeader: 'Projekt zaktualizowany',
    textIntro: 'Projekt zosta\u0142 zaktualizowany:',
    textView: 'Zobacz projekt pod adresem',
  },
};
SUBJECTS.pt = 'Projeto atualizado: {{project.name}}';
SUBJECTS.af = 'Projek bygewerk: {{project.name}}';
SUBJECTS.sv = 'Projekt uppdaterat: {{project.name}}';
COPY.pt = {
  headerLabel: 'Projeto atualizado',
  intro: 'Um projeto foi atualizado:',
  projectName: 'Nome do projeto',
  status: 'Status',
  changes: 'Alterações',
  updatedBy: 'Atualizado por',
  viewButton: 'Ver projeto',
  footer: 'Powered by AlgaPSA &middot; Mantendo as equipes alinhadas',
  textHeader: 'Projeto atualizado',
  textIntro: 'Um projeto foi atualizado:',
  textView: 'Ver projeto em',
};
COPY.af = {
  headerLabel: 'Projek bygewerk',
  intro: 'Die volgende projek is bygewerk:',
  projectName: 'Projeknaam',
  status: 'Status',
  changes: 'Wysigings',
  updatedBy: 'Bygewerk deur',
  viewButton: 'Bekyk projek',
  footer: 'Aangedryf deur AlgaPSA &middot; Ons hou spanne op koers',
  textHeader: 'Projek bygewerk',
  textIntro: 'Die volgende projek is bygewerk:',
  textView: 'Bekyk die projek hier',
};
COPY.sv = {
  headerLabel: 'Projekt uppdaterat',
  intro: 'Ett projekt har uppdaterats:',
  projectName: 'Projektnamn',
  status: 'Status',
  changes: 'Ändringar',
  updatedBy: 'Uppdaterat av',
  viewButton: 'Visa projekt',
  footer: 'Drivs av AlgaPSA &middot; För samspelta team',
  textHeader: 'Projekt uppdaterat',
  textIntro: 'Ett projekt har uppdaterats:',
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
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.updatedBy}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">{{project.updatedBy}}</td>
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
${c.updatedBy}: {{project.updatedBy}}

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
