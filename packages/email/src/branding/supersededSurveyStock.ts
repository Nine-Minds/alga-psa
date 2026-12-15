/**
 * The survey emails as they shipped before 2026-12-04 — a frozen snapshot.
 *
 * Re-upsert migrations only touch `system_email_templates`. A tenant that had
 * applied an email palette keeps its own copy of the OLD survey email in
 * `tenant_email_templates`, and against the new stock that copy reads as a
 * hand edit: `customized`, which the apply flow skips unless it is explicitly
 * ticked. The tenant would keep the broken email for good.
 *
 * So the classifier is told what the previous stock looked like. A row equal
 * to one of these (with or without the applied palette substituted) is still
 * a row the branding tool wrote, so the next apply rebuilds it from the new
 * stock in the tenant's colors. A row the tenant actually edited matches
 * nothing here and stays untouched.
 *
 * Never edit this file to follow a template change: append a new snapshot if
 * these templates are ever redesigned again.
 */

import type { ClassifiableTemplate } from './classifyTenantTemplate';

type Copy = Record<string, string | undefined>;

/* eslint-disable max-len */
const SUBJECTS: Record<string, string> = {
  en: "We'd love your feedback on ticket {{ticket_number}}",
  fr: 'Votre avis sur le ticket {{ticket_number}} nous int\u00e9resse',
  es: 'Queremos conocer su opini\u00f3n sobre el ticket {{ticket_number}}',
  de: 'Wir freuen uns \u00fcber Ihr Feedback zu Ticket {{ticket_number}}',
  nl: 'We horen graag uw feedback over ticket {{ticket_number}}',
  it: 'Ci farebbe piacere il tuo feedback sul ticket {{ticket_number}}',
  pl: 'Ch\u0119tnie poznamy Twoj\u0105 opini\u0119 o zg\u0142oszeniu {{ticket_number}}',
};

const COPY: Record<string, Copy> = {
  en: {
    salutation: 'Hi {{contact_name}},',
    summary: 'Ticket #{{ticket_number}} \u00b7 {{ticket_subject}}',
    technicianLine: 'Technician: {{technician_name}}',
    ratingIntro: '{{prompt_text}}',
    buttonHelp: 'Choose a score below to let us know how we did:',
    fallback: 'If the buttons do not load, open this secure survey link:',
    thankYou: '{{thank_you_text}}',
  },
  fr: {
    salutation: 'Bonjour {{contact_name}},',
    summary: 'Ticket n\u00b0{{ticket_number}} \u00b7 {{ticket_subject}}',
    technicianLine: 'Technicien : {{technician_name}}',
    ratingIntro: '{{prompt_text}}',
    buttonHelp: 'S\u00e9lectionnez une note ci-dessous pour nous donner votre avis :',
    fallback: "Si les boutons ne s'affichent pas correctement, utilisez ce lien s\u00e9curis\u00e9 :",
    thankYou: '{{thank_you_text}}',
  },
  es: {
    salutation: 'Hola {{contact_name}},',
    summary: 'Ticket #{{ticket_number}} \u00b7 {{ticket_subject}}',
    technicianLine: 'T\u00e9cnico: {{technician_name}}',
    ratingIntro: '{{prompt_text}}',
    buttonHelp: 'Elija una calificaci\u00f3n para contarnos c\u00f3mo fue su experiencia:',
    fallback: 'Si los botones no funcionan, abra este enlace seguro de la encuesta:',
    thankYou: '{{thank_you_text}}',
  },
  de: {
    salutation: 'Hallo {{contact_name}},',
    summary: 'Ticket Nr. {{ticket_number}} \u00b7 {{ticket_subject}}',
    technicianLine: 'Techniker: {{technician_name}}',
    ratingIntro: '{{prompt_text}}',
    buttonHelp: 'W\u00e4hlen Sie unten eine Bewertung, um uns Ihr Erlebnis mitzuteilen:',
    fallback: 'Wenn die Schaltfl\u00e4chen nicht funktionieren, \u00f6ffnen Sie diesen sicheren Link:',
    thankYou: '{{thank_you_text}}',
  },
  nl: {
    salutation: 'Hallo {{contact_name}},',
    summary: 'Ticket #{{ticket_number}} \u00b7 {{ticket_subject}}',
    technicianLine: 'Technicus: {{technician_name}}',
    ratingIntro: '{{prompt_text}}',
    buttonHelp: 'Kies hieronder een score om te laten weten hoe wij het hebben gedaan:',
    fallback: 'Werken de knoppen niet? Gebruik dan deze beveiligde link:',
    thankYou: '{{thank_you_text}}',
  },
  it: {
    salutation: 'Ciao {{contact_name}},',
    summary: 'Ticket n. {{ticket_number}} \u00b7 {{ticket_subject}}',
    technicianLine: 'Tecnico: {{technician_name}}',
    ratingIntro: '{{prompt_text}}',
    buttonHelp: "Scegli una valutazione qui sotto per dirci com\u2019\u00e8 andata:",
    fallback: 'Se i pulsanti non funzionano, apri questo link sicuro:',
    thankYou: '{{thank_you_text}}',
  },
  pl: {
    salutation: 'Cze\u015b\u0107 {{contact_name}},',
    summary: 'Zg\u0142oszenie #{{ticket_number}} \u00b7 {{ticket_subject}}',
    technicianLine: 'Technik: {{technician_name}}',
    ratingIntro: '{{prompt_text}}',
    buttonHelp: 'Wybierz ocen\u0119 poni\u017cej, aby da\u0107 nam zna\u0107, jak nam posz\u0142o:',
    fallback: 'Je\u015bli przyciski si\u0119 nie za\u0142aduj\u0105, otw\u00f3rz ten bezpieczny link do ankiety:',
    thankYou: '{{thank_you_text}}',
    ticketLabel: 'Zg\u0142oszenie',
  },
};
SUBJECTS.pt = 'Queremos sua opinião sobre o ticket {{ticket_number}}';
SUBJECTS.sv = 'Vi vill gärna höra vad du tycker om ärende {{ticket_number}}';
COPY.pt = {
  salutation: 'Olá {{contact_name}},',
  summary: 'Ticket #{{ticket_number}} · {{ticket_subject}}',
  technicianLine: 'Técnico: {{technician_name}}',
  ratingIntro: '{{prompt_text}}',
  buttonHelp: 'Escolha uma nota abaixo para nos contar como foi o atendimento:',
  fallback: 'Se os botões não carregarem, abra este link seguro da pesquisa:',
  thankYou: '{{thank_you_text}}',
};
COPY.sv = {
  salutation: 'Hej {{contact_name}},',
  summary: 'Ärende #{{ticket_number}} · {{ticket_subject}}',
  technicianLine: 'Tekniker: {{technician_name}}',
  ratingIntro: '{{prompt_text}}',
  buttonHelp: 'Välj ett betyg nedan för att berätta hur du upplevde vår service:',
  fallback: 'Om knapparna inte visas kan du öppna den här säkra länken till enkäten:',
  thankYou: '{{thank_you_text}}',
  ticketLabel: 'Ärende',
};

/**
 * Wordings of the same retired design that shipped earlier.
 *
 * A stock row is whatever the modules said on the day the environment ran the
 * migration that seeded it, and migrations run once. The sv rows were seeded by
 * 20260924071025 and the fallback sentence was reworded five days later
 * (3ec169e2d3), with no re-upsert in between, so an environment migrated in
 * that window holds the older sentence — and a tenant who applied branding
 * there would otherwise be stuck on `customized` for good.
 */
const EARLIER_COPY_VARIANTS: Array<[string, Copy]> = [
  [
    'sv',
    {
      ...COPY.sv,
      fallback: 'Om knapparna inte laddas, öppna den här säkra länken till enkäten:',
    },
  ],
];

/** Every (language, copy) pair the retired design has shipped. */
function copyVariants(): Array<[string, Copy]> {
  return [...Object.entries(COPY), ...EARLIER_COPY_VARIANTS];
}

function buildBodyHtml(lang: string, c: Copy, subject: string): string {
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:Inter,system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;padding:24px 0;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:12px;box-shadow:0 10px 30px rgba(15,23,42,0.08);overflow:hidden;">
          <tr>
            <td bgcolor="#8A4DEA" style="background-color:#8A4DEA;background:linear-gradient(135deg,#8A4DEA,#40CFF9);padding:28px 32px;color:#ffffff;">
              <h1 style="margin:0;font-size:24px;font-weight:600;">${subject}</h1>
              <p style="margin:8px 0 0 0;font-size:14px;opacity:0.85;">${c.summary}</p>
              <p style="margin:8px 0 0 0;font-size:14px;opacity:0.85;">${c.technicianLine}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:32px;">
              <p style="margin:0 0 16px 0;font-size:16px;">${c.salutation}</p>
              <p style="margin:0 0 16px 0;font-size:16px;line-height:1.6;">${c.ratingIntro}</p>
              <p style="margin:0 0 20px 0;font-size:15px;color:#475569;">${c.buttonHelp}</p>
              <div style="text-align:center;margin:24px 0;">
                {{{rating_buttons_html}}}
              </div>
              <div style="background-color:#f1f5f9;border-radius:10px;padding:16px 20px;margin:24px 0;">
                <p style="margin:0;font-size:14px;color:#475569;">${c.fallback}</p>
                <p style="margin:12px 0 0 0;font-size:14px;color:#2563eb;word-break:break-all;">
                  <a href="{{survey_url}}" style="color:#2563eb;text-decoration:none;">{{survey_url}}</a>
                </p>
              </div>
              <p style="margin:0 0 20px 0;font-size:14px;color:#475569;white-space:pre-line;">{{rating_links_text}}</p>
              <p style="margin:0;font-size:16px;line-height:1.6;">${c.thankYou}</p>
              <p style="margin:20px 0 0 0;font-size:12px;color:#94a3b8;">
                {{tenant_name}} \u00b7 ${c.ticketLabel || 'Ticket'} #${c.subjectNumber || '{{ticket_number}}'} \u00b7 ${c.closedAt || '{{ticket_closed_at}}'}
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/* eslint-enable max-len */

const PROJECT_COPY: Record<string, [string, string]> = {
  en: ["We'd love your feedback on project {{project_number}}", 'Project'],
  fr: ['Votre avis sur le projet {{project_number}} nous intéresse', 'Projet'],
  es: ['Queremos conocer su opinión sobre el proyecto {{project_number}}', 'Proyecto'],
  de: ['Wir freuen uns über Ihr Feedback zu Projekt {{project_number}}', 'Projekt'],
  nl: ['We horen graag uw feedback over project {{project_number}}', 'Project'],
  it: ['Ci farebbe piacere il tuo feedback sul progetto {{project_number}}', 'Progetto'],
  pl: ['Chętnie poznamy Twoją opinię o projekcie {{project_number}}', 'Projekt'],
  pt: ['Queremos sua opinião sobre o projeto {{project_number}}', 'Projeto'],
  sv: ['Vi vill gärna höra vad du tycker om projekt {{project_number}}', 'Projekt'],
};

interface SupersededRow extends ClassifiableTemplate {
  name: string;
  language_code: string;
}

function ticketRows(): SupersededRow[] {
  return copyVariants().map(([language, copy]) => ({
    name: 'SURVEY_TICKET_CLOSED',
    language_code: language,
    subject: SUBJECTS[language],
    html_content: buildBodyHtml(language, copy, SUBJECTS[language]),
  }));
}

function projectRows(): SupersededRow[] {
  return copyVariants().map(([language, baseCopy]) => {
    const [subject, label] = PROJECT_COPY[language];
    const copy: Copy = {
      ...baseCopy,
      summary: `${label} #{{project_number}} · {{project_name}}`,
      ticketLabel: label,
      subjectNumber: '{{project_number}}',
      closedAt: '{{project_closed_at}}',
    };
    return {
      name: 'SURVEY_PROJECT_CLOSED',
      language_code: language,
      subject,
      html_content: buildBodyHtml(language, copy, subject),
    };
  });
}

let cached: SupersededRow[] | null = null;

/** Every stock survey row this product has shipped and replaced. */
export function supersededStockRows(): SupersededRow[] {
  if (!cached) cached = [...ticketRows(), ...projectRows()];
  return cached;
}

/**
 * The superseded stock rows for one `(name, language)`, for
 * `classifyTenantTemplate`. Empty for every template that has never been
 * replaced, which is all of them but these two.
 */
export function supersededSystemRowsFor(name: string, language: string): ClassifiableTemplate[] {
  return supersededStockRows().filter(
    (row) => row.name === name && row.language_code === language,
  );
}
