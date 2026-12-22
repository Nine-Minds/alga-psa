/**
 * Source-of-truth: asset-checkin-reminder email template (Assets / Check-in Reminder).
 * Shared builder and context notes: ../../_shared/assetEmail.cjs
 *
 * Context: asset.name, asset.tag, client.name, holder.name, checkout.at (checked-out/in
 * time), checkout.expectedCheckin, checkout.note, checkout.byName, company.name.
 * Every supported locale ships; the send path falls back to English.
 */

const { buildAssetEmailTemplate } = require('../../_shared/assetEmail.cjs');

const TEMPLATE_NAME = 'asset-checkin-reminder';
const SUBTYPE_NAME = 'Check-in Reminder';

/* eslint-disable max-len */
const COPY = {
  en: { subject: 'Reminder: please return {{asset.name}}', headerLabel: 'Check-in reminder', intro: 'This is a reminder that <strong>{{asset.name}}</strong> is due back soon.', closing: 'Please return it by the expected check-in date.' },
  fr: { subject: 'Rappel : veuillez restituer {{asset.name}}', headerLabel: 'Rappel de retour', intro: 'Nous vous rappelons que <strong>{{asset.name}}</strong> doit bientôt être restitué.', closing: 'Merci de le restituer avant la date de retour prévue.' },
  es: { subject: 'Recordatorio: devuelva {{asset.name}}', headerLabel: 'Recordatorio de devolución', intro: 'Le recordamos que <strong>{{asset.name}}</strong> debe devolverse pronto.', closing: 'Devuélvalo antes de la fecha de devolución prevista.' },
  de: { subject: 'Erinnerung: Bitte {{asset.name}} zurückgeben', headerLabel: 'Rückgabeerinnerung', intro: 'Zur Erinnerung: <strong>{{asset.name}}</strong> ist bald zur Rückgabe fällig.', closing: 'Bitte geben Sie es bis zum erwarteten Rückgabedatum zurück.' },
  nl: { subject: 'Herinnering: lever {{asset.name}} in', headerLabel: 'Inleverherinnering', intro: 'Ter herinnering: <strong>{{asset.name}}</strong> moet binnenkort worden ingeleverd.', closing: 'Lever het in vóór de verwachte inleverdatum.' },
  it: { subject: 'Promemoria: restituisca {{asset.name}}', headerLabel: 'Promemoria di restituzione', intro: 'Le ricordiamo che <strong>{{asset.name}}</strong> deve essere restituito a breve.', closing: 'La preghiamo di restituirlo entro la data prevista.' },
  pl: { subject: 'Przypomnienie: zwróć {{asset.name}}', headerLabel: 'Przypomnienie o zwrocie', intro: 'Przypominamy, że zasób <strong>{{asset.name}}</strong> wkrótce należy zwrócić.', closing: 'Zwróć go do planowanej daty zwrotu.' },
  pt: { subject: 'Lembrete: devolva {{asset.name}}', headerLabel: 'Lembrete de devolução', intro: 'Lembramos que <strong>{{asset.name}}</strong> deve ser devolvido em breve.', closing: 'Devolva-o até a data de devolução prevista.' },
  af: { subject: 'Herinnering: Besorg asseblief {{asset.name}} terug', headerLabel: 'Herinnering oor terugbesorging', intro: 'Ons herinner u daaraan dat u <strong>{{asset.name}}</strong> binnekort moet terugbesorg.', closing: 'Besorg dit asseblief teen die verwagte terugbesorgingsdatum terug.' },
  sv: { subject: 'Påminnelse: lämna tillbaka {{asset.name}}', headerLabel: 'Påminnelse om återlämning', intro: 'Detta är en påminnelse om att <strong>{{asset.name}}</strong> snart ska lämnas tillbaka.', closing: 'Lämna tillbaka den senast på det förväntade datumet.' },
};
/* eslint-enable max-len */

function getTemplate() {
  return buildAssetEmailTemplate({ templateName: TEMPLATE_NAME, subtypeName: SUBTYPE_NAME, kind: 'reminder', copy: COPY });
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
