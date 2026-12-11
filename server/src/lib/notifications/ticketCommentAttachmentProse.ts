import { LOCALE_CONFIG, type SupportedLocale } from '@alga-psa/core/i18n/config';

/**
 * The few sentences the attachment preparation writes into a body the template already renders in
 * the recipient's language: the comment email, the close email's resolution box and the board
 * reply emails all take their prose from a per-locale template row, so English here would read as
 * English inside a German or Swedish message. `formatValidityDuration` (@alga-psa/email) keeps a
 * table for the same reason.
 *
 * Wording follows each locale's register and glossary (tools/i18n/<locale>/glossary.json): formal
 * Sie/u/vous/usted, informal tu for Italian, neutral imperatives for Polish, du for Swedish, and
 * the registered terms for attachments, download, email address and client portal.
 */
export interface AttachmentEmailProse {
  /** Heading of the list naming the files attached to the message. */
  attachedFiles: string;
  /** Why a file is a link instead of an attachment, and how to open it without a portal account. */
  providerLimit: string;
  /** The plain-text part's lead-in to those same links. */
  downloadPreamble: string;
}

const EN: AttachmentEmailProse = {
  attachedFiles: 'Attached files:',
  providerLimit: 'Some files could not be attached because of email provider limits. Download them within one hour by verifying the email address that received this message. A portal account is not required.',
  downloadPreamble: 'Download attachments within one hour (verify the recipient email; no portal account required):',
};

const TRANSLATIONS: Partial<Record<SupportedLocale, AttachmentEmailProse>> = {
  de: {
    attachedFiles: 'Angehängte Dateien:',
    providerLimit: 'Einige Dateien konnten wegen der Beschränkungen des E-Mail-Anbieters nicht angehängt werden. Laden Sie sie innerhalb einer Stunde herunter, indem Sie die E-Mail-Adresse bestätigen, die diese Nachricht erhalten hat. Ein Kundenportal-Konto ist nicht erforderlich.',
    downloadPreamble: 'Laden Sie die Anhänge innerhalb einer Stunde herunter (bestätigen Sie dazu die E-Mail-Adresse des Empfängers; kein Kundenportal-Konto erforderlich):',
  },
  es: {
    attachedFiles: 'Archivos adjuntos:',
    providerLimit: 'Algunos archivos no se pudieron adjuntar por los límites del proveedor de correo electrónico. Descárguelos en el plazo de una hora verificando la dirección de correo electrónico que recibió este mensaje. No necesita una cuenta del portal del cliente.',
    downloadPreamble: 'Descargue los archivos adjuntos en el plazo de una hora (verifique la dirección de correo electrónico del destinatario; no necesita una cuenta del portal del cliente):',
  },
  fr: {
    attachedFiles: 'Pièces jointes :',
    providerLimit: 'Certains fichiers n’ont pas pu être joints en raison des limites du fournisseur d’e-mail. Téléchargez-les dans l’heure en vérifiant l’adresse e-mail qui a reçu ce message. Aucun compte sur le portail client n’est nécessaire.',
    downloadPreamble: 'Téléchargez les pièces jointes dans l’heure (vérifiez l’adresse e-mail du destinataire ; aucun compte sur le portail client n’est nécessaire) :',
  },
  it: {
    attachedFiles: 'Allegati:',
    providerLimit: 'Non è stato possibile allegare alcuni file a causa dei limiti del provider email. Scaricali entro un’ora verificando l’indirizzo email che ha ricevuto questo messaggio. Non serve un account del portale clienti.',
    downloadPreamble: 'Scarica gli allegati entro un’ora (verifica l’indirizzo email del destinatario; non serve un account del portale clienti):',
  },
  nl: {
    attachedFiles: 'Bijlagen:',
    providerLimit: 'Sommige bestanden konden niet worden bijgevoegd vanwege de limieten van de e-mailprovider. Download ze binnen een uur door het e-mailadres te verifiëren dat dit bericht heeft ontvangen. U hebt geen account voor het klantenportaal nodig.',
    downloadPreamble: 'Download de bijlagen binnen een uur (verifieer het e-mailadres van de ontvanger; u hebt geen account voor het klantenportaal nodig):',
  },
  pl: {
    attachedFiles: 'Załączniki:',
    providerLimit: 'Niektórych plików nie udało się załączyć z powodu ograniczeń dostawcy poczty e-mail. Pobierz je w ciągu godziny, weryfikując adres e-mail, na który trafiła ta wiadomość. Konto w portalu klienta nie jest wymagane.',
    downloadPreamble: 'Pobierz załączniki w ciągu godziny (zweryfikuj adres e-mail odbiorcy; konto w portalu klienta nie jest wymagane):',
  },
  pt: {
    attachedFiles: 'Anexos:',
    providerLimit: 'Não foi possível anexar alguns arquivos devido aos limites do provedor de email. Baixe-os em até uma hora verificando o endereço de email que recebeu esta mensagem. Não é necessário ter uma conta no portal do cliente.',
    downloadPreamble: 'Baixe os anexos em até uma hora (verifique o endereço de email do destinatário; não é necessário ter uma conta no portal do cliente):',
  },
  sv: {
    attachedFiles: 'Bilagor:',
    providerLimit: 'Vissa filer kunde inte bifogas på grund av e-postleverantörens gränser. Ladda ner dem inom en timme genom att verifiera den e-postadress som tog emot det här meddelandet. Du behöver inget konto i kundportalen.',
    downloadPreamble: 'Ladda ner bilagorna inom en timme (verifiera mottagarens e-postadress; du behöver inget konto i kundportalen):',
  },
};

/** The attachment prose for a rendered message; English for `en` and the pseudo-locales. */
export function attachmentEmailProse(locale?: SupportedLocale | null): AttachmentEmailProse {
  if (!locale || locale === LOCALE_CONFIG.defaultLocale) return EN;
  return TRANSLATIONS[locale] ?? EN;
}
