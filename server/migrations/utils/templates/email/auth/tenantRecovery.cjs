/**
 * Source-of-truth: tenant-recovery email template.
 *
 * Auth templates manage their own full HTML (no shared emailLayout wrapper).
 * All languages use simple inline-style HTML. The structure is consistent
 * across languages with per-language translated text.
 */

const TEMPLATE_NAME = 'tenant-recovery';
const SUBTYPE_NAME = 'tenant-recovery';

/* eslint-disable max-len */

/* ------------------------------------------------------------------ */
/*  Per-language HTML and text templates                              */
/* ------------------------------------------------------------------ */
const LANGS = {
  en: {
    subject: '{{platformName}} - Your Login Links',
    html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="background-color:#8A4DEA;background: linear-gradient(135deg,#8A4DEA,#40CFF9); color: white; padding: 30px; text-align: center; margin: 0;">
            {{platformName}}
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Hello,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              You requested access to your client portal{{#if isMultiple}}s{{/if}}.
              {{#if isMultiple}}We found {{tenantCount}} organizations associated with your email address.{{else}}Here is your login link:{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Security Note:</strong> If you didn't request these login links, you can safely ignore this email. Your account remains secure.
              </p>
            </div>

            <p style="color: #6b7280; font-size: 14px; margin-top: 25px;">
              If you have any questions or need assistance, please contact your organization's support team.
            </p>
          </div>
          <div style="background-color: #f9fafb; padding: 30px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #6b7280; font-size: 12px; margin: 0;">\u00a9 {{currentYear}} {{platformName}}. All rights reserved.</p>
            <p style="color: #9ca3af; font-size: 11px; margin: 10px 0 0 0;">This is an automated message. Please do not reply to this email.</p>
          </div>
        </div>
      `,
    text: `{{platformName}} - Your Login Links

Hello,

You requested access to your client portal{{#if isMultiple}}s{{/if}}.
{{#if isMultiple}}We found {{tenantCount}} organizations associated with your email address.{{else}}Here is your login link:{{/if}}

Your Login Links:
{{tenantLinksText}}

Security Note: If you didn't request these login links, you can safely ignore this email. Your account remains secure.

If you have any questions or need assistance, please contact your organization's support team.

---
\u00a9 {{currentYear}} {{platformName}}. All rights reserved.
This is an automated message. Please do not reply to this email.`,
  },
  fr: {
    subject: '{{platformName}} - Vos liens de connexion',
    html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="background-color:#8A4DEA;background: linear-gradient(135deg,#8A4DEA,#40CFF9); color: white; padding: 30px; text-align: center; margin: 0;">
            {{platformName}}
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Bonjour,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              Vous avez demand\u00e9 l'acc\u00e8s \u00e0 votre portail client{{#if isMultiple}} pour plusieurs organisations{{/if}}.
              {{#if isMultiple}}Nous avons trouv\u00e9 {{tenantCount}} organisations associ\u00e9es \u00e0 votre adresse e-mail.{{else}}Voici votre lien de connexion :{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Note de s\u00e9curit\u00e9 :</strong> Si vous n'avez pas demand\u00e9 ces liens de connexion, vous pouvez ignorer cet e-mail en toute s\u00e9curit\u00e9. Votre compte reste s\u00e9curis\u00e9.
              </p>
            </div>

            <div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-top: 30px;">
              <p style="color: #6b7280; font-size: 14px; margin-bottom: 10px;">
                Si vous avez des questions ou besoin d'assistance, veuillez contacter l'\u00e9quipe d'assistance de votre organisation.
              </p>
            </div>
          </div>

          <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">
              \u00a9 {{currentYear}} {{platformName}}. Tous droits r\u00e9serv\u00e9s.
            </p>
            <p style="color: #9ca3af; font-size: 11px; margin: 5px 0;">
              Ceci est un message automatis\u00e9. Veuillez ne pas r\u00e9pondre \u00e0 cet e-mail.
            </p>
          </div>
        </div>
      `,
    text: `{{platformName}} - Vos liens de connexion

Bonjour,

Vous avez demand\u00e9 l'acc\u00e8s \u00e0 votre portail client{{#if isMultiple}} pour plusieurs organisations{{/if}}.
{{#if isMultiple}}Nous avons trouv\u00e9 {{tenantCount}} organisations associ\u00e9es \u00e0 votre adresse e-mail.{{else}}Voici votre lien de connexion :{{/if}}

Vos liens de connexion :
{{tenantLinksText}}

Note de s\u00e9curit\u00e9 : Si vous n'avez pas demand\u00e9 ces liens de connexion, vous pouvez ignorer cet e-mail en toute s\u00e9curit\u00e9.

Si vous avez des questions ou besoin d'assistance, veuillez contacter l'\u00e9quipe d'assistance de votre organisation.

---
\u00a9 {{currentYear}} {{platformName}}. Tous droits r\u00e9serv\u00e9s.
Ceci est un message automatis\u00e9. Veuillez ne pas r\u00e9pondre \u00e0 cet e-mail.`,
  },
  es: {
    subject: '{{platformName}} - Sus enlaces de inicio de sesi\u00f3n',
    html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="background-color:#8A4DEA;background: linear-gradient(135deg,#8A4DEA,#40CFF9); color: white; padding: 30px; text-align: center; margin: 0;">
            {{platformName}}
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Hola,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              Solicit\u00f3 acceso a su portal de cliente{{#if isMultiple}} para varias organizaciones{{/if}}.
              {{#if isMultiple}}Encontramos {{tenantCount}} organizaciones asociadas con su direcci\u00f3n de correo electr\u00f3nico.{{else}}Aqu\u00ed tiene su enlace de inicio de sesi\u00f3n:{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Nota de seguridad:</strong> Si no solicit\u00f3 estos enlaces de inicio de sesi\u00f3n, puede ignorar este correo de forma segura. Su cuenta permanece segura.
              </p>
            </div>

            <div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-top: 30px;">
              <p style="color: #6b7280; font-size: 14px; margin-bottom: 10px;">
                Si tiene preguntas o necesita asistencia, contacte al equipo de soporte de su organizaci\u00f3n.
              </p>
            </div>
          </div>

          <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">
              \u00a9 {{currentYear}} {{platformName}}. Todos los derechos reservados.
            </p>
            <p style="color: #9ca3af; font-size: 11px; margin: 5px 0;">
              Este es un mensaje autom\u00e1tico. No responda a este correo.
            </p>
          </div>
        </div>
      `,
    text: `{{platformName}} - Sus enlaces de inicio de sesi\u00f3n

Hola,

Solicit\u00f3 acceso a su portal de cliente{{#if isMultiple}} para varias organizaciones{{/if}}.
{{#if isMultiple}}Encontramos {{tenantCount}} organizaciones asociadas con su direcci\u00f3n de correo electr\u00f3nico.{{else}}Aqu\u00ed tiene su enlace de inicio de sesi\u00f3n:{{/if}}

Sus enlaces de inicio de sesi\u00f3n:
{{tenantLinksText}}

Nota de seguridad: Si no solicit\u00f3 estos enlaces de inicio de sesi\u00f3n, puede ignorar este correo de forma segura.

Si tiene preguntas o necesita asistencia, contacte al equipo de soporte de su organizaci\u00f3n.

---
\u00a9 {{currentYear}} {{platformName}}. Todos los derechos reservados.
Este es un mensaje autom\u00e1tico. No responda a este correo.`,
  },
  de: {
    subject: '{{platformName}} - Ihre Anmeldelinks',
    html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="background-color:#8A4DEA;background: linear-gradient(135deg,#8A4DEA,#40CFF9); color: white; padding: 30px; text-align: center; margin: 0;">
            {{platformName}}
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Hallo,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              Sie haben Zugang zu Ihrem Kundenportal{{#if isMultiple}} f\u00fcr mehrere Organisationen{{/if}} angefordert.
              {{#if isMultiple}}Wir haben {{tenantCount}} Organisationen gefunden, die mit Ihrer E-Mail-Adresse verkn\u00fcpft sind.{{else}}Hier ist Ihr Anmeldelink:{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Sicherheitshinweis:</strong> Wenn Sie diese Anmeldelinks nicht angefordert haben, k\u00f6nnen Sie diese E-Mail sicher ignorieren. Ihr Konto bleibt sicher.
              </p>
            </div>

            <div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-top: 30px;">
              <p style="color: #6b7280; font-size: 14px; margin-bottom: 10px;">
                Bei Fragen oder f\u00fcr Unterst\u00fctzung wenden Sie sich bitte an das Support-Team Ihrer Organisation.
              </p>
            </div>
          </div>

          <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">
              \u00a9 {{currentYear}} {{platformName}}. Alle Rechte vorbehalten.
            </p>
            <p style="color: #9ca3af; font-size: 11px; margin: 5px 0;">
              Dies ist eine automatisierte Nachricht. Bitte antworten Sie nicht auf diese E-Mail.
            </p>
          </div>
        </div>
      `,
    text: `{{platformName}} - Ihre Anmeldelinks

Hallo,

Sie haben Zugang zu Ihrem Kundenportal{{#if isMultiple}} f\u00fcr mehrere Organisationen{{/if}} angefordert.
{{#if isMultiple}}Wir haben {{tenantCount}} Organisationen gefunden, die mit Ihrer E-Mail-Adresse verkn\u00fcpft sind.{{else}}Hier ist Ihr Anmeldelink:{{/if}}

Ihre Anmeldelinks:
{{tenantLinksText}}

Sicherheitshinweis: Wenn Sie diese Anmeldelinks nicht angefordert haben, k\u00f6nnen Sie diese E-Mail sicher ignorieren.

Bei Fragen oder f\u00fcr Unterst\u00fctzung wenden Sie sich bitte an das Support-Team Ihrer Organisation.

---
\u00a9 {{currentYear}} {{platformName}}. Alle Rechte vorbehalten.
Dies ist eine automatisierte Nachricht. Bitte antworten Sie nicht auf diese E-Mail.`,
  },
  nl: {
    subject: '{{platformName}} - Uw inloglinks',
    html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="background-color:#8A4DEA;background: linear-gradient(135deg,#8A4DEA,#40CFF9); color: white; padding: 30px; text-align: center; margin: 0;">
            {{platformName}}
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Hallo,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              U heeft toegang aangevraagd tot uw klantenportaal{{#if isMultiple}} voor meerdere organisaties{{/if}}.
              {{#if isMultiple}}We hebben {{tenantCount}} organisaties gevonden die gekoppeld zijn aan uw e-mailadres.{{else}}Hier is uw inloglink:{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Beveiligingsopmerking:</strong> Als u deze inloglinks niet heeft aangevraagd, kunt u deze e-mail veilig negeren. Uw account blijft beveiligd.
              </p>
            </div>

            <div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-top: 30px;">
              <p style="color: #6b7280; font-size: 14px; margin-bottom: 10px;">
                Als u vragen heeft of hulp nodig heeft, neem dan contact op met het ondersteuningsteam van uw organisatie.
              </p>
            </div>
          </div>

          <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">
              \u00a9 {{currentYear}} {{platformName}}. Alle rechten voorbehouden.
            </p>
            <p style="color: #9ca3af; font-size: 11px; margin: 5px 0;">
              Dit is een geautomatiseerd bericht. Reageer alstublieft niet op deze e-mail.
            </p>
          </div>
        </div>
      `,
    text: `{{platformName}} - Uw inloglinks

Hallo,

U heeft toegang aangevraagd tot uw klantenportaal{{#if isMultiple}} voor meerdere organisaties{{/if}}.
{{#if isMultiple}}We hebben {{tenantCount}} organisaties gevonden die gekoppeld zijn aan uw e-mailadres.{{else}}Hier is uw inloglink:{{/if}}

Uw inloglinks:
{{tenantLinksText}}

Beveiligingsopmerking: Als u deze inloglinks niet heeft aangevraagd, kunt u deze e-mail veilig negeren.

Als u vragen heeft of hulp nodig heeft, neem dan contact op met het ondersteuningsteam van uw organisatie.

---
\u00a9 {{currentYear}} {{platformName}}. Alle rechten voorbehouden.
Dit is een geautomatiseerd bericht. Reageer alstublieft niet op deze e-mail.`,
  },
  it: {
    subject: '{{platformName}} - I tuoi link di accesso',
    html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="background-color:#8A4DEA;background: linear-gradient(135deg,#8A4DEA,#40CFF9); color: white; padding: 30px; text-align: center; margin: 0;">
            {{platformName}}
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Ciao,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              Hai richiesto l'accesso al portale clienti{{#if isMultiple}} di pi\u00f9 organizzazioni{{/if}}.
              {{#if isMultiple}}Abbiamo trovato {{tenantCount}} organizzazioni associate al tuo indirizzo email.{{else}}Ecco il tuo link di accesso:{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Nota di sicurezza:</strong> Se non hai richiesto questi link di accesso, puoi ignorare questa email in tutta sicurezza. Il tuo account rimane protetto.
              </p>
            </div>

            <div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-top: 30px;">
              <p style="color: #6b7280; font-size: 14px; margin-bottom: 10px;">
                Se hai domande o hai bisogno di assistenza, contatta il team di supporto della tua organizzazione.
              </p>
            </div>
          </div>

          <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">
              \u00a9 {{currentYear}} {{platformName}}. Tutti i diritti riservati.
            </p>
            <p style="color: #9ca3af; font-size: 11px; margin: 5px 0;">
              Questo \u00e8 un messaggio automatico. Non rispondere a questa email.
            </p>
          </div>
        </div>
      `,
    text: `{{platformName}} - I tuoi link di accesso

Ciao,

Hai richiesto l'accesso al portale clienti{{#if isMultiple}} di pi\u00f9 organizzazioni{{/if}}.
{{#if isMultiple}}Abbiamo trovato {{tenantCount}} organizzazioni associate al tuo indirizzo email.{{else}}Ecco il tuo link di accesso:{{/if}}

I tuoi link di accesso:
{{tenantLinksText}}

Nota di sicurezza: Se non hai richiesto questi link di accesso, puoi ignorare questa email in tutta sicurezza.

Se hai domande o hai bisogno di assistenza, contatta il team di supporto della tua organizzazione.

---
\u00a9 {{currentYear}} {{platformName}}. Tutti i diritti riservati.
Questo \u00e8 un messaggio automatico. Non rispondere a questa email.`,
  },
  pl: {
    subject: '{{platformName}} - Twoje linki do logowania',
    html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="background-color:#8A4DEA;background: linear-gradient(135deg,#8A4DEA,#40CFF9); color: white; padding: 30px; text-align: center; margin: 0;">
            {{platformName}}
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Cze\u015b\u0107,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              Poprosi\u0142e\u015b(a\u015b) o dost\u0119p do portalu klienta{{#if isMultiple}} dla wielu organizacji{{/if}}.
              {{#if isMultiple}}Znale\u017ali\u015bmy {{tenantCount}} organizacji powi\u0105zanych z Twoim adresem e-mail.{{else}}Oto Tw\u00f3j link do logowania:{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Uwaga dotycz\u0105ca bezpiecze\u0144stwa:</strong> Je\u015bli nie prosi\u0142e\u015b(a\u015b) o te linki do logowania, mo\u017cesz bezpiecznie zignorowa\u0107 t\u0119 wiadomo\u015b\u0107. Twoje konto pozostaje bezpieczne.
              </p>
            </div>

            <div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-top: 30px;">
              <p style="color: #6b7280; font-size: 14px; margin-bottom: 10px;">
                Je\u015bli masz pytania lub potrzebujesz pomocy, skontaktuj si\u0119 z zespo\u0142em wsparcia swojej organizacji.
              </p>
            </div>
          </div>

          <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">
              \u00a9 {{currentYear}} {{platformName}}. Wszelkie prawa zastrze\u017cone.
            </p>
            <p style="color: #9ca3af; font-size: 11px; margin: 5px 0;">
              To automatyczna wiadomo\u015b\u0107. Nie odpowiadaj na ten e-mail.
            </p>
          </div>
        </div>
      `,
    text: `{{platformName}} - Twoje linki do logowania

Cze\u015b\u0107,

Poprosi\u0142e\u015b(a\u015b) o dost\u0119p do portalu klienta{{#if isMultiple}} dla wielu organizacji{{/if}}.
{{#if isMultiple}}Znale\u017ali\u015bmy {{tenantCount}} organizacji powi\u0105zanych z Twoim adresem e-mail.{{else}}Oto Tw\u00f3j link do logowania:{{/if}}

Twoje linki do logowania:
{{tenantLinksText}}

Uwaga dotycz\u0105ca bezpiecze\u0144stwa: Je\u015bli nie prosi\u0142e\u015b(a\u015b) o te linki do logowania, mo\u017cesz bezpiecznie zignorowa\u0107 t\u0119 wiadomo\u015b\u0107.

Je\u015bli masz pytania lub potrzebujesz pomocy, skontaktuj si\u0119 z zespo\u0142em wsparcia swojej organizacji.

---
\u00a9 {{currentYear}} {{platformName}}. Wszelkie prawa zastrze\u017cone.
To automatyczna wiadomo\u015b\u0107. Nie odpowiadaj na ten e-mail.`,
  },
};
LANGS.pt = {
  subject: '{{platformName}} - Seus links de login',
  html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; background-color: #ffffff;">
          <div style="background-color:#8A4DEA;background: linear-gradient(135deg, #8A4DEA, #40CFF9); padding: 30px; text-align: center;">
            <h1 style="color: white; margin: 0; font-size: 28px; font-weight: 600;">{{platformName}}</h1>
          </div>
          <h2 style="color: #111827; font-size: 24px; margin: 30px 30px 0;">
            Seus links de login
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Olá,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              Você solicitou acesso ao portal{{#if isMultiple}}s{{/if}} do cliente.
              {{#if isMultiple}}Encontramos {{tenantCount}} organizações associadas ao seu endereço de email.{{else}}Aqui está seu link de login:{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Observação de segurança:</strong> Se você não solicitou estes links de login, pode ignorar este email com segurança. Sua conta permanece protegida.
              </p>
            </div>

            <div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-top: 30px;">
              <p style="color: #6b7280; font-size: 14px; margin-bottom: 10px;">
                Se tiver dúvidas ou precisar de ajuda, entre em contato com a equipe de suporte da sua organização.
              </p>
            </div>
          </div>

          <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">
              © {{currentYear}} {{platformName}}. Todos os direitos reservados.
            </p>
            <p style="color: #9ca3af; font-size: 11px; margin: 5px 0;">
              Esta é uma mensagem automática. Não responda a este email.
            </p>
          </div>
        </div>
      `,
  text: `{{platformName}} - Seus links de login

Olá,

Você solicitou acesso ao portal{{#if isMultiple}}s{{/if}} do cliente.
{{#if isMultiple}}Encontramos {{tenantCount}} organizações associadas ao seu endereço de email.{{else}}Aqui está seu link de login:{{/if}}

Seus links de login:
{{tenantLinksText}}

Observação de segurança: Se você não solicitou estes links de login, pode ignorar este email com segurança. Sua conta permanece protegida.

Se tiver dúvidas ou precisar de ajuda, entre em contato com a equipe de suporte da sua organização.

---
© {{currentYear}} {{platformName}}. Todos os direitos reservados.
Esta é uma mensagem automática. Não responda a este email.`,
};

LANGS.af = {
  subject: '{{platformName}} - U aanmeldskakels',
  html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; background-color: #ffffff;">
          <div style="background-color:#8A4DEA;background: linear-gradient(135deg, #8A4DEA, #40CFF9); padding: 30px; text-align: center;">
            <h1 style="color: white; margin: 0; font-size: 28px; font-weight: 600;">{{platformName}}</h1>
          </div>
          <h2 style="color: #111827; font-size: 24px; margin: 30px 30px 0;">
            U aanmeldskakels
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Hallo,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              U het toegang tot {{#if isMultiple}}meer as {{/if}}een kliënteportaal aangevra.
              {{#if isMultiple}}Ons het {{tenantCount}} organisasies gevind wat aan u e-posadres gekoppel is.{{else}}Hier is u aanmeldskakel:{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Sekuriteitsnota:</strong> As u nie hierdie aanmeldskakels aangevra het nie, kan u hierdie e-posboodskap gerus ignoreer. U rekening bly veilig.
              </p>
            </div>

            <div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-top: 30px;">
              <p style="color: #6b7280; font-size: 14px; margin-bottom: 10px;">
                Kontak u organisasie se ondersteuningspan as u vrae het of hulp nodig het.
              </p>
            </div>
          </div>

          <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">
              © {{currentYear}} {{platformName}}. Alle regte voorbehou.
            </p>
            <p style="color: #9ca3af; font-size: 11px; margin: 5px 0;">
              Dit is ’n outomatiese boodskap. Moet asseblief nie op hierdie e-posboodskap antwoord nie.
            </p>
          </div>
        </div>
      `,
  text: `{{platformName}} - U aanmeldskakels

Hallo,

U het toegang tot {{#if isMultiple}}meer as {{/if}}een kliënteportaal aangevra.
{{#if isMultiple}}Ons het {{tenantCount}} organisasies gevind wat aan u e-posadres gekoppel is.{{else}}Hier is u aanmeldskakel:{{/if}}

U aanmeldskakels:
{{tenantLinksText}}

Sekuriteitsnota: As u nie hierdie aanmeldskakels aangevra het nie, kan u hierdie e-posboodskap gerus ignoreer. U rekening bly veilig.

Kontak u organisasie se ondersteuningspan as u vrae het of hulp nodig het.

---
© {{currentYear}} {{platformName}}. Alle regte voorbehou.
Dit is ’n outomatiese boodskap. Moet asseblief nie op hierdie e-posboodskap antwoord nie.`,
};

LANGS.sv = {
  subject: '{{platformName}} – Dina inloggningslänkar',
  html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; background-color: #ffffff;">
          <div style="background: linear-gradient(135deg, #8A4DEA, #40CFF9); padding: 30px; text-align: center;">
            <h1 style="color: white; margin: 0; font-size: 28px; font-weight: 600;">{{platformName}}</h1>
          </div>
          <h2 style="color: #111827; font-size: 24px; margin: 30px 30px 0;">
            Dina inloggningslänkar
          </h2>
          <div style="padding: 40px 30px;">
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">Hej,</p>
            <p style="color: #111827; font-size: 16px; margin-bottom: 20px;">
              Du har begärt kundportalåtkomst{{#if isMultiple}} för flera organisationer{{/if}}.
              {{#if isMultiple}}Vi hittade {{tenantCount}} organisationer kopplade till din e-postadress.{{else}}Här är din inloggningslänk:{{/if}}
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; margin: 25px 0;">
              {{tenantLinksHtml}}
            </table>

            <div style="background-color: #f3f4f6; border-radius: 6px; padding: 20px; margin: 25px 0;">
              <p style="color: #4b5563; font-size: 14px; margin: 0;">
                <strong>Säkerhetsinformation:</strong> Om du inte har begärt de här inloggningslänkarna kan du lugnt ignorera det här e-postmeddelandet. Ditt konto är fortfarande skyddat.
              </p>
            </div>

            <div style="border-top: 1px solid #e5e7eb; padding-top: 20px; margin-top: 30px;">
              <p style="color: #6b7280; font-size: 14px; margin-bottom: 10px;">
                Kontakta din organisations supportteam om du har frågor eller behöver hjälp.
              </p>
            </div>
          </div>

          <div style="background-color: #f9fafb; padding: 20px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">
              © {{currentYear}} {{platformName}}. Alla rättigheter förbehållna.
            </p>
            <p style="color: #9ca3af; font-size: 11px; margin: 5px 0;">
              Det här är ett automatiskt meddelande. Svara inte på det här e-postmeddelandet.
            </p>
          </div>
        </div>
      `,
  text: `{{platformName}} – Dina inloggningslänkar

Hej,

Du har begärt kundportalåtkomst{{#if isMultiple}} för flera organisationer{{/if}}.
{{#if isMultiple}}Vi hittade {{tenantCount}} organisationer kopplade till din e-postadress.{{else}}Här är din inloggningslänk:{{/if}}

Dina inloggningslänkar:
{{tenantLinksText}}

Säkerhetsinformation: Om du inte har begärt de här inloggningslänkarna kan du lugnt ignorera det här e-postmeddelandet. Ditt konto är fortfarande skyddat.

Kontakta din organisations supportteam om du har frågor eller behöver hjälp.

---
© {{currentYear}} {{platformName}}. Alla rättigheter förbehållna.
Det här är ett automatiskt meddelande. Svara inte på det här e-postmeddelandet.`,
};

/* eslint-enable max-len */

function getTemplate() {
  return {
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    translations: Object.entries(LANGS).map(([lang, data]) => ({
      language: lang,
      subject: data.subject,
      htmlContent: data.html,
      textContent: data.text,
    })),
  };
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, getTemplate };
