/**
 * Source-of-truth: asset-acceptance-request email template (Assets / Acceptance Request).
 * Shared builder and context notes: ../../_shared/assetEmail.cjs
 *
 * Context: asset.name, asset.tag, client.name, holder.name, checkout.at (checked-out/in
 * time), checkout.expectedCheckin, checkout.note, checkout.byName, company.name; plus acceptance.url (acceptance link).
 * Every supported locale ships; the send path falls back to English.
 */

const { buildAssetEmailTemplate } = require('../../_shared/assetEmail.cjs');

const TEMPLATE_NAME = 'asset-acceptance-request';
const SUBTYPE_NAME = 'Acceptance Request';

/* eslint-disable max-len */
const COPY = {
  en: { subject: 'Action needed: accept {{asset.name}}', headerLabel: 'Acceptance request', intro: '<strong>{{asset.name}}</strong> has been checked out to you. Please review and accept it.', cta: 'Review and accept', closing: 'If you were not expecting this item, please contact us.' },
  fr: { subject: 'Action requise : acceptez {{asset.name}}', headerLabel: 'Demande d\'acceptation', intro: '<strong>{{asset.name}}</strong> vous a été remis. Veuillez l\'examiner et l\'accepter.', cta: 'Examiner et accepter', closing: 'Si vous n\'attendiez pas cet élément, veuillez nous contacter.' },
  es: { subject: 'Acción requerida: acepte {{asset.name}}', headerLabel: 'Solicitud de aceptación', intro: 'Se le ha entregado <strong>{{asset.name}}</strong>. Revíselo y acéptelo.', cta: 'Revisar y aceptar', closing: 'Si no esperaba este elemento, póngase en contacto con nosotros.' },
  de: { subject: 'Aktion erforderlich: {{asset.name}} bestätigen', headerLabel: 'Bestätigungsanfrage', intro: '<strong>{{asset.name}}</strong> wurde an Sie ausgegeben. Bitte prüfen und bestätigen Sie den Empfang.', cta: 'Prüfen und bestätigen', closing: 'Falls Sie diesen Gegenstand nicht erwartet haben, kontaktieren Sie uns bitte.' },
  nl: { subject: 'Actie vereist: accepteer {{asset.name}}', headerLabel: 'Acceptatieverzoek', intro: '<strong>{{asset.name}}</strong> is aan u uitgegeven. Bekijk en accepteer het alstublieft.', cta: 'Bekijken en accepteren', closing: 'Verwachtte u dit item niet? Neem dan contact met ons op.' },
  it: { subject: 'Azione richiesta: accetti {{asset.name}}', headerLabel: 'Richiesta di accettazione', intro: '<strong>{{asset.name}}</strong> le è stato consegnato. La preghiamo di verificarlo e accettarlo.', cta: 'Verifica e accetta', closing: 'Se non si aspettava questo elemento, ci contatti.' },
  pl: { subject: 'Wymagane działanie: zaakceptuj {{asset.name}}', headerLabel: 'Prośba o akceptację', intro: 'Zasób <strong>{{asset.name}}</strong> został Ci wydany. Sprawdź go i zaakceptuj.', cta: 'Sprawdź i zaakceptuj', closing: 'Jeśli nie spodziewałeś(-aś) się tego elementu, skontaktuj się z nami.' },
  pt: { subject: 'Ação necessária: aceite {{asset.name}}', headerLabel: 'Pedido de aceitação', intro: '<strong>{{asset.name}}</strong> foi entregue a você. Revise e aceite.', cta: 'Revisar e aceitar', closing: 'Se você não esperava este item, entre em contato conosco.' },
  af: { subject: 'Optrede nodig: Aanvaar {{asset.name}}', headerLabel: 'Versoek om aanvaarding', intro: '<strong>{{asset.name}}</strong> is aan u uitgereik. Gaan asseblief die besonderhede na en aanvaar die bate.', cta: 'Gaan na en aanvaar', closing: 'Kontak ons asseblief as u nie hierdie bate verwag het nie.' },
  sv: { subject: 'Åtgärd krävs: godkänn {{asset.name}}', headerLabel: 'Begäran om godkännande', intro: '<strong>{{asset.name}}</strong> har lämnats ut till dig. Granska och godkänn den.', cta: 'Granska och godkänn', closing: 'Om du inte väntade dig detta, kontakta oss.' },
};
/* eslint-enable max-len */

function getTemplate() {
  return buildAssetEmailTemplate({ templateName: TEMPLATE_NAME, subtypeName: SUBTYPE_NAME, kind: 'request', copy: COPY, link: 'acceptance.url' });
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
