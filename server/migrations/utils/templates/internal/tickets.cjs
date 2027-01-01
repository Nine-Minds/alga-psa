/**
 * Source of truth for all ticket-related internal notification templates.
 *
 * Each entry has:
 *   - templateName:  unique template identifier
 *   - subtypeName:   the internal_notification_subtypes.name this template belongs to
 *   - translations:  object keyed by language code with { title, message }
 *
 * NOTE: Some template names differ from their subtype names (e.g. client-facing
 * variants like 'ticket-created-client' map to subtype 'ticket-created').
 *
 * Used by migrations and seeds via upsertInternalTemplates().
 */

const TEMPLATES = [
  // ── ticket-assigned ──────────────────────────────────────────────────
  {
    templateName: 'ticket-assigned',
    subtypeName: 'ticket-assigned',
    translations: {
      en: { title: 'Ticket Assigned', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}}) has been assigned to you by {{performedByName}}' },
      fr: { title: 'Ticket assign\u00e9', message: 'Le ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}}) vous a \u00e9t\u00e9 assign\u00e9 par {{performedByName}}' },
      es: { title: 'Ticket asignado', message: 'El ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}}) le ha sido asignado por {{performedByName}}' },
      de: { title: 'Ticket zugewiesen', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}}) wurde Ihnen von {{performedByName}} zugewiesen' },
      nl: { title: 'Ticket toegewezen', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}}) is aan u toegewezen door {{performedByName}}' },
      it: { title: 'Ticket assegnato', message: 'Il ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}}) le \u00e8 stato assegnato da {{performedByName}}' },
      pl: { title: 'Zg\u0142oszenie przypisane', message: 'Zg\u0142oszenie #{{ticketId}} "{{ticketTitle}}" ({{priority}}) zosta\u0142o do Ciebie przypisane przez {{performedByName}}' },
      pt: { title: 'Ticket atribuído', message: 'O ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}}) foi atribuído a você por {{performedByName}}' },
      af: { title: 'Ondersteuningskaartjie toegewys', message: '{{performedByName}} het ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” ({{priority}}) aan u toegewys.' },
      sv: { title: 'Ärende tilldelat', message: 'Ärende #{{ticketId}} ”{{ticketTitle}}” ({{priority}}) har tilldelats dig av {{performedByName}}' },
    },
  },

  // ── ticket-created ───────────────────────────────────────────────────
  {
    templateName: 'ticket-created',
    subtypeName: 'ticket-created',
    translations: {
      en: { title: 'New Ticket Created', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" was created for {{clientName}}' },
      fr: { title: 'Nouveau ticket cr\u00e9\u00e9', message: 'Le ticket #{{ticketId}} "{{ticketTitle}}" a \u00e9t\u00e9 cr\u00e9\u00e9 pour {{clientName}}' },
      es: { title: 'Nuevo ticket creado', message: 'El ticket #{{ticketId}} "{{ticketTitle}}" se cre\u00f3 para {{clientName}}' },
      de: { title: 'Neues Ticket erstellt', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" wurde f\u00fcr {{clientName}} erstellt' },
      nl: { title: 'Nieuw ticket aangemaakt', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" is aangemaakt voor {{clientName}}' },
      it: { title: 'Nuovo ticket creato', message: 'Il ticket #{{ticketId}} "{{ticketTitle}}" \u00e8 stato creato per {{clientName}}' },
      pl: { title: 'Nowe zg\u0142oszenie utworzone', message: 'Zg\u0142oszenie #{{ticketId}} "{{ticketTitle}}" zosta\u0142o utworzone dla {{clientName}}' },
      pt: { title: 'Novo ticket criado', message: 'O ticket #{{ticketId}} "{{ticketTitle}}" foi criado para {{clientName}}' },
      af: { title: 'Nuwe ondersteuningskaartjie geskep', message: 'Ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” is vir {{clientName}} geskep.' },
      sv: { title: 'Nytt ärende skapat', message: 'Ärende #{{ticketId}} ”{{ticketTitle}}” skapades för {{clientName}}' },
    },
  },

  // ── ticket-created-client ────────────────────────────────────────────
  {
    templateName: 'ticket-created-client',
    subtypeName: 'ticket-created',
    translations: {
      en: { title: 'Your Support Ticket Has Been Created', message: 'Your ticket #{{ticketId}} "{{ticketTitle}}" has been created and our team will respond shortly' },
      fr: { title: "Votre ticket d'assistance a \u00e9t\u00e9 cr\u00e9\u00e9", message: 'Votre ticket #{{ticketId}} "{{ticketTitle}}" a \u00e9t\u00e9 cr\u00e9\u00e9 et notre \u00e9quipe vous r\u00e9pondra bient\u00f4t' },
      es: { title: 'Su ticket de soporte ha sido creado', message: 'Su ticket #{{ticketId}} "{{ticketTitle}}" ha sido creado y nuestro equipo responder\u00e1 pronto' },
      de: { title: 'Ihr Support-Ticket wurde erstellt', message: 'Ihr Ticket #{{ticketId}} "{{ticketTitle}}" wurde erstellt und unser Team wird sich in K\u00fcrze bei Ihnen melden' },
      nl: { title: 'Uw supportticket is aangemaakt', message: 'Uw ticket #{{ticketId}} "{{ticketTitle}}" is aangemaakt en ons team reageert spoedig' },
      it: { title: 'Il suo ticket di supporto \u00e8 stato creato', message: 'Il suo ticket #{{ticketId}} "{{ticketTitle}}" \u00e8 stato creato e il nostro team risponder\u00e0 a breve' },
      pl: { title: 'Twoje zg\u0142oszenie zosta\u0142o utworzone', message: 'Twoje zg\u0142oszenie #{{ticketId}} "{{ticketTitle}}" zosta\u0142o utworzone i nasz zesp\u00f3\u0142 wkr\u00f3tce odpowie' },
      pt: { title: 'Seu ticket de suporte foi criado', message: 'Seu ticket #{{ticketId}} "{{ticketTitle}}" foi criado e nossa equipe responderá em breve' },
      af: { title: 'U ondersteuningskaartjie is geskep', message: 'U ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” is geskep. Ons span sal binnekort reageer.' },
      sv: { title: 'Ditt supportärende har skapats', message: 'Ditt ärende #{{ticketId}} ”{{ticketTitle}}” har skapats och vårt team svarar inom kort' },
    },
  },

  // ── ticket-updated ───────────────────────────────────────────────────
  {
    templateName: 'ticket-updated',
    subtypeName: 'ticket-updated',
    translations: {
      en: { title: 'Ticket Updated', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" has been updated' },
      fr: { title: 'Ticket mis \u00e0 jour', message: 'Le ticket #{{ticketId}} "{{ticketTitle}}" a \u00e9t\u00e9 mis \u00e0 jour' },
      es: { title: 'Ticket actualizado', message: 'El ticket #{{ticketId}} "{{ticketTitle}}" se ha actualizado' },
      de: { title: 'Ticket aktualisiert', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" wurde aktualisiert' },
      nl: { title: 'Ticket bijgewerkt', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" is bijgewerkt' },
      it: { title: 'Ticket aggiornato', message: 'Il ticket #{{ticketId}} "{{ticketTitle}}" \u00e8 stato aggiornato' },
      pl: { title: 'Zg\u0142oszenie zaktualizowane', message: 'Zg\u0142oszenie #{{ticketId}} "{{ticketTitle}}" zosta\u0142o zaktualizowane' },
      pt: { title: 'Ticket atualizado', message: 'O ticket #{{ticketId}} "{{ticketTitle}}" foi atualizado' },
      af: { title: 'Ondersteuningskaartjie bygewerk', message: 'Ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” is bygewerk.' },
      sv: { title: 'Ärende uppdaterat', message: 'Ärende #{{ticketId}} ”{{ticketTitle}}” har uppdaterats' },
    },
  },

  // ── ticket-updated-client ────────────────────────────────────────────
  {
    templateName: 'ticket-updated-client',
    subtypeName: 'ticket-updated',
    translations: {
      en: { title: 'Your Ticket Has Been Updated', message: 'Your ticket #{{ticketId}} "{{ticketTitle}}" has been updated' },
      fr: { title: 'Votre ticket a \u00e9t\u00e9 mis \u00e0 jour', message: 'Votre ticket #{{ticketId}} "{{ticketTitle}}" a \u00e9t\u00e9 mis \u00e0 jour' },
      es: { title: 'Su ticket ha sido actualizado', message: 'Su ticket #{{ticketId}} "{{ticketTitle}}" ha sido actualizado' },
      de: { title: 'Ihr Ticket wurde aktualisiert', message: 'Ihr Ticket #{{ticketId}} "{{ticketTitle}}" wurde aktualisiert' },
      nl: { title: 'Uw ticket is bijgewerkt', message: 'Uw ticket #{{ticketId}} "{{ticketTitle}}" is bijgewerkt' },
      it: { title: 'Il suo ticket \u00e8 stato aggiornato', message: 'Il suo ticket #{{ticketId}} "{{ticketTitle}}" \u00e8 stato aggiornato' },
      pl: { title: 'Twoje zg\u0142oszenie zosta\u0142o zaktualizowane', message: 'Twoje zg\u0142oszenie #{{ticketId}} "{{ticketTitle}}" zosta\u0142o zaktualizowane' },
      pt: { title: 'Seu ticket foi atualizado', message: 'Seu ticket #{{ticketId}} "{{ticketTitle}}" foi atualizado' },
      af: { title: 'U ondersteuningskaartjie is bygewerk', message: 'U ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” is bygewerk.' },
      sv: { title: 'Ditt ärende har uppdaterats', message: 'Ditt ärende #{{ticketId}} ”{{ticketTitle}}” har uppdaterats' },
    },
  },

  // ── ticket-closed ────────────────────────────────────────────────────
  {
    templateName: 'ticket-closed',
    subtypeName: 'ticket-closed',
    translations: {
      en: { title: 'Ticket Closed', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" has been closed' },
      fr: { title: 'Ticket ferm\u00e9', message: 'Le ticket #{{ticketId}} "{{ticketTitle}}" a \u00e9t\u00e9 ferm\u00e9' },
      es: { title: 'Ticket cerrado', message: 'El ticket #{{ticketId}} "{{ticketTitle}}" se ha cerrado' },
      de: { title: 'Ticket geschlossen', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" wurde geschlossen' },
      nl: { title: 'Ticket gesloten', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" is gesloten' },
      it: { title: 'Ticket chiuso', message: 'Il ticket #{{ticketId}} "{{ticketTitle}}" \u00e8 stato chiuso' },
      pl: { title: 'Zg\u0142oszenie zamkni\u0119te', message: 'Zg\u0142oszenie #{{ticketId}} "{{ticketTitle}}" zosta\u0142o zamkni\u0119te' },
      pt: { title: 'Ticket fechado', message: 'O ticket #{{ticketId}} "{{ticketTitle}}" foi fechado' },
      af: { title: 'Ondersteuningskaartjie gesluit', message: 'Ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” is gesluit.' },
      sv: { title: 'Ärende stängt', message: 'Ärende #{{ticketId}} ”{{ticketTitle}}” har stängts' },
    },
  },

  // ── ticket-closed-client ─────────────────────────────────────────────
  {
    templateName: 'ticket-closed-client',
    subtypeName: 'ticket-closed',
    translations: {
      en: { title: 'Your Ticket Has Been Closed', message: 'Your ticket #{{ticketId}} "{{ticketTitle}}" has been closed' },
      fr: { title: 'Votre ticket a \u00e9t\u00e9 ferm\u00e9', message: 'Votre ticket #{{ticketId}} "{{ticketTitle}}" a \u00e9t\u00e9 ferm\u00e9' },
      es: { title: 'Su ticket ha sido cerrado', message: 'Su ticket #{{ticketId}} "{{ticketTitle}}" ha sido cerrado' },
      de: { title: 'Ihr Ticket wurde geschlossen', message: 'Ihr Ticket #{{ticketId}} "{{ticketTitle}}" wurde geschlossen' },
      nl: { title: 'Uw ticket is gesloten', message: 'Uw ticket #{{ticketId}} "{{ticketTitle}}" is gesloten' },
      it: { title: 'Il suo ticket \u00e8 stato chiuso', message: 'Il suo ticket #{{ticketId}} "{{ticketTitle}}" \u00e8 stato chiuso' },
      pl: { title: 'Twoje zg\u0142oszenie zosta\u0142o zamkni\u0119te', message: 'Twoje zg\u0142oszenie #{{ticketId}} "{{ticketTitle}}" zosta\u0142o zamkni\u0119te' },
      pt: { title: 'Seu ticket foi fechado', message: 'Seu ticket #{{ticketId}} "{{ticketTitle}}" foi fechado' },
      af: { title: 'U ondersteuningskaartjie is gesluit', message: 'U ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” is gesluit.' },
      sv: { title: 'Ditt ärende har stängts', message: 'Ditt ärende #{{ticketId}} ”{{ticketTitle}}” har stängts' },
    },
  },

  // ── ticket-comment-added ─────────────────────────────────────────────
  {
    templateName: 'ticket-comment-added',
    subtypeName: 'ticket-comment-added',
    translations: {
      en: { title: 'New Comment', message: '{{authorName}} commented on ticket #{{ticketId}}: "{{commentPreview}}"' },
      fr: { title: 'Nouveau commentaire', message: '{{authorName}} a ajout\u00e9 un commentaire au ticket #{{ticketId}} : \u00ab {{commentPreview}} \u00bb' },
      es: { title: 'Nuevo comentario', message: '{{authorName}} agreg\u00f3 un comentario al ticket #{{ticketId}}: "{{commentPreview}}"' },
      de: { title: 'Neuer Kommentar', message: '{{authorName}} hat einen Kommentar zum Ticket #{{ticketId}} hinzugef\u00fcgt: \u201e{{commentPreview}}\u201c' },
      nl: { title: 'Nieuwe opmerking', message: '{{authorName}} heeft een opmerking toegevoegd aan ticket #{{ticketId}}: "{{commentPreview}}"' },
      it: { title: 'Nuovo commento', message: '{{authorName}} ha aggiunto un commento al ticket #{{ticketId}}: "{{commentPreview}}"' },
      pl: { title: 'Nowy komentarz', message: '{{authorName}} doda\u0142(a) komentarz do zg\u0142oszenia #{{ticketId}}: \u201e{{commentPreview}}\u201d' },
      pt: { title: 'Novo comentário', message: '{{authorName}} comentou no ticket #{{ticketId}}: "{{commentPreview}}"' },
      af: { title: 'Nuwe opmerking', message: '{{authorName}} het ’n opmerking oor ondersteuningskaartjie #{{ticketId}} gemaak: “{{commentPreview}}”' },
      sv: { title: 'Ny kommentar', message: '{{authorName}} kommenterade ärende #{{ticketId}}: ”{{commentPreview}}”' },
    },
  },

  // ── ticket-comment-added-client ──────────────────────────────────────
  {
    templateName: 'ticket-comment-added-client',
    subtypeName: 'ticket-comment-added',
    translations: {
      en: { title: 'New Comment on Your Ticket', message: '{{authorName}} commented on your ticket #{{ticketId}}: "{{commentPreview}}"' },
      fr: { title: 'Nouveau commentaire sur votre ticket', message: '{{authorName}} a comment\u00e9 votre ticket #{{ticketId}}: "{{commentPreview}}"' },
      es: { title: 'Nuevo comentario en su ticket', message: '{{authorName}} coment\u00f3 su ticket #{{ticketId}}: "{{commentPreview}}"' },
      de: { title: 'Neuer Kommentar zu Ihrem Ticket', message: '{{authorName}} hat Ihr Ticket #{{ticketId}} kommentiert: "{{commentPreview}}"' },
      nl: { title: 'Nieuwe opmerking bij uw ticket', message: '{{authorName}} heeft commentaar gegeven op uw ticket #{{ticketId}}: "{{commentPreview}}"' },
      it: { title: 'Nuovo commento sul suo ticket', message: '{{authorName}} ha commentato il suo ticket #{{ticketId}}: "{{commentPreview}}"' },
      pl: { title: 'Nowy komentarz do Twojego zg\u0142oszenia', message: '{{authorName}} skomentowa\u0142(a) Twoje zg\u0142oszenie #{{ticketId}}: "{{commentPreview}}"' },
      pt: { title: 'Novo comentário no seu ticket', message: '{{authorName}} comentou em seu ticket #{{ticketId}}: "{{commentPreview}}"' },
      af: { title: 'Nuwe opmerking oor u ondersteuningskaartjie', message: '{{authorName}} het ’n opmerking oor u ondersteuningskaartjie #{{ticketId}} gemaak: “{{commentPreview}}”' },
      sv: { title: 'Ny kommentar i ditt ärende', message: '{{authorName}} kommenterade ditt ärende #{{ticketId}}: ”{{commentPreview}}”' },
    },
  },

  // ── ticket-status-changed ────────────────────────────────────────────
  {
    templateName: 'ticket-status-changed',
    subtypeName: 'ticket-status-changed',
    translations: {
      en: { title: 'Ticket Status Changed', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" status changed: {{oldStatus}} \u2192 {{newStatus}} by {{performedByName}}' },
      fr: { title: 'Statut du ticket modifi\u00e9', message: 'Statut du ticket #{{ticketId}} "{{ticketTitle}}" modifi\u00e9: {{oldStatus}} \u2192 {{newStatus}} par {{performedByName}}' },
      es: { title: 'Estado del ticket cambiado', message: 'Estado del ticket #{{ticketId}} "{{ticketTitle}}" cambiado: {{oldStatus}} \u2192 {{newStatus}} por {{performedByName}}' },
      de: { title: 'Ticket-Status ge\u00e4ndert', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" Status ge\u00e4ndert: {{oldStatus}} \u2192 {{newStatus}} von {{performedByName}}' },
      nl: { title: 'Ticket status gewijzigd', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" status gewijzigd: {{oldStatus}} \u2192 {{newStatus}} door {{performedByName}}' },
      it: { title: 'Stato del ticket modificato', message: 'Stato del ticket #{{ticketId}} "{{ticketTitle}}" modificato: {{oldStatus}} \u2192 {{newStatus}} da {{performedByName}}' },
      pl: { title: 'Zmieniono status zg\u0142oszenia', message: 'Status zg\u0142oszenia #{{ticketId}} "{{ticketTitle}}" zmieniony: {{oldStatus}} \u2192 {{newStatus}} przez {{performedByName}}' },
      pt: { title: 'Status do ticket alterado', message: 'Status do ticket #{{ticketId}} "{{ticketTitle}}" alterado: {{oldStatus}} → {{newStatus}} por {{performedByName}}' },
      af: { title: 'Status van ondersteuningskaartjie verander', message: '{{performedByName}} het die status van ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” verander: {{oldStatus}} → {{newStatus}}.' },
      sv: { title: 'Ärendestatus ändrad', message: '{{performedByName}} ändrade status för ärende #{{ticketId}} ”{{ticketTitle}}”: {{oldStatus}} → {{newStatus}}' },
    },
  },

  // ── ticket-priority-changed ──────────────────────────────────────────
  {
    templateName: 'ticket-priority-changed',
    subtypeName: 'ticket-priority-changed',
    translations: {
      en: { title: 'Ticket Priority Changed', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" priority changed: {{oldPriority}} \u2192 {{newPriority}} by {{performedByName}}' },
      fr: { title: 'Priorit\u00e9 du ticket modifi\u00e9e', message: 'Priorit\u00e9 du ticket #{{ticketId}} "{{ticketTitle}}" modifi\u00e9e: {{oldPriority}} \u2192 {{newPriority}} par {{performedByName}}' },
      es: { title: 'Prioridad del ticket cambiada', message: 'Prioridad del ticket #{{ticketId}} "{{ticketTitle}}" cambiada: {{oldPriority}} \u2192 {{newPriority}} por {{performedByName}}' },
      de: { title: 'Ticket-Priorit\u00e4t ge\u00e4ndert', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" Priorit\u00e4t ge\u00e4ndert: {{oldPriority}} \u2192 {{newPriority}} von {{performedByName}}' },
      nl: { title: 'Ticket prioriteit gewijzigd', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" prioriteit gewijzigd: {{oldPriority}} \u2192 {{newPriority}} door {{performedByName}}' },
      it: { title: 'Priorit\u00e0 del ticket modificata', message: 'Priorit\u00e0 del ticket #{{ticketId}} "{{ticketTitle}}" modificata: {{oldPriority}} \u2192 {{newPriority}} da {{performedByName}}' },
      pl: { title: 'Zmieniono priorytet zg\u0142oszenia', message: 'Priorytet zg\u0142oszenia #{{ticketId}} "{{ticketTitle}}" zmieniony: {{oldPriority}} \u2192 {{newPriority}} przez {{performedByName}}' },
      pt: { title: 'Prioridade do ticket alterada', message: 'Prioridade do ticket #{{ticketId}} "{{ticketTitle}}" alterada: {{oldPriority}} → {{newPriority}} por {{performedByName}}' },
      af: { title: 'Prioriteit van ondersteuningskaartjie verander', message: '{{performedByName}} het die prioriteit van ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” verander: {{oldPriority}} → {{newPriority}}.' },
      sv: { title: 'Ärendeprioritet ändrad', message: '{{performedByName}} ändrade prioritet för ärende #{{ticketId}} ”{{ticketTitle}}”: {{oldPriority}} → {{newPriority}}' },
    },
  },

  // ── ticket-reassigned ────────────────────────────────────────────────
  {
    templateName: 'ticket-reassigned',
    subtypeName: 'ticket-reassigned',
    translations: {
      en: { title: 'Ticket Reassigned', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" reassigned: {{oldAssignedTo}} \u2192 {{newAssignedTo}} by {{performedByName}}' },
      fr: { title: 'Ticket r\u00e9assign\u00e9', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" r\u00e9assign\u00e9: {{oldAssignedTo}} \u2192 {{newAssignedTo}} par {{performedByName}}' },
      es: { title: 'Ticket reasignado', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" reasignado: {{oldAssignedTo}} \u2192 {{newAssignedTo}} por {{performedByName}}' },
      de: { title: 'Ticket neu zugewiesen', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" neu zugewiesen: {{oldAssignedTo}} \u2192 {{newAssignedTo}} von {{performedByName}}' },
      nl: { title: 'Ticket opnieuw toegewezen', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" opnieuw toegewezen: {{oldAssignedTo}} \u2192 {{newAssignedTo}} door {{performedByName}}' },
      it: { title: 'Ticket riassegnato', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" riassegnato: {{oldAssignedTo}} \u2192 {{newAssignedTo}} da {{performedByName}}' },
      pl: { title: 'Zg\u0142oszenie przypisane ponownie', message: 'Zg\u0142oszenie #{{ticketId}} "{{ticketTitle}}" przypisane ponownie: {{oldAssignedTo}} \u2192 {{newAssignedTo}} przez {{performedByName}}' },
      pt: { title: 'Ticket reatribuído', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" reatribuído: {{oldAssignedTo}} → {{newAssignedTo}} por {{performedByName}}' },
      af: { title: 'Ondersteuningskaartjie opnuut toegewys', message: '{{performedByName}} het ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” opnuut toegewys: {{oldAssignedTo}} → {{newAssignedTo}}.' },
      sv: { title: 'Ärende omtilldelat', message: '{{performedByName}} ändrade tilldelningen för ärende #{{ticketId}} ”{{ticketTitle}}”: {{oldAssignedTo}} → {{newAssignedTo}}' },
    },
  },

  // ── ticket-additional-agent-assigned ─────────────────────────────────
  {
    templateName: 'ticket-additional-agent-assigned',
    subtypeName: 'ticket-additional-agent-assigned',
    translations: {
      en: { title: 'Added as Additional Agent', message: 'You have been added as an additional agent on ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}})' },
      fr: { title: 'Ajout\u00e9 comme agent suppl\u00e9mentaire', message: 'Vous avez \u00e9t\u00e9 ajout\u00e9 comme agent suppl\u00e9mentaire sur le ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}})' },
      es: { title: 'Agregado como agente adicional', message: 'Ha sido agregado como agente adicional en el ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}})' },
      de: { title: 'Als zus\u00e4tzlicher Agent hinzugef\u00fcgt', message: 'Sie wurden als zus\u00e4tzlicher Agent zum Ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}}) hinzugef\u00fcgt' },
      nl: { title: 'Toegevoegd als extra agent', message: 'U bent toegevoegd als extra agent aan ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}})' },
      it: { title: 'Aggiunto come agente aggiuntivo', message: 'Sei stato aggiunto come agente aggiuntivo al ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}})' },
      pl: { title: 'Dodano jako dodatkowego agenta', message: 'Zosta\u0142e\u015b(a\u015b) dodany(a) jako dodatkowy agent do zg\u0142oszenia #{{ticketId}} "{{ticketTitle}}" ({{priority}})' },
      pt: { title: 'Adicionado como agente adicional', message: 'Você foi adicionado como agente adicional no ticket #{{ticketId}} "{{ticketTitle}}" ({{priority}})' },
      af: { title: 'As bykomende agent bygevoeg', message: 'U is as bykomende agent by ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” ({{priority}}) gevoeg.' },
      sv: { title: 'Tillagd som ytterligare handläggare', message: 'Du har lagts till som ytterligare handläggare i ärende #{{ticketId}} ”{{ticketTitle}}” ({{priority}})' },
    },
  },

  // ── ticket-additional-agent-added ────────────────────────────────────
  {
    templateName: 'ticket-additional-agent-added',
    subtypeName: 'ticket-additional-agent-added',
    translations: {
      en: { title: 'Additional Agent Added', message: '{{additionalAgentName}} has been added as an additional agent on your ticket #{{ticketId}} "{{ticketTitle}}"' },
      fr: { title: 'Agent suppl\u00e9mentaire ajout\u00e9', message: '{{additionalAgentName}} a \u00e9t\u00e9 ajout\u00e9 comme agent suppl\u00e9mentaire sur votre ticket #{{ticketId}} "{{ticketTitle}}"' },
      es: { title: 'Agente adicional agregado', message: '{{additionalAgentName}} ha sido agregado como agente adicional en su ticket #{{ticketId}} "{{ticketTitle}}"' },
      de: { title: 'Zus\u00e4tzlicher Agent hinzugef\u00fcgt', message: '{{additionalAgentName}} wurde als zus\u00e4tzlicher Agent zu Ihrem Ticket #{{ticketId}} "{{ticketTitle}}" hinzugef\u00fcgt' },
      nl: { title: 'Extra agent toegevoegd', message: '{{additionalAgentName}} is toegevoegd als extra agent aan uw ticket #{{ticketId}} "{{ticketTitle}}"' },
      it: { title: 'Agente aggiuntivo aggiunto', message: '{{additionalAgentName}} \u00e8 stato aggiunto come agente aggiuntivo al suo ticket #{{ticketId}} "{{ticketTitle}}"' },
      pl: { title: 'Dodano dodatkowego agenta', message: '{{additionalAgentName}} zosta\u0142(a) dodany(a) jako dodatkowy agent do Twojego zg\u0142oszenia #{{ticketId}} "{{ticketTitle}}"' },
      pt: { title: 'Agente Adicional Adicionado', message: '{{additionalAgentName}} foi adicionado como agente adicional ao seu ticket #{{ticketId}} "{{ticketTitle}}"' },
      af: { title: 'Bykomende agent bygevoeg', message: '{{additionalAgentName}} is as bykomende agent by u ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” gevoeg.' },
      sv: { title: 'Ytterligare handläggare tillagd', message: '{{additionalAgentName}} har lagts till som ytterligare handläggare i ditt ärende #{{ticketId}} ”{{ticketTitle}}”' },
    },
  },

  // ── ticket-team-assigned ────────────────────────────────────────────
  {
    templateName: 'ticket-team-assigned',
    subtypeName: 'ticket-team-assigned',
    translations: {
      en: { title: 'Team Assigned to Ticket', message: "Team '{{teamName}}' has been assigned to ticket #{{ticketId}} '{{ticketTitle}}' by {{performedByName}}" },
      fr: { title: 'Équipe assignée au ticket', message: "L'équipe '{{teamName}}' a été assignée au ticket #{{ticketId}} '{{ticketTitle}}' par {{performedByName}}" },
      es: { title: 'Equipo asignado al ticket', message: "El equipo '{{teamName}}' ha sido asignado al ticket #{{ticketId}} '{{ticketTitle}}' por {{performedByName}}" },
      de: { title: 'Team dem Ticket zugewiesen', message: "Team '{{teamName}}' wurde dem Ticket #{{ticketId}} '{{ticketTitle}}' von {{performedByName}} zugewiesen" },
      nl: { title: 'Team toegewezen aan ticket', message: "Team '{{teamName}}' is toegewezen aan ticket #{{ticketId}} '{{ticketTitle}}' door {{performedByName}}" },
      it: { title: 'Team assegnato al ticket', message: "Il team '{{teamName}}' è stato assegnato al ticket #{{ticketId}} '{{ticketTitle}}' da {{performedByName}}" },
      pl: { title: 'Zespół przypisany do zgłoszenia', message: "Zespół '{{teamName}}' został przypisany do zgłoszenia #{{ticketId}} '{{ticketTitle}}' przez {{performedByName}}" },
      pt: { title: 'Equipe atribuída ao ticket', message: 'A equipe \'{{teamName}}\' foi designada para o ticket #{{ticketId}} \'{{ticketTitle}}\' por {{performedByName}}' },
      af: { title: 'Span aan ondersteuningskaartjie toegewys', message: '{{performedByName}} het die span “{{teamName}}” aan ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” toegewys.' },
      sv: { title: 'Team tilldelat ärende', message: 'Teamet ”{{teamName}}” har tilldelats ärende #{{ticketId}} ”{{ticketTitle}}” av {{performedByName}}' },
    },
  },

  // ── ticket-additional-agent-added-client ─────────────────────────────
  {
    templateName: 'ticket-additional-agent-added-client',
    subtypeName: 'ticket-additional-agent-added',
    translations: {
      en: { title: 'Additional Support Agent Assigned', message: '{{additionalAgentName}} has been added to help with your ticket #{{ticketId}} "{{ticketTitle}}"' },
      fr: { title: 'Agent de support suppl\u00e9mentaire assign\u00e9', message: '{{additionalAgentName}} a \u00e9t\u00e9 ajout\u00e9 pour vous aider avec votre ticket #{{ticketId}} "{{ticketTitle}}"' },
      es: { title: 'Agente de soporte adicional asignado', message: '{{additionalAgentName}} ha sido agregado para ayudar con su ticket #{{ticketId}} "{{ticketTitle}}"' },
      de: { title: 'Zus\u00e4tzlicher Support-Mitarbeiter zugewiesen', message: '{{additionalAgentName}} wurde hinzugef\u00fcgt, um bei Ihrem Ticket #{{ticketId}} "{{ticketTitle}}" zu helfen' },
      nl: { title: 'Extra ondersteuningsagent toegewezen', message: '{{additionalAgentName}} is toegevoegd om te helpen met uw ticket #{{ticketId}} "{{ticketTitle}}"' },
      it: { title: 'Agente di supporto aggiuntivo assegnato', message: '{{additionalAgentName}} \u00e8 stato aggiunto per aiutare con il suo ticket #{{ticketId}} "{{ticketTitle}}"' },
      pl: { title: 'Przypisano dodatkowego agenta wsparcia', message: '{{additionalAgentName}} zosta\u0142(a) dodany(a) do pomocy przy Twoim zg\u0142oszeniu #{{ticketId}} "{{ticketTitle}}"' },
      pt: { title: 'Agente de suporte adicional atribuído', message: '{{additionalAgentName}} foi adicionado para ajudar com seu ticket #{{ticketId}} "{{ticketTitle}}"' },
      af: { title: 'Bykomende ondersteuningsagent toegewys', message: '{{additionalAgentName}} is bygevoeg om met u ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” te help.' },
      sv: { title: 'Ytterligare supporthandläggare tilldelad', message: '{{additionalAgentName}} har lagts till för att hjälpa till med ditt ärende #{{ticketId}} ”{{ticketTitle}}”' },
    },
  },

  // ── ticket-agent-assigned-client ─────────────────────────────────────
  // Client-portal in-app notification paired with the client-facing
  // ticket-agent-assigned-client email. Sent when an individual agent is
  // assigned to an existing ticket (first assignment, post-creation).
  {
    templateName: 'ticket-agent-assigned-client',
    subtypeName: 'ticket-agent-assigned-client',
    translations: {
      en: { title: 'Your Ticket Is Being Worked On', message: '{{assignedToName}} has been assigned to your ticket #{{ticketId}} "{{ticketTitle}}"' },
      fr: { title: 'Votre ticket est en cours de traitement', message: '{{assignedToName}} a \u00e9t\u00e9 assign\u00e9 \u00e0 votre ticket #{{ticketId}} "{{ticketTitle}}"' },
      es: { title: 'Su ticket est\u00e1 siendo atendido', message: '{{assignedToName}} ha sido asignado a su ticket #{{ticketId}} "{{ticketTitle}}"' },
      de: { title: 'Ihr Ticket wird bearbeitet', message: '{{assignedToName}} wurde Ihrem Ticket #{{ticketId}} "{{ticketTitle}}" zugewiesen' },
      nl: { title: 'Uw ticket wordt behandeld', message: '{{assignedToName}} is toegewezen aan uw ticket #{{ticketId}} "{{ticketTitle}}"' },
      it: { title: 'Il suo ticket \u00e8 in lavorazione', message: '{{assignedToName}} \u00e8 stato assegnato al suo ticket #{{ticketId}} "{{ticketTitle}}"' },
      pl: { title: 'Twoje zg\u0142oszenie jest w trakcie obs\u0142ugi', message: '{{assignedToName}} zosta\u0142(a) przypisany(a) do Twojego zg\u0142oszenia #{{ticketId}} "{{ticketTitle}}"' },
      pt: { title: 'Seu ticket está sendo trabalhado', message: '{{assignedToName}} foi atribuído ao seu ticket #{{ticketId}} "{{ticketTitle}}"' },
      af: { title: 'Ons werk aan u ondersteuningskaartjie', message: '{{assignedToName}} is aan u ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” toegewys.' },
      sv: { title: 'Ditt ärende hanteras', message: '{{assignedToName}} har tilldelats ditt ärende #{{ticketId}} ”{{ticketTitle}}”' },
    },
  },

  // ── ticket-board-created ─────────────────────────────────────────────
  // Sent to users selected by a board notification rule (create trigger).
  {
    templateName: 'ticket-board-created',
    subtypeName: 'ticket-board-created',
    translations: {
      en: { title: 'New ticket on {{boardName}}', message: 'New ticket #{{ticketId}} "{{ticketTitle}}" for {{clientName}} on board {{boardName}}' },
      fr: { title: 'Nouveau ticket sur {{boardName}}', message: 'Nouveau ticket #{{ticketId}} "{{ticketTitle}}" pour {{clientName}} sur le tableau {{boardName}}' },
      es: { title: 'Nuevo ticket en {{boardName}}', message: 'Nuevo ticket #{{ticketId}} "{{ticketTitle}}" para {{clientName}} en el tablero {{boardName}}' },
      de: { title: 'Neues Ticket auf {{boardName}}', message: 'Neues Ticket #{{ticketId}} "{{ticketTitle}}" für {{clientName}} auf dem Board {{boardName}}' },
      nl: { title: 'Nieuw ticket op {{boardName}}', message: 'Nieuw ticket #{{ticketId}} "{{ticketTitle}}" voor {{clientName}} op bord {{boardName}}' },
      it: { title: 'Nuovo ticket su {{boardName}}', message: 'Nuovo ticket #{{ticketId}} "{{ticketTitle}}" per {{clientName}} sulla bacheca {{boardName}}' },
      pl: { title: 'Nowe zgłoszenie na tablicy {{boardName}}', message: 'Nowe zgłoszenie #{{ticketId}} "{{ticketTitle}}" dla {{clientName}} na tablicy {{boardName}}' },
      pt: { title: 'Novo ticket em {{boardName}}', message: 'Novo ticket #{{ticketId}} "{{ticketTitle}}" para {{clientName}} no quadro {{boardName}}' },
      af: { title: 'Nuwe ondersteuningskaartjie op {{boardName}}', message: '’n Nuwe ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” is vir {{clientName}} op die bord {{boardName}} geskep.' },
      sv: { title: 'Nytt ärende på {{boardName}}', message: 'Nytt ärende #{{ticketId}} ”{{ticketTitle}}” för {{clientName}} på tavlan {{boardName}}' },
    },
  },

  // ── ticket-board-status-entered ──────────────────────────────────────
  // Sent to users selected by a board notification rule (status-entered trigger).
  {
    templateName: 'ticket-board-status-entered',
    subtypeName: 'ticket-board-status-entered',
    translations: {
      en: { title: 'Ticket entered {{statusName}} on {{boardName}}', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" for {{clientName}} entered status {{statusName}} on board {{boardName}}' },
      fr: { title: 'Ticket passé à {{statusName}} sur {{boardName}}', message: 'Le ticket #{{ticketId}} "{{ticketTitle}}" pour {{clientName}} est passé au statut {{statusName}} sur le tableau {{boardName}}' },
      es: { title: 'Ticket pasó a {{statusName}} en {{boardName}}', message: 'El ticket #{{ticketId}} "{{ticketTitle}}" de {{clientName}} pasó al estado {{statusName}} en el tablero {{boardName}}' },
      de: { title: 'Ticket ist nun {{statusName}} auf {{boardName}}', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" für {{clientName}} hat auf dem Board {{boardName}} den Status {{statusName}} erreicht' },
      nl: { title: 'Ticket is nu {{statusName}} op {{boardName}}', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" voor {{clientName}} heeft op bord {{boardName}} de status {{statusName}} bereikt' },
      it: { title: 'Ticket passato a {{statusName}} su {{boardName}}', message: 'Il ticket #{{ticketId}} "{{ticketTitle}}" per {{clientName}} è passato allo stato {{statusName}} sulla bacheca {{boardName}}' },
      pl: { title: 'Zgłoszenie w statusie {{statusName}} na tablicy {{boardName}}', message: 'Zgłoszenie #{{ticketId}} "{{ticketTitle}}" dla {{clientName}} weszło w status {{statusName}} na tablicy {{boardName}}' },
      pt: { title: 'Ticket entrou em {{statusName}} em {{boardName}}', message: 'O ticket #{{ticketId}} "{{ticketTitle}}" de {{clientName}} entrou no status {{statusName}} no quadro {{boardName}}' },
      af: { title: 'Ondersteuningskaartjie het nou die status {{statusName}} op {{boardName}}', message: 'Ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” vir {{clientName}} het nou die status {{statusName}} op die bord {{boardName}}.' },
      sv: { title: 'Ärende har fått status {{statusName}} på {{boardName}}', message: 'Ärende #{{ticketId}} ”{{ticketTitle}}” för {{clientName}} har fått status {{statusName}} på tavlan {{boardName}}' },
    },
  },

  // ── ticket-board-client-reply-unassigned ─────────────────────────────
  // Sent to users selected by a board notification rule when a client replies
  // on a ticket that has no assignee (client-reply trigger).
  {
    templateName: 'ticket-board-client-reply-unassigned',
    subtypeName: 'ticket-board-client-reply-unassigned',
    translations: {
      en: { title: 'Client reply, nobody assigned on {{boardName}}', message: '{{contactName}} ({{clientName}}) replied to ticket #{{ticketId}} "{{ticketTitle}}" on board {{boardName}}. The ticket has no assignee: {{commentPreview}}' },
      fr: { title: 'Réponse du client, ticket non assigné sur {{boardName}}', message: '{{contactName}} ({{clientName}}) a répondu au ticket #{{ticketId}} "{{ticketTitle}}" sur le tableau {{boardName}}. Le ticket n\'a pas de responsable : {{commentPreview}}' },
      es: { title: 'Respuesta del cliente, ticket sin asignar en {{boardName}}', message: '{{contactName}} ({{clientName}}) respondió al ticket #{{ticketId}} "{{ticketTitle}}" en el tablero {{boardName}}. El ticket no tiene responsable asignado: {{commentPreview}}' },
      de: { title: 'Kundenantwort, Ticket ohne Zuweisung auf {{boardName}}', message: '{{contactName}} ({{clientName}}) hat auf Ticket #{{ticketId}} "{{ticketTitle}}" auf dem Board {{boardName}} geantwortet. Das Ticket ist niemandem zugewiesen: {{commentPreview}}' },
      nl: { title: 'Reactie van de klant, ticket niet toegewezen op {{boardName}}', message: '{{contactName}} ({{clientName}}) heeft gereageerd op ticket #{{ticketId}} "{{ticketTitle}}" op bord {{boardName}}. Het ticket is aan niemand toegewezen: {{commentPreview}}' },
      it: { title: 'Risposta del cliente, ticket non assegnato su {{boardName}}', message: '{{contactName}} ({{clientName}}) ha risposto al ticket #{{ticketId}} "{{ticketTitle}}" sulla bacheca {{boardName}}. Il ticket non è assegnato a nessuno: {{commentPreview}}' },
      pl: { title: 'Odpowiedź klienta, zgłoszenie nieprzypisane na tablicy {{boardName}}', message: '{{contactName}} ({{clientName}}) odpowiedział(a) na zgłoszenie #{{ticketId}} "{{ticketTitle}}" na tablicy {{boardName}}. Zgłoszenie nie ma przypisanej osoby: {{commentPreview}}' },
      pt: { title: 'Resposta do cliente, ticket sem responsável em {{boardName}}', message: '{{contactName}} ({{clientName}}) respondeu ao ticket #{{ticketId}} "{{ticketTitle}}" no quadro {{boardName}}. O ticket não tem responsável: {{commentPreview}}' },
      af: { title: 'Kliënt het op {{boardName}} geantwoord – ondersteuningskaartjie nog nie toegewys nie', message: '{{contactName}} ({{clientName}}) het op ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” op die bord {{boardName}} geantwoord. Die ondersteuningskaartjie is aan niemand toegewys nie. Antwoord: {{commentPreview}}' },
      sv: { title: 'Kundsvar, ärendet är otilldelat på {{boardName}}', message: '{{contactName}} ({{clientName}}) svarade på ärende #{{ticketId}} ”{{ticketTitle}}” på tavlan {{boardName}}. Ärendet är inte tilldelat någon: {{commentPreview}}' },
    },
  },

  // ── ticket-board-customer-reply ──────────────────────────────────────
  // Sent to users selected by a board notification rule when a customer replies
  // to a ticket matching the rule's customer-reply trigger.
  {
    templateName: 'ticket-board-customer-reply',
    subtypeName: 'ticket-board-customer-reply',
    translations: {
      en: { title: 'Customer reply on {{boardName}}', message: '{{contactName}} ({{clientName}}) replied to ticket #{{ticketId}} "{{ticketTitle}}" on board {{boardName}}: {{commentPreview}}' },
      fr: { title: 'Réponse du client sur {{boardName}}', message: '{{contactName}} ({{clientName}}) a répondu au ticket #{{ticketId}} "{{ticketTitle}}" sur le tableau {{boardName}} : {{commentPreview}}' },
      es: { title: 'Respuesta del cliente en {{boardName}}', message: '{{contactName}} ({{clientName}}) respondió al ticket #{{ticketId}} "{{ticketTitle}}" en el tablero {{boardName}}: {{commentPreview}}' },
      de: { title: 'Kundenantwort auf {{boardName}}', message: '{{contactName}} ({{clientName}}) hat auf Ticket #{{ticketId}} "{{ticketTitle}}" auf dem Board {{boardName}} geantwortet: {{commentPreview}}' },
      nl: { title: 'Reactie van de klant op {{boardName}}', message: '{{contactName}} ({{clientName}}) heeft gereageerd op ticket #{{ticketId}} "{{ticketTitle}}" op bord {{boardName}}: {{commentPreview}}' },
      it: { title: 'Risposta del cliente su {{boardName}}', message: '{{contactName}} ({{clientName}}) ha risposto al ticket #{{ticketId}} "{{ticketTitle}}" sulla bacheca {{boardName}}: {{commentPreview}}' },
      pl: { title: 'Odpowiedź klienta na tablicy {{boardName}}', message: '{{contactName}} ({{clientName}}) odpowiedział(a) na zgłoszenie #{{ticketId}} "{{ticketTitle}}" na tablicy {{boardName}}: {{commentPreview}}' },
      pt: { title: 'Resposta do cliente em {{boardName}}', message: '{{contactName}} ({{clientName}}) respondeu ao ticket #{{ticketId}} "{{ticketTitle}}" no quadro {{boardName}}: {{commentPreview}}' },
      af: { title: 'Kliënt se antwoord op {{boardName}}', message: '{{contactName}} ({{clientName}}) het op ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” op die bord {{boardName}} geantwoord: {{commentPreview}}' },
      sv: { title: 'Kundsvar på {{boardName}}', message: '{{contactName}} ({{clientName}}) svarade på ärende #{{ticketId}} ”{{ticketTitle}}” på tavlan {{boardName}}: {{commentPreview}}' },
    },
  },

  // ── ticket-board-unassigned-escalation ───────────────────────────────
  // Sent to users selected by a board notification rule when a ticket remains
  // unassigned past the rule's escalation threshold.
  {
    templateName: 'ticket-board-unassigned-escalation',
    subtypeName: 'ticket-board-unassigned-escalation',
    translations: {
      en: { title: 'Unassigned ticket reminder on {{boardName}}', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" for {{clientName}} on board {{boardName}} has been unassigned for {{elapsedMinutes}} minutes (reminder {{reminderNumber}})' },
      fr: { title: 'Rappel de ticket non assigné sur {{boardName}}', message: 'Le ticket #{{ticketId}} "{{ticketTitle}}" pour {{clientName}} sur le tableau {{boardName}} est sans responsable depuis {{elapsedMinutes}} minutes (rappel {{reminderNumber}})' },
      es: { title: 'Recordatorio de ticket sin asignar en {{boardName}}', message: 'El ticket #{{ticketId}} "{{ticketTitle}}" de {{clientName}} en el tablero {{boardName}} lleva {{elapsedMinutes}} minutos sin asignar (recordatorio {{reminderNumber}})' },
      de: { title: 'Erinnerung für nicht zugewiesenes Ticket auf {{boardName}}', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" für {{clientName}} auf dem Board {{boardName}} ist seit {{elapsedMinutes}} Minuten nicht zugewiesen (Erinnerung {{reminderNumber}})' },
      nl: { title: 'Herinnering niet-toegewezen ticket op {{boardName}}', message: 'Ticket #{{ticketId}} "{{ticketTitle}}" voor {{clientName}} op bord {{boardName}} is al {{elapsedMinutes}} minuten niet toegewezen (herinnering {{reminderNumber}})' },
      it: { title: 'Promemoria ticket non assegnato su {{boardName}}', message: 'Il ticket #{{ticketId}} "{{ticketTitle}}" per {{clientName}} sulla bacheca {{boardName}} è senza assegnatario da {{elapsedMinutes}} minuti (promemoria {{reminderNumber}})' },
      pl: { title: 'Przypomnienie o nieprzypisanym zgłoszeniu na tablicy {{boardName}}', message: 'Zgłoszenie #{{ticketId}} "{{ticketTitle}}" dla {{clientName}} na tablicy {{boardName}} pozostaje nieprzypisane od {{elapsedMinutes}} min (przypomnienie {{reminderNumber}})' },
      pt: { title: 'Lembrete de ticket sem responsável em {{boardName}}', message: 'O ticket #{{ticketId}} "{{ticketTitle}}" de {{clientName}} no quadro {{boardName}} está sem responsável há {{elapsedMinutes}} minutos (lembrete {{reminderNumber}})' },
      af: { title: 'Herinnering: ondersteuningskaartjie op {{boardName}} nog nie toegewys nie', message: 'Ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” vir {{clientName}} op die bord {{boardName}} wag al {{elapsedMinutes}} min op toewysing (herinnering {{reminderNumber}}).' },
      sv: { title: 'Påminnelse om otilldelat ärende på {{boardName}}', message: 'Ärende #{{ticketId}} ”{{ticketTitle}}” för {{clientName}} på tavlan {{boardName}} har varit otilldelat i {{elapsedMinutes}} minuter (påminnelse {{reminderNumber}})' },
    },
  },

  // ── ticket-handed-to-client-it ───────────────────────────────────────
  // Co-managed seat: MSP staff handed a ticket to the client's technicians.
  {
    templateName: 'ticket-handed-to-client-it',
    subtypeName: 'ticket-handed-to-client-it',
    translations: {
      en: { title: 'Ticket handed to client IT', message: '{{performedByName}} handed ticket #{{ticketId}} "{{ticketTitle}}" to client IT' },
      fr: { title: 'Ticket transmis à l\'équipe IT du client', message: '{{performedByName}} a transmis le ticket #{{ticketId}} "{{ticketTitle}}" à l\'équipe IT du client' },
      es: { title: 'Ticket transferido al equipo de TI del cliente', message: '{{performedByName}} transfirió el ticket #{{ticketId}} "{{ticketTitle}}" al equipo de TI del cliente' },
      de: { title: 'Ticket an die Kunden-IT übergeben', message: '{{performedByName}} hat Ticket #{{ticketId}} "{{ticketTitle}}" an die Kunden-IT übergeben' },
      nl: { title: 'Ticket overgedragen aan IT van de klant', message: '{{performedByName}} heeft ticket #{{ticketId}} "{{ticketTitle}}" overgedragen aan IT van de klant' },
      it: { title: 'Ticket passato all\'IT del cliente', message: '{{performedByName}} ha passato il ticket #{{ticketId}} "{{ticketTitle}}" all\'IT del cliente' },
      pl: { title: 'Zgłoszenie przekazane do IT klienta', message: '{{performedByName}} przekazał(a) zgłoszenie #{{ticketId}} "{{ticketTitle}}" do IT klienta' },
      pt: { title: 'Ticket transferido para a TI do cliente', message: '{{performedByName}} transferiu o ticket #{{ticketId}} "{{ticketTitle}}" para a TI do cliente' },
      af: { title: 'Ondersteuningskaartjie aan kliënt se IT-span oorhandig', message: '{{performedByName}} het ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” aan die kliënt se IT-span oorhandig.' },
      sv: { title: 'Ärende överlämnat till kundens IT', message: '{{performedByName}} överlämnade ärende #{{ticketId}} ”{{ticketTitle}}” till kundens IT' },
    },
  },

  // ── ticket-handed-to-msp ─────────────────────────────────────────────
  // Co-managed seat: a client technician handed a ticket to the MSP.
  {
    templateName: 'ticket-handed-to-msp',
    subtypeName: 'ticket-handed-to-msp',
    translations: {
      en: { title: 'Ticket handed over by client IT', message: '{{performedByName}} handed ticket #{{ticketId}} "{{ticketTitle}}" to your team' },
      fr: { title: 'Ticket transmis par l\'équipe IT du client', message: '{{performedByName}} a transmis le ticket #{{ticketId}} "{{ticketTitle}}" à votre équipe' },
      es: { title: 'Ticket transferido por el equipo de TI del cliente', message: '{{performedByName}} transfirió el ticket #{{ticketId}} "{{ticketTitle}}" a su equipo' },
      de: { title: 'Ticket von der Kunden-IT übergeben', message: '{{performedByName}} hat Ticket #{{ticketId}} "{{ticketTitle}}" an Ihr Team übergeben' },
      nl: { title: 'Ticket overgedragen door IT van de klant', message: '{{performedByName}} heeft ticket #{{ticketId}} "{{ticketTitle}}" overgedragen aan uw team' },
      it: { title: 'Ticket passato dall\'IT del cliente', message: '{{performedByName}} ha passato il ticket #{{ticketId}} "{{ticketTitle}}" al tuo team' },
      pl: { title: 'Zgłoszenie przekazane przez IT klienta', message: '{{performedByName}} przekazał(a) zgłoszenie #{{ticketId}} "{{ticketTitle}}" Twojemu zespołowi' },
      pt: { title: 'Ticket transferido pela TI do cliente', message: '{{performedByName}} transferiu o ticket #{{ticketId}} "{{ticketTitle}}" para a sua equipe' },
      af: { title: 'Kliënt se IT-span het ondersteuningskaartjie oorhandig', message: '{{performedByName}} het ondersteuningskaartjie #{{ticketId}} “{{ticketTitle}}” aan u span oorhandig.' },
      sv: { title: 'Ärende överlämnat av kundens IT', message: '{{performedByName}} överlämnade ärende #{{ticketId}} ”{{ticketTitle}}” till ditt team' },
    },
  },
];

module.exports = { TEMPLATES };
