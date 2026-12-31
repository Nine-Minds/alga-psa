/**
 * Source-of-truth: asset-checkout-receipt email template (Assets / Checkout Receipt).
 * Shared builder and context notes: ../../_shared/assetEmail.cjs
 *
 * Context: asset.name, asset.tag, client.name, holder.name, checkout.at (checked-out/in
 * time), checkout.expectedCheckin, checkout.note, checkout.byName, company.name.
 * Every supported locale ships; the send path falls back to English.
 */

const { buildAssetEmailTemplate } = require('../../_shared/assetEmail.cjs');

const TEMPLATE_NAME = 'asset-checkout-receipt';
const SUBTYPE_NAME = 'Checkout Receipt';

/* eslint-disable max-len */
const COPY = {
  en: { subject: 'Checkout receipt: {{asset.name}}', headerLabel: 'Checkout receipt', intro: '<strong>{{asset.name}}</strong> has been checked out to you.', closing: 'Please keep it safe and return it when you are done.' },
  fr: { subject: 'Reçu de sortie : {{asset.name}}', headerLabel: 'Reçu de sortie', intro: '<strong>{{asset.name}}</strong> vous a été remis.', closing: 'Merci de le conserver en lieu sûr et de le restituer lorsque vous n\'en avez plus besoin.' },
  es: { subject: 'Recibo de entrega: {{asset.name}}', headerLabel: 'Recibo de entrega', intro: 'Se le ha entregado <strong>{{asset.name}}</strong>.', closing: 'Por favor, cuídelo y devuélvalo cuando termine de usarlo.' },
  de: { subject: 'Ausgabebeleg: {{asset.name}}', headerLabel: 'Ausgabebeleg', intro: '<strong>{{asset.name}}</strong> wurde an Sie ausgegeben.', closing: 'Bitte bewahren Sie es sorgfältig auf und geben Sie es zurück, wenn Sie es nicht mehr benötigen.' },
  nl: { subject: 'Uitgifte-ontvangstbewijs: {{asset.name}}', headerLabel: 'Uitgifte-ontvangstbewijs', intro: '<strong>{{asset.name}}</strong> is aan u uitgegeven.', closing: 'Bewaar het zorgvuldig en lever het in wanneer u het niet meer nodig heeft.' },
  it: { subject: 'Ricevuta di consegna: {{asset.name}}', headerLabel: 'Ricevuta di consegna', intro: '<strong>{{asset.name}}</strong> le è stato consegnato.', closing: 'La preghiamo di custodirlo con cura e di restituirlo al termine dell\'utilizzo.' },
  pl: { subject: 'Potwierdzenie wydania: {{asset.name}}', headerLabel: 'Potwierdzenie wydania', intro: 'Zasób <strong>{{asset.name}}</strong> został Ci wydany.', closing: 'Prosimy o jego bezpieczne przechowywanie i zwrot po zakończeniu użytkowania.' },
  pt: { subject: 'Recibo de entrega: {{asset.name}}', headerLabel: 'Recibo de entrega', intro: '<strong>{{asset.name}}</strong> foi entregue a você.', closing: 'Guarde-o em segurança e devolva-o quando terminar de usá-lo.' },
  af: { subject: 'Bevestiging van uitreiking: {{asset.name}}', headerLabel: 'Bevestiging van uitreiking', intro: '<strong>{{asset.name}}</strong> is aan u uitgereik.', closing: 'Bewaar die bate asseblief veilig en besorg dit terug wanneer u klaar is daarmee.' },
  sv: { subject: 'Utlämningskvitto: {{asset.name}}', headerLabel: 'Utlämningskvitto', intro: '<strong>{{asset.name}}</strong> har lämnats ut till dig.', closing: 'Förvara den säkert och lämna tillbaka den när du är klar.' },
};
/* eslint-enable max-len */

function getTemplate() {
  return buildAssetEmailTemplate({ templateName: TEMPLATE_NAME, subtypeName: SUBTYPE_NAME, kind: 'out', copy: COPY });
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
