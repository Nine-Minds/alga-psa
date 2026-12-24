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
};

export function clientDependencyLabel(type: string, count: number, fallback: string, t: TFunction): string {
  const keys = DEPENDENCY_KEYS[type];
  if (!keys) return fallback;
  const [singularKey, singularDefault, pluralKey, pluralDefault] = keys;
  return count === 1
    ? t(singularKey, { defaultValue: singularDefault })
    : t(pluralKey, { defaultValue: pluralDefault });
}
