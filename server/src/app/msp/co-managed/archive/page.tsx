import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getSession } from '@alga-psa/auth';
import { requireCapabilityForPage } from '@alga-psa/core/capability/server';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import CoManagedArchive from '@/components/co-managed/CoManagedArchive';
import { getCoManagedArchive } from '@/lib/actions/coManagedArchiveActions';
import { CoManagedFeatureBoundary } from '@/components/co-managed/CoManagedFeatureBoundary';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function generateMetadata({ searchParams }: { searchParams?: Promise<{ record?: string }> }): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');
  const base = t('msp.coManaged.archive.title', { defaultValue: 'Co-managed archive' });
  const record = (await searchParams)?.record;
  if (typeof record !== 'string' || !UUID.test(record)) return { title: base };
  // The open record names the tab; the read is the same authorized one the page makes, so a record the
  // actor may not read never contributes a name.
  try {
    const result = await getCoManagedArchive({ operationId: record, page: 0 });
    const name = result.ok ? result.history.archive.clientName : null;
    return { title: name ? `${name} · ${base}` : base };
  } catch (error) {
    console.error('[co-managed archive] record title lookup failed', error);
    return { title: base };
  }
}

export const dynamic = 'force-dynamic';

// `serves`: the archive stays readable after the relationship ends and after a licence lapse.
export default async function CoManagedArchivePage() {
  const session = await getSession();
  const tenant = session?.user?.tenant;
  if (!tenant) notFound();
  await requireCapabilityForPage('co-managed', tenant, 'serves');
  return <CoManagedFeatureBoundary mode="serves" openWhenUnresolved><CoManagedArchive /></CoManagedFeatureBoundary>;
}
