import { TextEditor } from '@alga-psa/ui/editor';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.shareDocument.title', { defaultValue: 'Share document' }),
  };
}

// NOTE: Currently not being saved in the Database
export default async function TaskList() {
  const { t } = await getServerTranslation(undefined, 'common');

  return (
    <div className='pb-page-edge'>
      <form className='max-w-3xl w-full grid place-items-center'>
        <div className='text-3xl text-center text-[rgb(var(--color-primary-700))] mb-block'>{t('pages.titles.documentEditor')}</div>
        <TextEditor roomName='tip-tap-test' />
      </form>
    </div>
  );
}
