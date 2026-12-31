/**
 * Source-of-truth: asset-checkin-receipt email template (Assets / Check-in Receipt).
 * Shared builder and context notes: ../../_shared/assetEmail.cjs
 *
 * Context: asset.name, asset.tag, client.name, holder.name, checkout.at (checked-out/in
 * time), checkout.expectedCheckin, checkout.note, checkout.byName, company.name.
 * Every supported locale ships; the send path falls back to English.
 */

const { buildAssetEmailTemplate } = require('../../_shared/assetEmail.cjs');

const TEMPLATE_NAME = 'asset-checkin-receipt';
const SUBTYPE_NAME = 'Check-in Receipt';

/* eslint-disable max-len */
const COPY = {
  en: { subject: 'Check-in receipt: {{asset.name}}', headerLabel: 'Check-in receipt', intro: '<strong>{{asset.name}}</strong> has been checked back in. It is no longer assigned to you.', closing: 'Thank you for returning it.' },
  fr: { subject: 'Reçu de retour : {{asset.name}}', headerLabel: 'Reçu de retour', intro: '<strong>{{asset.name}}</strong> a bien été retourné. Il ne vous est plus attribué.', closing: 'Merci de l\'avoir restitué.' },
  es: { subject: 'Recibo de devolución: {{asset.name}}', headerLabel: 'Recibo de devolución', intro: '<strong>{{asset.name}}</strong> ha sido devuelto. Ya no está asignado a usted.', closing: 'Gracias por devolverlo.' },
  de: { subject: 'Rückgabebeleg: {{asset.name}}', headerLabel: 'Rückgabebeleg', intro: '<strong>{{asset.name}}</strong> wurde zurückgenommen und ist Ihnen nicht mehr zugeordnet.', closing: 'Vielen Dank für die Rückgabe.' },
  nl: { subject: 'Inlever-ontvangstbewijs: {{asset.name}}', headerLabel: 'Inlever-ontvangstbewijs', intro: '<strong>{{asset.name}}</strong> is ingeleverd en staat niet meer op uw naam.', closing: 'Bedankt voor het inleveren.' },
  it: { subject: 'Ricevuta di restituzione: {{asset.name}}', headerLabel: 'Ricevuta di restituzione', intro: '<strong>{{asset.name}}</strong> è stato restituito e non è più assegnato a lei.', closing: 'Grazie per averlo restituito.' },
  pl: { subject: 'Potwierdzenie zwrotu: {{asset.name}}', headerLabel: 'Potwierdzenie zwrotu', intro: 'Zasób <strong>{{asset.name}}</strong> został zwrócony i nie jest już do Ciebie przypisany.', closing: 'Dziękujemy za zwrot.' },
  pt: { subject: 'Recibo de devolução: {{asset.name}}', headerLabel: 'Recibo de devolução', intro: '<strong>{{asset.name}}</strong> foi devolvido e não está mais atribuído a você.', closing: 'Obrigado por devolvê-lo.' },
  af: { subject: 'Bevestiging van terugbesorging: {{asset.name}}', headerLabel: 'Bevestiging van terugbesorging', intro: '<strong>{{asset.name}}</strong> is teruggeneem en is nie meer aan u toegewys nie.', closing: 'Dankie dat u die bate terugbesorg het.' },
  sv: { subject: 'Återlämningskvitto: {{asset.name}}', headerLabel: 'Återlämningskvitto', intro: '<strong>{{asset.name}}</strong> har lämnats tillbaka och är inte längre tilldelad till dig.', closing: 'Tack för att du lämnade tillbaka den.' },
};
/* eslint-enable max-len */

function getTemplate() {
  return buildAssetEmailTemplate({ templateName: TEMPLATE_NAME, subtypeName: SUBTYPE_NAME, kind: 'in', copy: COPY });
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
