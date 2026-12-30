/**
 * Source-of-truth: asset-checkout-overdue email template (Assets / Checkout Overdue).
 * Shared builder and context notes: ../../_shared/assetEmail.cjs
 *
 * Context: asset.name, asset.tag, client.name, holder.name, checkout.at (checked-out/in
 * time), checkout.expectedCheckin, checkout.note, checkout.byName, company.name; plus overdue.days (whole days overdue).
 * Every supported locale ships; the send path falls back to English.
 */

const { buildAssetEmailTemplate } = require('../../_shared/assetEmail.cjs');

const TEMPLATE_NAME = 'asset-checkout-overdue';
const SUBTYPE_NAME = 'Checkout Overdue';

/* eslint-disable max-len */
const COPY = {
  en: { subject: 'Overdue: {{asset.name}} was due back {{overdue.days}} day(s) ago', headerLabel: 'Checkout overdue', intro: '<strong>{{asset.name}}</strong> is overdue by <strong>{{overdue.days}}</strong> day(s).', closing: 'Please return it as soon as possible, or contact us if you need more time.' },
  fr: { subject: 'En retard : {{asset.name}} devait être restitué il y a {{overdue.days}} jour(s)', headerLabel: 'Retour en retard', intro: '<strong>{{asset.name}}</strong> est en retard de <strong>{{overdue.days}}</strong> jour(s).', closing: 'Merci de le restituer dès que possible, ou de nous contacter si vous avez besoin de plus de temps.' },
  es: { subject: 'Vencido: {{asset.name}} debía devolverse hace {{overdue.days}} día(s)', headerLabel: 'Devolución vencida', intro: '<strong>{{asset.name}}</strong> lleva <strong>{{overdue.days}}</strong> día(s) de retraso.', closing: 'Devuélvalo lo antes posible o contáctenos si necesita más tiempo.' },
  de: { subject: 'Überfällig: {{asset.name}} war vor {{overdue.days}} Tag(en) zur Rückgabe fällig', headerLabel: 'Rückgabe überfällig', intro: '<strong>{{asset.name}}</strong> ist seit <strong>{{overdue.days}}</strong> Tag(en) überfällig.', closing: 'Bitte geben Sie es so bald wie möglich zurück oder kontaktieren Sie uns, falls Sie mehr Zeit benötigen.' },
  nl: { subject: 'Te laat: {{asset.name}} had {{overdue.days}} dag(en) geleden terug moeten zijn', headerLabel: 'Inlevering te laat', intro: '<strong>{{asset.name}}</strong> is <strong>{{overdue.days}}</strong> dag(en) te laat.', closing: 'Lever het zo snel mogelijk in, of neem contact op als u meer tijd nodig heeft.' },
  it: { subject: 'In ritardo: {{asset.name}} doveva essere restituito {{overdue.days}} giorno/i fa', headerLabel: 'Restituzione in ritardo', intro: '<strong>{{asset.name}}</strong> è in ritardo di <strong>{{overdue.days}}</strong> giorno/i.', closing: 'La preghiamo di restituirlo il prima possibile o di contattarci se ha bisogno di più tempo.' },
  pl: { subject: 'Po terminie: zwrot {{asset.name}} był wymagany {{overdue.days}} dni temu', headerLabel: 'Zwrot po terminie', intro: 'Zwrot zasobu <strong>{{asset.name}}</strong> jest opóźniony o <strong>{{overdue.days}}</strong> dni.', closing: 'Zwróć go jak najszybciej lub skontaktuj się z nami, jeśli potrzebujesz więcej czasu.' },
  pt: { subject: 'Atrasado: {{asset.name}} deveria ter sido devolvido há {{overdue.days}} dia(s)', headerLabel: 'Devolução atrasada', intro: '<strong>{{asset.name}}</strong> está atrasado há <strong>{{overdue.days}}</strong> dia(s).', closing: 'Devolva-o o quanto antes ou entre em contato se precisar de mais tempo.' },
  af: { subject: '{{asset.name}} is agterstallig (aantal dae: {{overdue.days}})', headerLabel: 'Terugbesorging agterstallig', intro: 'Die terugbesorgingsdatum vir <strong>{{asset.name}}</strong> is verby. Aantal dae agterstallig: <strong>{{overdue.days}}</strong>.', closing: 'Besorg die bate asseblief so gou moontlik terug of kontak ons as u meer tyd nodig het.' },
  sv: { subject: 'Försenad: {{asset.name}} skulle ha lämnats tillbaka för {{overdue.days}} dag(ar) sedan', headerLabel: 'Försenad återlämning', intro: '<strong>{{asset.name}}</strong> är försenad med <strong>{{overdue.days}}</strong> dag(ar).', closing: 'Lämna tillbaka den så snart som möjligt, eller kontakta oss om du behöver mer tid.' },
};
/* eslint-enable max-len */

function getTemplate() {
  return buildAssetEmailTemplate({ templateName: TEMPLATE_NAME, subtypeName: SUBTYPE_NAME, kind: 'overdue', copy: COPY, overdue: true });
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
