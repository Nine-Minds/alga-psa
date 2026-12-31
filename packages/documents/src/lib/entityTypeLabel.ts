import { formatEntityTypeLabel } from './documentUtils';

type Translate = (key: string, options: { defaultValue: string }) => string;

/** Label for a stored document association entity type ('common'). An unknown code is shown in words. */
export function documentEntityTypeLabel(entityType: string, t: Translate): string {
  switch (entityType) {
    case 'client':
      return t('documents.entityTypes.client', { defaultValue: 'Client' });
    case 'contact':
      return t('documents.entityTypes.contact', { defaultValue: 'Contact' });
    case 'ticket':
      return t('documents.entityTypes.ticket', { defaultValue: 'Ticket' });
    case 'asset':
      return t('documents.entityTypes.asset', { defaultValue: 'Asset' });
    case 'project_task':
      return t('documents.entityTypes.projectTask', { defaultValue: 'Project task' });
    case 'contract':
      return t('documents.entityTypes.contract', { defaultValue: 'Contract' });
    case 'quote':
      return t('documents.entityTypes.quote', { defaultValue: 'Quote' });
    case 'opportunity':
      return t('documents.entityTypes.opportunity', { defaultValue: 'Opportunity' });
    case 'invoice':
      return t('documents.entityTypes.invoice', { defaultValue: 'Invoice' });
    case 'sales_order':
      return t('documents.entityTypes.salesOrder', { defaultValue: 'Sales order' });
    case 'product':
      return t('documents.entityTypes.product', { defaultValue: 'Product' });
    case 'document':
      return t('documents.entityTypes.document', { defaultValue: 'Document' });
    case 'user':
      return t('documents.entityTypes.user', { defaultValue: 'User' });
    case 'tenant':
      return t('documents.entityTypes.tenant', { defaultValue: 'Tenant' });
    case 'team':
      return t('documents.entityTypes.team', { defaultValue: 'Team' });
    case 'interaction':
      return t('documents.entityTypes.interaction', { defaultValue: 'Interaction' });
    case 'project':
      return t('documents.entityTypes.project', { defaultValue: 'Project' });
    case 'schedule_entry':
      return t('documents.entityTypes.scheduleEntry', { defaultValue: 'Schedule entry' });
    case 'kb_article':
      return t('documents.entityTypes.kbArticle', { defaultValue: 'Knowledge base article' });
    default:
      return formatEntityTypeLabel(entityType);
  }
}

/**
 * The same type as a noun inside the picker's sentences ("Select client"). Kept apart from the
 * label because casing and grammatical case inside a sentence differ per language.
 */
export function documentEntityTypeNoun(entityType: string, t: Translate): string {
  switch (entityType) {
    case 'client':
      return t('documents.associatedEntityPicker.entityNouns.client', { defaultValue: 'client' });
    case 'contact':
      return t('documents.associatedEntityPicker.entityNouns.contact', { defaultValue: 'contact' });
    case 'ticket':
      return t('documents.associatedEntityPicker.entityNouns.ticket', { defaultValue: 'ticket' });
    case 'asset':
      return t('documents.associatedEntityPicker.entityNouns.asset', { defaultValue: 'asset' });
    case 'project_task':
      return t('documents.associatedEntityPicker.entityNouns.projectTask', { defaultValue: 'project task' });
    case 'contract':
      return t('documents.associatedEntityPicker.entityNouns.contract', { defaultValue: 'contract' });
    case 'quote':
      return t('documents.associatedEntityPicker.entityNouns.quote', { defaultValue: 'quote' });
    case 'opportunity':
      return t('documents.associatedEntityPicker.entityNouns.opportunity', { defaultValue: 'opportunity' });
    case 'product':
      return t('documents.associatedEntityPicker.entityNouns.product', { defaultValue: 'product' });
    default:
      return formatEntityTypeLabel(entityType).toLowerCase();
  }
}
