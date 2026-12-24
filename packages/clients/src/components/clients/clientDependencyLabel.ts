import type { TFunction } from 'i18next';

// Singular key and text, then plural key and text, by the dependency type the delete check returns.
const DEPENDENCY_KEYS: Record<string, [string, string, string, string]> = {
  contact: ['clientsPage.dependency.contact', 'contact', 'clientsPage.dependency.contacts', 'contacts'],
  ticket: ['clientsPage.dependency.ticket', 'ticket', 'clientsPage.dependency.tickets', 'tickets'],
  project: ['clientsPage.dependency.project', 'project', 'clientsPage.dependency.projects', 'projects'],
  invoice: ['clientsPage.dependency.invoice', 'invoice', 'clientsPage.dependency.invoices', 'invoices'],
  document: ['clientsPage.dependency.document', 'document', 'clientsPage.dependency.documents', 'documents'],
  interaction: ['clientsPage.dependency.interaction', 'interaction', 'clientsPage.dependency.interactions', 'interactions'],
  asset: ['clientsPage.dependency.asset', 'asset', 'clientsPage.dependency.assets', 'assets'],
  usage: ['clientsPage.dependency.serviceUsageRecord', 'service usage record', 'clientsPage.dependency.serviceUsageRecords', 'service usage records'],
  bucket_usage: ['clientsPage.dependency.bucketUsageRecord', 'bucket usage record', 'clientsPage.dependency.bucketUsageRecords', 'bucket usage records'],
  invoice_copy_recipient: ['clientsPage.dependency.invoiceCopyRecipient', 'invoice copy recipient', 'clientsPage.dependency.invoiceCopyRecipients', 'invoice copy recipients'],
  survey_invitation: ['clientsPage.dependency.surveyInvitation', 'survey invitation', 'clientsPage.dependency.surveyInvitations', 'survey invitations'],
  survey_response: ['clientsPage.dependency.surveyResponse', 'survey response', 'clientsPage.dependency.surveyResponses', 'survey responses'],
  ticket_material: ['clientsPage.dependency.ticketMaterial', 'ticket material', 'clientsPage.dependency.ticketMaterials', 'ticket materials'],
  project_material: ['clientsPage.dependency.projectMaterial', 'project material', 'clientsPage.dependency.projectMaterials', 'project materials'],
  asset_association: ['clientsPage.dependency.assetAssociation', 'asset association', 'clientsPage.dependency.assetAssociations', 'asset associations'],
  co_managed_workspace: ['clientsPage.dependency.coManagedWorkspace', 'co-managed IT workspace', 'clientsPage.dependency.coManagedWorkspaces', 'co-managed IT workspaces'],
  co_managed_seat_arrangement: ['clientsPage.dependency.coManagedSeatArrangement', 'co-managed IT seat arrangement', 'clientsPage.dependency.coManagedSeatArrangements', 'co-managed IT seat arrangements'],
};

export function clientDependencyLabel(type: string, count: number, fallback: string, t: TFunction): string {
  const keys = DEPENDENCY_KEYS[type];
  if (!keys) return fallback;
  const [singularKey, singularDefault, pluralKey, pluralDefault] = keys;
  return count === 1
    ? t(singularKey, { defaultValue: singularDefault })
    : t(pluralKey, { defaultValue: pluralDefault });
}
