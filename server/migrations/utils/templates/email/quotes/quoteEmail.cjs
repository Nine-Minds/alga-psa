/**
 * Source-of-truth: quote-email template.
 *
 * Sent to a client when a quote is sent or resent, with the quote PDF
 * attached. Available in every supported locale; the send path looks the
 * template up in the recipient's resolved locale and falls back to English.
 */

const { wrapEmailLayout } = require('../../_shared/emailLayout.cjs');
const {
  BADGE_BG,
  BRAND_DARK,
  BRAND_PRIMARY,
  INFO_BOX_BG,
  INFO_BOX_BORDER,
} = require('../../_shared/constants.cjs');

const TEMPLATE_NAME = 'quote-email';
const SUBTYPE_NAME = 'Quote Email';

const SUBJECTS = {
  en: 'Quote {{quote.number}} from {{company.name}}',
  fr: 'Devis {{quote.number}} de {{company.name}}',
  es: 'Cotización {{quote.number}} de {{company.name}}',
  de: 'Angebot {{quote.number}} von {{company.name}}',
  nl: 'Offerte {{quote.number}} van {{company.name}}',
  it: 'Preventivo {{quote.number}} da {{company.name}}',
  pl: 'Wycena {{quote.number}} od {{company.name}}',
  pt: 'Cotação {{quote.number}} de {{company.name}}',
  af: 'Kwotasie {{quote.number}} van {{company.name}}',
  sv: 'Offert {{quote.number}} från {{company.name}}',
};

/* eslint-disable max-len */
const COPY = {
  en: {
    headerLabel: 'Quote',
    headerMeta: 'From {{company.name}}',
    greeting: 'Hello,',
    intro: 'Your quote is attached and ready for review from <strong>{{company.name}}</strong>.',
    textIntro: 'Your quote is attached and ready for review from {{company.name}}.',
    quoteNumberLabel: 'Quote Number',
    totalLabel: 'Total',
    validUntilLabel: 'Valid Until',
    customMessageLabel: 'Note from {{company.name}}',
    portalLinkLabel: 'Review this quote in the client portal',
    reviewCta: 'Review and approve quote',
    attachmentNote: 'The quote is attached to this email as a PDF. If you have any questions, please don\'t hesitate to contact us.',
    thankYou: 'Thank you,',
    footer: 'Powered by AlgaPSA',
    textHeader: 'Quote {{quote.number}} from {{company.name}}',
    textDetailsHeader: 'Quote Details:',
    textNoteLabel: 'Note',
  },
  fr: {
    headerLabel: 'Devis',
    headerMeta: 'De {{company.name}}',
    greeting: 'Bonjour,',
    intro: 'Votre devis de <strong>{{company.name}}</strong> est joint et prêt à être consulté.',
    textIntro: 'Votre devis de {{company.name}} est joint et prêt à être consulté.',
    quoteNumberLabel: 'Numéro de devis',
    totalLabel: 'Total',
    validUntilLabel: 'Valable jusqu\'au',
    customMessageLabel: 'Message de {{company.name}}',
    portalLinkLabel: 'Consulter ce devis dans le portail client',
    reviewCta: 'Examiner et approuver le devis',
    attachmentNote: 'Le devis est joint à cet e-mail au format PDF. Si vous avez des questions, n\'hésitez pas à nous contacter.',
    thankYou: 'Cordialement,',
    footer: 'Powered by AlgaPSA &middot; Gardons les équipes alignées',
    textHeader: 'Devis {{quote.number}} de {{company.name}}',
    textDetailsHeader: 'Détails du devis :',
    textNoteLabel: 'Remarque',
  },
  es: {
    headerLabel: 'Cotización',
    headerMeta: 'De {{company.name}}',
    greeting: 'Hola:',
    intro: 'Su cotización de <strong>{{company.name}}</strong> está adjunta y lista para su revisión.',
    textIntro: 'Su cotización de {{company.name}} está adjunta y lista para su revisión.',
    quoteNumberLabel: 'Número de cotización',
    totalLabel: 'Total',
    validUntilLabel: 'Válida hasta',
    customMessageLabel: 'Mensaje de {{company.name}}',
    portalLinkLabel: 'Revisar esta cotización en el portal de clientes',
    reviewCta: 'Revisar y aprobar la cotización',
    attachmentNote: 'La cotización está adjunta a este correo en formato PDF. Si tiene alguna pregunta, no dude en contactarnos.',
    thankYou: 'Atentamente,',
    footer: 'Powered by AlgaPSA &middot; Manteniendo a los equipos alineados',
    textHeader: 'Cotización {{quote.number}} de {{company.name}}',
    textDetailsHeader: 'Detalles de la cotización:',
    textNoteLabel: 'Nota',
  },
  de: {
    headerLabel: 'Angebot',
    headerMeta: 'Von {{company.name}}',
    greeting: 'Guten Tag,',
    intro: 'Ihr Angebot von <strong>{{company.name}}</strong> ist beigefügt und steht zur Prüfung bereit.',
    textIntro: 'Ihr Angebot von {{company.name}} ist beigefügt und steht zur Prüfung bereit.',
    quoteNumberLabel: 'Angebotsnummer',
    totalLabel: 'Gesamtbetrag',
    validUntilLabel: 'Gültig bis',
    customMessageLabel: 'Nachricht von {{company.name}}',
    portalLinkLabel: 'Dieses Angebot im Kundenportal ansehen',
    reviewCta: 'Angebot prüfen und genehmigen',
    attachmentNote: 'Das Angebot ist dieser E-Mail als PDF beigefügt. Bei Fragen können Sie uns gerne kontaktieren.',
    thankYou: 'Mit freundlichen Grüßen,',
    footer: 'Powered by AlgaPSA &middot; Teams auf Kurs halten',
    textHeader: 'Angebot {{quote.number}} von {{company.name}}',
    textDetailsHeader: 'Angebotsdetails:',
    textNoteLabel: 'Hinweis',
  },
  nl: {
    headerLabel: 'Offerte',
    headerMeta: 'Van {{company.name}}',
    greeting: 'Hallo,',
    intro: 'Uw offerte van <strong>{{company.name}}</strong> is bijgevoegd en klaar om te bekijken.',
    textIntro: 'Uw offerte van {{company.name}} is bijgevoegd en klaar om te bekijken.',
    quoteNumberLabel: 'Offertenummer',
    totalLabel: 'Totaal',
    validUntilLabel: 'Geldig tot',
    customMessageLabel: 'Bericht van {{company.name}}',
    portalLinkLabel: 'Bekijk deze offerte in het klantenportaal',
    reviewCta: 'Offerte bekijken en goedkeuren',
    attachmentNote: 'De offerte is als PDF bij deze e-mail gevoegd. Mocht u vragen hebben, aarzel dan niet om contact met ons op te nemen.',
    thankYou: 'Met vriendelijke groet,',
    footer: 'Powered by AlgaPSA &middot; Teams op één lijn houden',
    textHeader: 'Offerte {{quote.number}} van {{company.name}}',
    textDetailsHeader: 'Offertegegevens:',
    textNoteLabel: 'Opmerking',
  },
  it: {
    headerLabel: 'Preventivo',
    headerMeta: 'Da {{company.name}}',
    greeting: 'Salve,',
    intro: 'Il suo preventivo da parte di <strong>{{company.name}}</strong> è in allegato e pronto per la revisione.',
    textIntro: 'Il suo preventivo da parte di {{company.name}} è in allegato e pronto per la revisione.',
    quoteNumberLabel: 'Numero preventivo',
    totalLabel: 'Totale',
    validUntilLabel: 'Valido fino al',
    customMessageLabel: 'Messaggio da {{company.name}}',
    portalLinkLabel: 'Consulta questo preventivo nel portale clienti',
    reviewCta: 'Rivedi e approva il preventivo',
    attachmentNote: 'Il preventivo è allegato a questa email in formato PDF. Per qualsiasi domanda, non esiti a contattarci.',
    thankYou: 'Cordiali saluti,',
    footer: 'Powered by AlgaPSA &middot; Manteniamo i team allineati',
    textHeader: 'Preventivo {{quote.number}} da {{company.name}}',
    textDetailsHeader: 'Dettagli del preventivo:',
    textNoteLabel: 'Nota',
  },
  pl: {
    headerLabel: 'Wycena',
    headerMeta: 'Od {{company.name}}',
    greeting: 'Dzień dobry,',
    intro: 'W załączeniu przesyłamy Państwa wycenę od <strong>{{company.name}}</strong> do zapoznania się.',
    textIntro: 'W załączeniu przesyłamy Państwa wycenę od {{company.name}} do zapoznania się.',
    quoteNumberLabel: 'Numer wyceny',
    totalLabel: 'Razem',
    validUntilLabel: 'Ważna do',
    customMessageLabel: 'Wiadomość od {{company.name}}',
    portalLinkLabel: 'Zobacz tę wycenę w portalu klienta',
    reviewCta: 'Przejrzyj i zatwierdź wycenę',
    attachmentNote: 'Wycena jest załączona do tej wiadomości w formacie PDF. W razie pytań prosimy o kontakt.',
    thankYou: 'Z poważaniem,',
    footer: 'Powered by AlgaPSA',
    textHeader: 'Wycena {{quote.number}} od {{company.name}}',
    textDetailsHeader: 'Szczegóły wyceny:',
    textNoteLabel: 'Uwaga',
  },
  pt: {
    headerLabel: 'Cotação',
    headerMeta: 'De {{company.name}}',
    greeting: 'Olá,',
    intro: 'Segue em anexo a sua cotação de <strong>{{company.name}}</strong>, pronta para análise.',
    textIntro: 'Segue em anexo a sua cotação de {{company.name}}, pronta para análise.',
    quoteNumberLabel: 'Número da cotação',
    totalLabel: 'Total',
    validUntilLabel: 'Válida até',
    customMessageLabel: 'Observação de {{company.name}}',
    portalLinkLabel: 'Consultar esta cotação no portal do cliente',
    reviewCta: 'Revisar e aprovar a cotação',
    attachmentNote: 'A cotação está anexada a este email como PDF. Se tiver alguma dúvida, entre em contato conosco.',
    thankYou: 'Atenciosamente,',
    footer: 'Powered by AlgaPSA',
    textHeader: 'Cotação {{quote.number}} de {{company.name}}',
    textDetailsHeader: 'Detalhes da cotação:',
    textNoteLabel: 'Observação',
  },
  af: {
    headerLabel: 'Kwotasie',
    headerMeta: 'Van {{company.name}}',
    greeting: 'Goeiedag,',
    intro: 'U kan die aangehegte kwotasie van <strong>{{company.name}}</strong> nou nagaan.',
    textIntro: 'U kan die aangehegte kwotasie van {{company.name}} nou nagaan.',
    quoteNumberLabel: 'Kwotasienommer',
    totalLabel: 'Totaal',
    validUntilLabel: 'Geldig tot',
    customMessageLabel: 'Nota van {{company.name}}',
    portalLinkLabel: 'Gaan hierdie kwotasie in die kliënteportaal na',
    reviewCta: 'Gaan die kwotasie na en keur dit goed',
    attachmentNote: 'Die kwotasie is as ’n PDF by hierdie e-posboodskap aangeheg. Kontak ons gerus as u enige vrae het.',
    thankYou: 'Baie dankie,',
    footer: 'Moontlik gemaak deur AlgaPSA',
    textHeader: 'Kwotasie {{quote.number}} van {{company.name}}',
    textDetailsHeader: 'Kwotasiebesonderhede:',
    textNoteLabel: 'Nota',
  },
  sv: {
    headerLabel: 'Offert',
    headerMeta: 'Från {{company.name}}',
    greeting: 'Hej,',
    intro: 'Din offert från <strong>{{company.name}}</strong> är bifogad och klar för granskning.',
    textIntro: 'Din offert från {{company.name}} är bifogad och klar för granskning.',
    quoteNumberLabel: 'Offertnummer',
    totalLabel: 'Totalt',
    validUntilLabel: 'Giltig till',
    customMessageLabel: 'Meddelande från {{company.name}}',
    portalLinkLabel: 'Granska denna offert i kundportalen',
    reviewCta: 'Granska och godkänn offert',
    attachmentNote: 'Offerten bifogas detta e-postmeddelande som PDF. Kontakta oss om du har några frågor.',
    thankYou: 'Med vänliga hälsningar,',
    footer: 'Drivs av AlgaPSA',
    textHeader: 'Offert {{quote.number}} från {{company.name}}',
    textDetailsHeader: 'Offertdetaljer:',
    textNoteLabel: 'Meddelande',
  },
};
/* eslint-enable max-len */

function linkBlockHtml(c, withReviewLink) {
  const portalBlock = `{{#if portalLink}}
                <p style="margin:24px 0 0 0;font-size:15px;line-height:1.5;"><a href="{{portalLink}}" style="color:${BRAND_PRIMARY};font-weight:600;">${c.portalLinkLabel}</a></p>
                {{/if}}`;
  if (!withReviewLink) {
    return portalBlock;
  }
  // The per-recipient review link is the primary call to action; the portal
  // link is secondary and only present when the recipient has portal access.
  return `{{#if quoteReviewLink}}
                <p style="margin:24px 0 0 0;font-size:15px;line-height:1.5;"><a href="{{quoteReviewLink}}" style="display:inline-block;padding:12px 24px;border-radius:8px;background:${BRAND_PRIMARY};color:#ffffff;font-weight:600;text-decoration:none;">${c.reviewCta}</a></p>
                {{#if portalLink}}
                <p style="margin:16px 0 0 0;font-size:14px;line-height:1.5;"><a href="{{portalLink}}" style="color:${BRAND_PRIMARY};">${c.portalLinkLabel}</a></p>
                {{/if}}
                {{else}}
                ${portalBlock}
                {{/if}}`;
}

function buildBodyHtml(c, withReviewLink) {
  return `<p style="margin:0 0 16px 0;font-size:15px;color:#1f2933;line-height:1.5;">${c.greeting}</p>
                <p style="margin:0 0 16px 0;font-size:15px;color:#1f2933;line-height:1.5;">${c.intro}</p>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px;color:#1f2933;margin:24px 0;">
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;width:160px;font-weight:600;color:#475467;">${c.quoteNumberLabel}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">
                      <span style="display:inline-block;padding:6px 12px;border-radius:999px;background:${BADGE_BG};color:${BRAND_DARK};font-size:12px;font-weight:600;letter-spacing:0.02em;">{{quote.number}}</span>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;font-weight:600;color:#475467;">${c.totalLabel}</td>
                    <td style="padding:12px 0;border-bottom:1px solid #eef2ff;">
                      <span style="font-size:18px;font-weight:700;color:#1f2933;">{{quote.amount}}</span>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:12px 0;font-weight:600;color:#475467;">${c.validUntilLabel}</td>
                    <td style="padding:12px 0;">{{quote.validUntil}}</td>
                  </tr>
                </table>
                {{#if customMessage}}
                <div style="margin:24px 0;padding:18px 20px;border-radius:12px;background:${INFO_BOX_BG};border:1px solid ${INFO_BOX_BORDER};">
                  <div style="font-weight:600;color:${BRAND_DARK};margin-bottom:8px;">${c.customMessageLabel}</div>
                  <div style="color:#475467;line-height:1.5;">{{customMessage}}</div>
                </div>
                {{/if}}
                ${linkBlockHtml(c, withReviewLink)}
                <p style="margin:24px 0 16px 0;font-size:15px;color:#1f2933;line-height:1.5;">${c.attachmentNote}</p>
                <p style="margin:16px 0 0 0;font-size:15px;color:#1f2933;line-height:1.5;">${c.thankYou}<br><strong>{{company.name}}</strong></p>`;
}

function linkBlockText(c, withReviewLink) {
  const portalBlock = `{{#if portalLink}}
${c.portalLinkLabel}: {{portalLink}}
{{/if}}`;
  if (!withReviewLink) {
    return portalBlock;
  }
  return `{{#if quoteReviewLink}}
${c.reviewCta}: {{quoteReviewLink}}
{{#if portalLink}}
${c.portalLinkLabel}: {{portalLink}}
{{/if}}
{{else}}
${portalBlock}
{{/if}}`;
}

function buildText(c, withReviewLink) {
  return `${c.textHeader}

${c.greeting}

${c.textIntro}

${c.textDetailsHeader}
- ${c.quoteNumberLabel}: {{quote.number}}
- ${c.totalLabel}: {{quote.amount}}
- ${c.validUntilLabel}: {{quote.validUntil}}

{{#if customMessage}}
${c.textNoteLabel}: {{customMessage}}
{{/if}}
${linkBlockText(c, withReviewLink)}

${c.attachmentNote}

${c.thankYou}
{{company.name}}`;
}

/**
 * @param {{ reviewLink?: boolean }} [options] reviewLink (default true) adds the
 *   per-recipient `quoteReviewLink` call to action. `false` reproduces the
 *   pre-review-link bodies exactly (used by the migration's down()).
 */
function getTemplate({ reviewLink = true } = {}) {
  return {
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    translations: Object.entries(COPY).map(([lang, copy]) => ({
      language: lang,
      subject: SUBJECTS[lang],
      htmlContent: wrapEmailLayout({
        language: lang,
        headerLabel: copy.headerLabel,
        headerTitle: '{{quote.number}}',
        headerMeta: copy.headerMeta,
        bodyHtml: buildBodyHtml(copy, reviewLink),
        footerText: copy.footer,
      }),
      textContent: buildText(copy, reviewLink),
    })),
  };
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
