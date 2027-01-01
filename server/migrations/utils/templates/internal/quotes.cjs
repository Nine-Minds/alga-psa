'use strict';

/**
 * Source-of-truth internal notification templates for a client's decision on a
 * sent quote. Recipients are the quote's MSP owner/sender, so the copy is
 * written for staff (not the client). Every locale the internal notification
 * templates ship is covered here.
 */

const TEMPLATES = [
  {
    templateName: 'quote-accepted',
    subtypeName: 'quote-accepted',
    translations: {
      en: {
        title: 'Quote {{quoteNumber}} accepted',
        message: '{{clientName}} accepted quote {{quoteNumber}} for {{quoteTotal}}. {{signerSummary}}',
      },
      fr: {
        title: 'Devis {{quoteNumber}} accepté',
        message: '{{clientName}} a accepté le devis {{quoteNumber}} pour {{quoteTotal}}. {{signerSummary}}',
      },
      es: {
        title: 'Cotización {{quoteNumber}} aceptada',
        message: '{{clientName}} aceptó la cotización {{quoteNumber}} por {{quoteTotal}}. {{signerSummary}}',
      },
      de: {
        title: 'Angebot {{quoteNumber}} angenommen',
        message: '{{clientName}} hat das Angebot {{quoteNumber}} über {{quoteTotal}} angenommen. {{signerSummary}}',
      },
      nl: {
        title: 'Offerte {{quoteNumber}} geaccepteerd',
        message: '{{clientName}} heeft offerte {{quoteNumber}} voor {{quoteTotal}} geaccepteerd. {{signerSummary}}',
      },
      it: {
        title: 'Preventivo {{quoteNumber}} accettato',
        message: '{{clientName}} ha accettato il preventivo {{quoteNumber}} per {{quoteTotal}}. {{signerSummary}}',
      },
      pl: {
        title: 'Wycena {{quoteNumber}} zaakceptowana',
        message: '{{clientName}} zaakceptował wycenę {{quoteNumber}} na kwotę {{quoteTotal}}. {{signerSummary}}',
      },
      pt: {
        title: 'Cotação {{quoteNumber}} aceita',
        message: '{{clientName}} aceitou a cotação {{quoteNumber}} no valor de {{quoteTotal}}. {{signerSummary}}',
      },
      af: {
        title: 'Kwotasie {{quoteNumber}} aanvaar',
        message: '{{clientName}} het kwotasie {{quoteNumber}} vir {{quoteTotal}} aanvaar. {{signerSummary}}',
      },
      sv: {
        title: 'Offert {{quoteNumber}} accepterad',
        message: '{{clientName}} accepterade offert {{quoteNumber}} för {{quoteTotal}}. {{signerSummary}}',
      },
    },
  },
  {
    templateName: 'quote-rejected',
    subtypeName: 'quote-rejected',
    translations: {
      en: {
        title: 'Quote {{quoteNumber}} rejected',
        message: '{{clientName}} rejected quote {{quoteNumber}} for {{quoteTotal}}. Reason: {{rejectionReason}}',
      },
      fr: {
        title: 'Devis {{quoteNumber}} refusé',
        message: '{{clientName}} a refusé le devis {{quoteNumber}} pour {{quoteTotal}}. Motif : {{rejectionReason}}',
      },
      es: {
        title: 'Cotización {{quoteNumber}} rechazada',
        message: '{{clientName}} rechazó la cotización {{quoteNumber}} por {{quoteTotal}}. Motivo: {{rejectionReason}}',
      },
      de: {
        title: 'Angebot {{quoteNumber}} abgelehnt',
        message: '{{clientName}} hat das Angebot {{quoteNumber}} über {{quoteTotal}} abgelehnt. Grund: {{rejectionReason}}',
      },
      nl: {
        title: 'Offerte {{quoteNumber}} afgewezen',
        message: '{{clientName}} heeft offerte {{quoteNumber}} voor {{quoteTotal}} afgewezen. Reden: {{rejectionReason}}',
      },
      it: {
        title: 'Preventivo {{quoteNumber}} rifiutato',
        message: '{{clientName}} ha rifiutato il preventivo {{quoteNumber}} per {{quoteTotal}}. Motivo: {{rejectionReason}}',
      },
      pl: {
        title: 'Wycena {{quoteNumber}} odrzucona',
        message: '{{clientName}} odrzucił wycenę {{quoteNumber}} na kwotę {{quoteTotal}}. Powód: {{rejectionReason}}',
      },
      pt: {
        title: 'Cotação {{quoteNumber}} rejeitada',
        message: '{{clientName}} rejeitou a cotação {{quoteNumber}} no valor de {{quoteTotal}}. Motivo: {{rejectionReason}}',
      },
      af: {
        title: 'Kwotasie {{quoteNumber}} verwerp',
        message: '{{clientName}} het kwotasie {{quoteNumber}} vir {{quoteTotal}} verwerp. Rede: {{rejectionReason}}',
      },
      sv: {
        title: 'Offert {{quoteNumber}} avvisad',
        message: '{{clientName}} avvisade offert {{quoteNumber}} för {{quoteTotal}}. Orsak: {{rejectionReason}}',
      },
    },
  },
];

module.exports = { TEMPLATES };
