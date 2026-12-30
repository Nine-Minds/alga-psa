/**
 * Shared builder for the Assets email templates (checkout receipt, check-in
 * receipt, acceptance request, check-in reminder, checkout overdue).
 *
 * Template context (every template; later slices render these without changing
 * the seed):
 *   asset.name               Asset name
 *   asset.tag                Asset tag (may be empty)
 *   client.name              Owning client name
 *   holder.name              Holder display name
 *   checkout.at              Checked-out / checked-in time, already formatted
 *   checkout.expectedCheckin Expected check-in date, formatted (may be empty)
 *   checkout.note            Checkout / check-in note (may be empty)
 *   checkout.byName          Name of the user who performed the action (may be empty)
 *   company.name             Tenant / MSP company name
 * Acceptance request only:
 *   acceptance.url           Link to the acceptance page
 * Checkout overdue only:
 *   overdue.days             Whole days past the expected check-in date
 */

const { wrapEmailLayout } = require('./emailLayout.cjs');
const { BADGE_BG, BRAND_DARK, BRAND_PRIMARY } = require('./constants.cjs');

/* eslint-disable max-len */
const LABELS = {
  en: { greeting: 'Hello {{holder.name}},', asset: 'Asset', tag: 'Asset tag', client: 'Client', at: { out: 'Checked out', in: 'Checked in', request: 'Checked out', reminder: 'Checked out', overdue: 'Checked out' }, expected: 'Expected check-in', note: 'Note', by: 'Handled by', overdueDays: 'Days overdue', thanks: 'Thank you,', footer: 'Powered by AlgaPSA', details: 'Details:' },
  fr: { greeting: 'Bonjour {{holder.name}},', asset: 'Actif', tag: 'Étiquette de l\'actif', client: 'Client', at: { out: 'Sorti le', in: 'Retourné le', request: 'Sorti le', reminder: 'Sorti le', overdue: 'Sorti le' }, expected: 'Retour prévu', note: 'Remarque', by: 'Traité par', overdueDays: 'Jours de retard', thanks: 'Cordialement,', footer: 'Powered by AlgaPSA', details: 'Détails :' },
  es: { greeting: 'Hola {{holder.name}}:', asset: 'Activo', tag: 'Etiqueta del activo', client: 'Cliente', at: { out: 'Entregado el', in: 'Devuelto el', request: 'Entregado el', reminder: 'Entregado el', overdue: 'Entregado el' }, expected: 'Devolución prevista', note: 'Nota', by: 'Gestionado por', overdueDays: 'Días de retraso', thanks: 'Gracias,', footer: 'Powered by AlgaPSA', details: 'Detalles:' },
  de: { greeting: 'Hallo {{holder.name}},', asset: 'Asset', tag: 'Asset-Tag', client: 'Kunde', at: { out: 'Ausgegeben am', in: 'Zurückgegeben am', request: 'Ausgegeben am', reminder: 'Ausgegeben am', overdue: 'Ausgegeben am' }, expected: 'Erwartete Rückgabe', note: 'Notiz', by: 'Bearbeitet von', overdueDays: 'Tage überfällig', thanks: 'Vielen Dank,', footer: 'Powered by AlgaPSA', details: 'Details:' },
  nl: { greeting: 'Hallo {{holder.name}},', asset: 'Asset', tag: 'Assettag', client: 'Klant', at: { out: 'Uitgegeven op', in: 'Teruggebracht op', request: 'Uitgegeven op', reminder: 'Uitgegeven op', overdue: 'Uitgegeven op' }, expected: 'Verwachte terugkeer', note: 'Opmerking', by: 'Afgehandeld door', overdueDays: 'Dagen te laat', thanks: 'Met vriendelijke groet,', footer: 'Powered by AlgaPSA', details: 'Details:' },
  it: { greeting: 'Ciao {{holder.name}},', asset: 'Asset', tag: "Tag dell'asset", client: 'Cliente', at: { out: 'Consegnato il', in: 'Restituito il', request: 'Consegnato il', reminder: 'Consegnato il', overdue: 'Consegnato il' }, expected: 'Restituzione prevista', note: 'Nota', by: 'Gestito da', overdueDays: 'Giorni di ritardo', thanks: 'Grazie,', footer: 'Powered by AlgaPSA', details: 'Dettagli:' },
  pl: { greeting: 'Dzień dobry, {{holder.name}},', asset: 'Zasób', tag: 'Tag zasobu', client: 'Klient', at: { out: 'Wydano', in: 'Zwrócono', request: 'Wydano', reminder: 'Wydano', overdue: 'Wydano' }, expected: 'Planowany zwrot', note: 'Notatka', by: 'Obsłużył(a)', overdueDays: 'Dni opóźnienia', thanks: 'Dziękujemy,', footer: 'Powered by AlgaPSA', details: 'Szczegóły:' },
  pt: { greeting: 'Olá {{holder.name}},', asset: 'Ativo', tag: 'Etiqueta do ativo', client: 'Cliente', at: { out: 'Entregue em', in: 'Devolvido em', request: 'Entregue em', reminder: 'Entregue em', overdue: 'Entregue em' }, expected: 'Devolução prevista', note: 'Nota', by: 'Tratado por', overdueDays: 'Dias de atraso', thanks: 'Obrigado,', footer: 'Powered by AlgaPSA', details: 'Detalhes:' },
  af: { greeting: 'Goeiedag {{holder.name}},', asset: 'Bate', tag: 'Bate-etiket', client: 'Kliënt', at: { out: 'Uitgereik', in: 'Teruggeneem', request: 'Uitgereik', reminder: 'Uitgereik', overdue: 'Uitgereik' }, expected: 'Verwagte terugbesorgingsdatum', note: 'Nota', by: 'Hanteer deur', overdueDays: 'Dae agterstallig', thanks: 'Baie dankie,', footer: 'Aangedryf deur AlgaPSA', details: 'Besonderhede:' },
  sv: { greeting: 'Hej {{holder.name}},', asset: 'Tillgång', tag: 'Tillgångsetikett', client: 'Kund', at: { out: 'Utlämnad', in: 'Återlämnad', request: 'Utlämnad', reminder: 'Utlämnad', overdue: 'Utlämnad' }, expected: 'Förväntad återlämning', note: 'Anteckning', by: 'Hanterad av', overdueDays: 'Dagar försenad', thanks: 'Med vänliga hälsningar,', footer: 'Drivs av AlgaPSA', details: 'Detaljer:' },
};
/* eslint-enable max-len */

const ROW_TD = 'padding:12px 0;border-bottom:1px solid #eef2ff;';

function row(label, valueHtml, cond) {
  const inner = `<tr>
                    <td style="${ROW_TD}width:170px;font-weight:600;color:#475467;">${label}</td>
                    <td style="${ROW_TD}">${valueHtml}</td>
                  </tr>`;
  return cond ? `{{#if ${cond}}}\n                  ${inner}\n                  {{/if}}` : inner;
}

/**
 * @param {Object} def
 * @param {string} def.templateName
 * @param {string} def.subtypeName
 * @param {'out'|'in'|'request'|'reminder'|'overdue'} def.kind  selects the timestamp label
 * @param {Record<string,{subject:string, headerLabel:string, intro:string, closing?:string, cta?:string}>} def.copy
 *        intro/closing may use any context variable; cta is only used when def.link is set
 * @param {'acceptance.url'|undefined} [def.link]  context variable holding a call-to-action URL
 * @param {boolean} [def.overdue]  adds the days-overdue row
 */
function buildAssetEmailTemplate(def) {
  return {
    templateName: def.templateName,
    subtypeName: def.subtypeName,
    translations: Object.keys(LABELS).map((language) => {
      const l = LABELS[language];
      const c = def.copy[language];
      if (!c) throw new Error(`Template ${def.templateName} is missing copy for locale ${language}`);
      const cta = def.link
        ? `<p style="margin:24px 0 0 0;"><a href="{{${def.link}}}" style="display:inline-block;padding:12px 24px;border-radius:8px;background:${BRAND_PRIMARY};color:#ffffff;font-weight:600;text-decoration:none;">${c.cta}</a></p>`
        : '';
      const ctaText = def.link ? `\n${c.cta}: {{${def.link}}}\n` : '';
      const closing = c.closing ? `<p style="margin:24px 0 16px 0;font-size:15px;color:#1f2933;line-height:1.5;">${c.closing}</p>` : '';
      const bodyHtml = `<p style="margin:0 0 16px 0;font-size:15px;color:#1f2933;line-height:1.5;">${l.greeting}</p>
                <p style="margin:0 0 16px 0;font-size:15px;color:#1f2933;line-height:1.5;">${c.intro}</p>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px;color:#1f2933;margin:24px 0;">
                  ${row(l.asset, '<span style="display:inline-block;padding:6px 12px;border-radius:999px;background:' + BADGE_BG + ';color:' + BRAND_DARK + ';font-size:12px;font-weight:600;">{{asset.name}}</span>')}
                  ${row(l.tag, '{{asset.tag}}', 'asset.tag')}
                  ${row(l.client, '{{client.name}}')}
                  ${row(l.at[def.kind], '{{checkout.at}}')}
                  ${row(l.expected, '{{checkout.expectedCheckin}}', 'checkout.expectedCheckin')}
                  ${def.overdue ? row(l.overdueDays, '<strong>{{overdue.days}}</strong>') : ''}
                  ${row(l.by, '{{checkout.byName}}', 'checkout.byName')}
                  ${row(l.note, '{{checkout.note}}', 'checkout.note')}
                </table>
                ${cta}
                ${closing}
                <p style="margin:16px 0 0 0;font-size:15px;color:#1f2933;line-height:1.5;">${l.thanks}<br><strong>{{company.name}}</strong></p>`;
      const textIntro = c.intro.replace(/<[^>]+>/g, '');
      const text = `${c.headerLabel}

${l.greeting}

${textIntro}

${l.details}
- ${l.asset}: {{asset.name}}
{{#if asset.tag}}- ${l.tag}: {{asset.tag}}
{{/if}}- ${l.client}: {{client.name}}
- ${l.at[def.kind]}: {{checkout.at}}
{{#if checkout.expectedCheckin}}- ${l.expected}: {{checkout.expectedCheckin}}
{{/if}}${def.overdue ? `- ${l.overdueDays}: {{overdue.days}}\n` : ''}{{#if checkout.byName}}- ${l.by}: {{checkout.byName}}
{{/if}}{{#if checkout.note}}- ${l.note}: {{checkout.note}}
{{/if}}${ctaText}${c.closing ? `\n${c.closing}\n` : ''}
${l.thanks}
{{company.name}}`;
      return {
        language,
        subject: c.subject,
        htmlContent: wrapEmailLayout({
          language,
          headerLabel: c.headerLabel,
          headerTitle: '{{asset.name}}',
          headerMeta: '{{company.name}}',
          bodyHtml,
          footerText: l.footer,
        }),
        textContent: text,
      };
    }),
  };
}

module.exports = { buildAssetEmailTemplate };
