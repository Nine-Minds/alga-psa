/**
 * Source of truth: accounting sync internal notification templates.
 *
 *  - `accounting-sync-new-exceptions`: new sync exceptions filed for a provider & organisation.
 *  - `accounting-sync-connection-expired`: provider connection failed authentication and sync paused.
 *  - `accounting-sync-token-expiring`: provider refresh token approaching expiry threshold.
 *
 * Variables: {{providerName}}, {{organisation}}, {{count}}, {{daysLeft}}, {{thresholdDays}}, {{detail}}.
 */
const TEMPLATES = [
  {
    templateName: 'accounting-sync-new-exceptions',
    subtypeName: 'system-announcement',
    translations: {
      en: {
        title: '{{count}} new {{providerName}} sync exception(s)',
        message: 'The latest {{providerName}} sync cycle for {{organisation}} filed {{count}} new exception(s). Open User Activities to review.',
      },
      fr: {
        title: '{{count}} nouvelle(s) exception(s) de synchronisation {{providerName}}',
        message: 'Le dernier cycle de synchronisation {{providerName}} pour {{organisation}} a signalé {{count}} nouvelle(s) exception(s). Ouvrez Activités utilisateur pour les examiner.',
      },
      es: {
        title: '{{count}} nueva(s) excepción(es) de sincronización de {{providerName}}',
        message: 'El último ciclo de sincronización de {{providerName}} para {{organisation}} registró {{count}} nueva(s) excepción(es). Abra Actividades de usuario para revisarlas.',
      },
      de: {
        title: '{{count}} neue {{providerName}}-Synchronisierungsausnahme(n)',
        message: 'Der letzte {{providerName}}-Synchronisierungszyklus für {{organisation}} hat {{count}} neue Ausnahme(n) gemeldet. Öffnen Sie Benutzeraktivitäten zur Prüfung.',
      },
      nl: {
        title: '{{count}} nieuwe synchronisatie-uitzondering(en) voor {{providerName}}',
        message: 'De laatste {{providerName}}-synchronisatiecyclus voor {{organisation}} heeft {{count}} nieuwe uitzondering(en) gemeld. Open Gebruikersactiviteiten om deze te bekijken.',
      },
      it: {
        title: '{{count}} nuova/e eccezione/i di sincronizzazione {{providerName}}',
        message: 'L\'ultimo ciclo di sincronizzazione {{providerName}} per {{organisation}} ha registrato {{count}} nuova/e eccezione/i. Apri Attività utente per esaminarle.',
      },
      pl: {
        title: '{{count}} nowych wyjątków synchronizacji {{providerName}}',
        message: 'Ostatni cykl synchronizacji {{providerName}} dla {{organisation}} zgłosił {{count}} nowych wyjątków. Otwórz Aktywności użytkownika, aby je przejrzeć.',
      },
      pt: {
        title: '{{count}} nova(s) exceção(ões) de sincronização do {{providerName}}',
        message: 'O último ciclo de sincronização do {{providerName}} para {{organisation}} registrou {{count}} nova(s) exceção(ões). Abra Atividades do usuário para revisar.',
      },
      sv: {
        title: '{{count}} nya synkroniseringsundantag för {{providerName}}',
        message: 'Den senaste synkroniseringen med {{providerName}} för {{organisation}} skapade {{count}} nya undantag. Öppna Användaraktiviteter för att granska.',
      },
      af: {
        title: '{{count}} nuwe {{providerName}}-sinkronisasie-uitsondering(s)',
        message: 'Die jongste {{providerName}}-sinkronisasiesiklus vir {{organisation}} het {{count}} nuwe uitsondering(s) aangeteken. Maak Gebruikersaktiwiteite oop om dit te hersien.',
      },
      xx: {
        title: '⟦{{count}} ƞḗẇ {{providerName}} şẏƞƈ ḗẋƈḗƥŧīȯƞ(ş)⟧',
        message: '⟦Ŧħḗ ŀȧŧḗşŧ {{providerName}} şẏƞƈ ƈẏƈŀḗ ƒȯř {{organisation}} ƒīŀḗḓ {{count}} ƞḗẇ ḗẋƈḗƥŧīȯƞ(ş). Ǿƥḗƞ Ŭşḗř Ȧƈŧīṽīŧīḗş ŧȯ řḗṽīḗẇ.⟧',
      },
      yy: {
        title: '〖{{count}} ƞḗẇ {{providerName}} şẏƞƈ ḗẋƈḗƥŧīȯƞ(ş) ············〗',
        message: '〖Ŧħḗ ŀȧŧḗşŧ {{providerName}} şẏƞƈ ƈẏƈŀḗ ƒȯř {{organisation}} ƒīŀḗḓ {{count}} ƞḗẇ ḗẋƈḗƥŧīȯƞ(ş). Ǿƥḗƞ Ŭşḗř Ȧƈŧīṽīŧīḗş ŧȯ řḗṽīḗẇ. ··························〗',
      },
    },
  },
  {
    templateName: 'accounting-sync-connection-expired',
    subtypeName: 'system-announcement',
    translations: {
      en: {
        title: '{{providerName}} connection needs attention',
        message: 'The {{providerName}} connection for {{organisation}} failed authentication and sync is paused: {{detail}}. Reconnect from Settings → Integrations → Accounting.',
      },
      fr: {
        title: 'La connexion {{providerName}} nécessite votre attention',
        message: 'L\'authentification de la connexion {{providerName}} pour {{organisation}} a échoué et la synchronisation est en pause : {{detail}}. Reconnectez-la dans Paramètres → Intégrations → Comptabilité.',
      },
      es: {
        title: 'La conexión de {{providerName}} requiere atención',
        message: 'La conexión de {{providerName}} para {{organisation}} falló la autenticación y la sincronización está en pausa: {{detail}}. Vuelva a conectarla en Configuración → Integraciones → Contabilidad.',
      },
      de: {
        title: '{{providerName}}-Verbindung erfordert Aufmerksamkeit',
        message: 'Die Authentifizierung der {{providerName}}-Verbindung für {{organisation}} ist fehlgeschlagen und die Synchronisierung wurde pausiert: {{detail}}. Verbinden Sie sie unter Einstellungen → Integrationen → Buchhaltung neu.',
      },
      nl: {
        title: '{{providerName}}-verbinding vereist aandacht',
        message: 'De authenticatie van de {{providerName}}-verbinding voor {{organisation}} is mislukt en synchronisatie is gepauzeerd: {{detail}}. Verbind opnieuw via Instellingen → Integraties → Boekhouding.',
      },
      it: {
        title: 'La connessione {{providerName}} richiede attenzione',
        message: 'La connessione {{providerName}} per {{organisation}} non ha superato l\'autenticazione e la sincronizzazione è in pausa: {{detail}}. Riconnetti da Impostazioni → Integrazioni → Contabilità.',
      },
      pl: {
        title: 'Połączenie {{providerName}} wymaga uwagi',
        message: 'Uwierzytelnianie połączenia {{providerName}} dla {{organisation}} nie powiodło się i synchronizacja została wstrzymana: {{detail}}. Połącz ponownie w Ustawienia → Integracje → Księgowość.',
      },
      pt: {
        title: 'A conexão com {{providerName}} precisa de atenção',
        message: 'A autenticação da conexão {{providerName}} para {{organisation}} falhou e a sincronização foi pausada: {{detail}}. Reconecte em Configurações → Integrações → Contabilidade.',
      },
      sv: {
        title: '{{providerName}}-anslutningen kräver åtgärd',
        message: 'Autentiseringen för {{providerName}}-anslutningen för {{organisation}} misslyckades och synkroniseringen är pausad: {{detail}}. Återanslut under Inställningar → Integrationer → Bokföring.',
      },
      af: {
        title: '{{providerName}}-verbinding benodig aandag',
        message: 'Verifikasie vir die {{providerName}}-verbinding vir {{organisation}} het misluk en sinkronisasie is onderbreek: {{detail}}. Koppel weer vanaf Instellings → Integrasies → Rekeningkunde.',
      },
      xx: {
        title: '⟦{{providerName}} ƈȯƞƞḗƈŧīȯƞ ƞḗḗḓş ȧŧŧḗƞŧīȯƞ⟧',
        message: '⟦Ŧħḗ {{providerName}} ƈȯƞƞḗƈŧīȯƞ ƒȯř {{organisation}} ƒȧīŀḗḓ ȧŭŧħḗƞŧīƈȧŧīȯƞ ȧƞḓ şẏƞƈ īş ƥȧŭşḗḓ: {{detail}}. Řḗƈȯƞƞḗƈŧ ƒřȯḿ Şḗŧŧīƞɠş → Īƞŧḗɠřȧŧīȯƞş → Ȧƈƈȯŭƞŧīƞɠ.⟧',
      },
      yy: {
        title: '〖{{providerName}} ƈȯƞƞḗƈŧīȯƞ ƞḗḗḓş ȧŧŧḗƞŧīȯƞ ············〗',
        message: '〖Ŧħḗ {{providerName}} ƈȯƞƞḗƈŧīȯƞ ƒȯř {{organisation}} ƒȧīŀḗḓ ȧŭŧħḗƞŧīƈȧŧīȯƞ ȧƞḓ şẏƞƈ īş ƥȧŭşḗḓ: {{detail}}. Řḗƈȯƞƞḗƈŧ ƒřȯḿ Şḗŧŧīƞɠş → Īƞŧḗɠřȧŧīȯƞş → Ȧƈƈȯŭƞŧīƞɠ. ··························〗',
      },
    },
  },
  {
    templateName: 'accounting-sync-token-expiring',
    subtypeName: 'system-announcement',
    translations: {
      en: {
        title: '{{providerName}} connection expires in {{daysLeft}} day(s)',
        message: 'The {{providerName}} connection for {{organisation}} will stop working in about {{daysLeft}} day(s) unless reconnected (threshold: {{thresholdDays}}d). Reconnect from Settings → Integrations → Accounting.',
      },
      fr: {
        title: 'La connexion {{providerName}} expire dans {{daysLeft}} jour(s)',
        message: 'La connexion {{providerName}} pour {{organisation}} cessera de fonctionner dans environ {{daysLeft}} jour(s) sans reconnexion (seuil : {{thresholdDays}} j). Reconnectez-la dans Paramètres → Intégrations → Comptabilité.',
      },
      es: {
        title: 'La conexión de {{providerName}} vence en {{daysLeft}} día(s)',
        message: 'La conexión de {{providerName}} para {{organisation}} dejará de funcionar en aproximadamente {{daysLeft}} día(s) a menos que se vuelva a conectar (umbral: {{thresholdDays}} d). Vuelva a conectarla en Configuración → Integraciones → Contabilidad.',
      },
      de: {
        title: '{{providerName}}-Verbindung läuft in {{daysLeft}} Tag(en) ab',
        message: 'Die {{providerName}}-Verbindung für {{organisation}} funktioniert in etwa {{daysLeft}} Tag(en) nicht mehr, sofern sie nicht neu verbunden wird (Schwellenwert: {{thresholdDays}} T). Verbinden Sie sie unter Einstellungen → Integrationen → Buchhaltung neu.',
      },
      nl: {
        title: '{{providerName}}-verbinding verloopt over {{daysLeft}} dag(en)',
        message: 'De {{providerName}}-verbinding voor {{organisation}} stopt over ongeveer {{daysLeft}} dag(en) tenzij deze opnieuw wordt verbonden (drempel: {{thresholdDays}} d). Verbind opnieuw via Instellingen → Integraties → Boekhouding.',
      },
      it: {
        title: 'La connessione {{providerName}} scade tra {{daysLeft}} giorno/i',
        message: 'La connessione {{providerName}} per {{organisation}} smetterà di funzionare tra circa {{daysLeft}} giorno/i se non viene riconnessa (soglia: {{thresholdDays}} g). Riconnetti da Impostazioni → Integrazioni → Contabilità.',
      },
      pl: {
        title: 'Połączenie {{providerName}} wygasa za {{daysLeft}} dni',
        message: 'Połączenie {{providerName}} dla {{organisation}} przestanie działać za około {{daysLeft}} dni, jeśli nie zostanie ponownie połączone (próg: {{thresholdDays}} d). Połącz ponownie w Ustawienia → Integracje → Księgowość.',
      },
      pt: {
        title: 'A conexão com {{providerName}} expira em {{daysLeft}} dia(s)',
        message: 'A conexão com {{providerName}} para {{organisation}} deixará de funcionar em cerca de {{daysLeft}} dia(s) se não for reconectada (limite: {{thresholdDays}} d). Reconecte em Configurações → Integrações → Contabilidade.',
      },
      sv: {
        title: '{{providerName}}-anslutningen löper ut om {{daysLeft}} dag(ar)',
        message: '{{providerName}}-anslutningen för {{organisation}} slutar fungera om ungefär {{daysLeft}} dag(ar) om den inte återansluts (tröskel: {{thresholdDays}} d). Återanslut under Inställningar → Integrationer → Bokföring.',
      },
      af: {
        title: '{{providerName}}-verbinding verval oor {{daysLeft}} dag/dae',
        message: 'Die {{providerName}}-verbinding vir {{organisation}} sal oor ongeveer {{daysLeft}} dag/dae ophou werk tensy dit weer gekoppel word (drempel: {{thresholdDays}} d). Koppel weer vanaf Instellings → Integrasies → Rekeningkunde.',
      },
      xx: {
        title: '⟦{{providerName}} ƈȯƞƞḗƈŧīȯƞ ḗẋƥīřḗş īƞ {{daysLeft}} ḓȧẏ(ş)⟧',
        message: '⟦Ŧħḗ {{providerName}} ƈȯƞƞḗƈŧīȯƞ ƒȯř {{organisation}} ẇīŀŀ şŧȯƥ ẇȯřķīƞɠ īƞ ȧƀȯŭŧ {{daysLeft}} ḓȧẏ(ş) ŭƞŀḗşş řḗƈȯƞƞḗƈŧḗḓ (ŧħřḗşħȯŀḓ: {{thresholdDays}}ḓ). Řḗƈȯƞƞḗƈŧ ƒřȯḿ Şḗŧŧīƞɠş → Īƞŧḗɠřȧŧīȯƞş → Ȧƈƈȯŭƞŧīƞɠ.⟧',
      },
      yy: {
        title: '〖{{providerName}} ƈȯƞƞḗƈŧīȯƞ ḗẋƥīřḗş īƞ {{daysLeft}} ḓȧẏ(ş) ············〗',
        message: '〖Ŧħḗ {{providerName}} ƈȯƞƞḗƈŧīȯƞ ƒȯř {{organisation}} ẇīŀŀ şŧȯƥ ẇȯřķīƞɠ īƞ ȧƀȯŭŧ {{daysLeft}} ḓȧẏ(ş) ŭƞŀḗşş řḗƈȯƞƞḗƈŧḗḓ (ŧħřḗşħȯŀḓ: {{thresholdDays}}ḓ). Řḗƈȯƞƞḗƈŧ ƒřȯḿ Şḗŧŧīƞɠş → Īƞŧḗɠřȧŧīȯƞş → Ȧƈƈȯŭƞŧīƞɠ. ··························〗',
      },
    },
  },
];

module.exports = { TEMPLATES };
