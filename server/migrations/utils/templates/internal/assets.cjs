/**
 * Source of truth: asset checkout internal notifications for the MSP user who did the checkout
 * (plan 2026-11-09-asset-checkout-parity, FR-E E4).
 *
 *  - `asset-checkout-declined`: the holder declined the acceptance request.
 *  - `asset-checkout-overdue`: the checkout passed its expected check-in (ASSET_CHECKIN_DUE phase overdue only).
 *
 * Variables: {{assetName}} (item display name), {{holderName}}, {{dueDate}} (overdue only), {{comment}} (declined only).
 */
const TEMPLATES = [
  {
    templateName: 'asset-checkout-declined',
    subtypeName: 'asset-checkout-declined',
    translations: {
      en: {
        title: '{{holderName}} declined {{assetName}}',
        message: '{{holderName}} declined the acceptance request for {{assetName}}. The checkout is still open. {{comment}}',
      },
      fr: {
        title: '{{holderName}} a refusé {{assetName}}',
        message: '{{holderName}} a refusé la demande d\'acceptation pour {{assetName}}. Le prêt reste ouvert. {{comment}}',
      },
      es: {
        title: '{{holderName}} rechazó {{assetName}}',
        message: '{{holderName}} rechazó la solicitud de aceptación de {{assetName}}. La salida sigue abierta. {{comment}}',
      },
      de: {
        title: '{{holderName}} hat {{assetName}} abgelehnt',
        message: '{{holderName}} hat die Annahmeanfrage für {{assetName}} abgelehnt. Die Ausgabe ist weiterhin offen. {{comment}}',
      },
      nl: {
        title: '{{holderName}} heeft {{assetName}} geweigerd',
        message: '{{holderName}} heeft het acceptatieverzoek voor {{assetName}} geweigerd. De uitgifte staat nog open. {{comment}}',
      },
      it: {
        title: '{{holderName}} ha rifiutato {{assetName}}',
        message: '{{holderName}} ha rifiutato la richiesta di accettazione per {{assetName}}. L\'assegnazione resta aperta. {{comment}}',
      },
      pl: {
        title: '{{holderName}} odrzucił(a) {{assetName}}',
        message: '{{holderName}} odrzucił(a) prośbę o akceptację dla {{assetName}}. Wydanie pozostaje otwarte. {{comment}}',
      },
      pt: {
        title: '{{holderName}} recusou {{assetName}}',
        message: '{{holderName}} recusou a solicitação de aceite de {{assetName}}. A retirada continua aberta. {{comment}}',
      },
      af: {
        title: '{{holderName}} het {{assetName}} geweier',
        message: '{{holderName}} het die aanvaardingsversoek vir {{assetName}} geweier. Die uitreiking bly oop. {{comment}}',
      },
      sv: {
        title: '{{holderName}} nekade {{assetName}}',
        message: '{{holderName}} nekade godkännandebegäran för {{assetName}}. Utlåningen är fortfarande öppen. {{comment}}',
      },
    },
  },
  {
    templateName: 'asset-checkout-overdue',
    subtypeName: 'asset-checkout-overdue',
    translations: {
      en: {
        title: '{{assetName}} is overdue',
        message: '{{assetName}} was due back from {{holderName}} on {{dueDate}} and has not been checked in.',
      },
      fr: {
        title: '{{assetName}} est en retard',
        message: '{{assetName}} devait être rendu par {{holderName}} le {{dueDate}} et n\'a pas été retourné.',
      },
      es: {
        title: '{{assetName}} está vencido',
        message: '{{assetName}} debía ser devuelto por {{holderName}} el {{dueDate}} y no se ha devuelto.',
      },
      de: {
        title: '{{assetName}} ist überfällig',
        message: '{{assetName}} sollte am {{dueDate}} von {{holderName}} zurückgegeben werden und wurde nicht zurückgenommen.',
      },
      nl: {
        title: '{{assetName}} is te laat',
        message: '{{assetName}} moest op {{dueDate}} door {{holderName}} worden teruggebracht en is niet ingenomen.',
      },
      it: {
        title: '{{assetName}} è in ritardo',
        message: '{{assetName}} doveva essere restituito da {{holderName}} il {{dueDate}} e non è stato riconsegnato.',
      },
      pl: {
        title: '{{assetName}} jest przeterminowany',
        message: '{{assetName}} miał zostać zwrócony przez {{holderName}} do {{dueDate}} i nie został zwrócony.',
      },
      pt: {
        title: '{{assetName}} está atrasado',
        message: '{{assetName}} deveria ser devolvido por {{holderName}} em {{dueDate}} e não foi devolvido.',
      },
      af: {
        title: '{{assetName}} is agterstallig',
        message: '{{assetName}} moes op {{dueDate}} deur {{holderName}} teruggebring word en is nie ingeneem nie.',
      },
      sv: {
        title: '{{assetName}} är försenad',
        message: '{{assetName}} skulle ha lämnats tillbaka av {{holderName}} den {{dueDate}} och har inte checkats in.',
      },
    },
  },
];

module.exports = { TEMPLATES };
