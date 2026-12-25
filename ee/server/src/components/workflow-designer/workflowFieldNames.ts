import type { TFunction } from 'i18next';

/**
 * Plain-language names for workflow fields that have no description in their schema, so every
 * field list reads the same way: "Client name (client_name)", "Client name (clientName)",
 * "Ticket number (ticket_number)", "URL (url)".
 */

const ACRONYMS = new Set(['id', 'ids', 'url', 'uri', 'html', 'api', 'ip', 'sla', 'utc', 'iso', 'csv', 'pdf', 'sms']);

/** "clientName" / "client_name" → "Client name"; "contact_id" → "Contact ID"; "url" → "URL". */
export const humanizeWorkflowFieldName = (name: string): string => {
  const words = name
    .replace(/\[-?\d*\]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => (ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word.toLowerCase()));
  if (words.length === 0) return name;
  const [first, ...rest] = words;
  const head = first === first.toUpperCase() ? first : first.charAt(0).toUpperCase() + first.slice(1);
  return [head, ...rest].join(' ');
};

/** The last name in a path: "ticket.comments[0].note" → "note". */
export const lastWorkflowFieldName = (path: string): string =>
  path.replace(/\[-?\d*\]/g, '').split('.').filter(Boolean).pop() ?? path;

/**
 * A field's label: its schema description when there is one, otherwise its humanized name, with
 * the path after it for people who know the data.
 */
export const formatWorkflowFieldLabel = (description: string | undefined, path: string): string => {
  const name = description?.trim() || humanizeWorkflowFieldName(lastWorkflowFieldName(path));
  return path ? `${name} (${path})` : name;
};

/** "ticket-priority" → "ticket priority": a record kind as words. */
export const humanizeWorkflowRecordKind = (kind: string): string => kind.replace(/[-_]+/g, ' ').trim();

/** A record kind in the reader's language; a kind without a label falls back to its words. */
export const workflowRecordKindLabel = (kind: string, t: TFunction): string => {
  const labels: Record<string, string> = {
    asset: t('recordKinds.asset', { defaultValue: 'asset' }),
    board: t('recordKinds.board', { defaultValue: 'board' }),
    client: t('recordKinds.client', { defaultValue: 'client' }),
    'client-location': t('recordKinds.clientLocation', { defaultValue: 'client location' }),
    contact: t('recordKinds.contact', { defaultValue: 'contact' }),
    contract: t('recordKinds.contract', { defaultValue: 'contract' }),
    'email-sender': t('recordKinds.emailSender', { defaultValue: 'email sender' }),
    opportunity: t('recordKinds.opportunity', { defaultValue: 'opportunity' }),
    project: t('recordKinds.project', { defaultValue: 'project' }),
    'project-phase': t('recordKinds.projectPhase', { defaultValue: 'project phase' }),
    'project-task': t('recordKinds.projectTask', { defaultValue: 'project task' }),
    'project-task-status': t('recordKinds.projectTaskStatus', { defaultValue: 'project task status' }),
    role: t('recordKinds.role', { defaultValue: 'role' }),
    ticket: t('recordKinds.ticket', { defaultValue: 'ticket' }),
    'ticket-category': t('recordKinds.ticketCategory', { defaultValue: 'ticket category' }),
    'ticket-category-any': t('recordKinds.ticketCategory', { defaultValue: 'ticket category' }),
    'ticket-priority': t('recordKinds.ticketPriority', { defaultValue: 'ticket priority' }),
    'ticket-status': t('recordKinds.ticketStatus', { defaultValue: 'ticket status' }),
    'ticket-subcategory': t('recordKinds.ticketSubcategory', { defaultValue: 'ticket subcategory' }),
    user: t('recordKinds.user', { defaultValue: 'user' }),
    'user-or-team': t('recordKinds.userOrTeam', { defaultValue: 'user or team' }),
  };
  return labels[kind] ?? humanizeWorkflowRecordKind(kind);
};

/** Whether a word takes "an" (an opportunity, an asset) rather than "a". */
export const takesAnArticle = (word: string): boolean => /^[aeiou]/i.test(word.trim());
