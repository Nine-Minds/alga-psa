import { Button } from '@alga-psa/ui/components/Button';
import { CirclePlus, Plus, Plus as AddIcon, PlusCircle, PlusIcon, SquarePlus } from 'lucide-react';
import Link from 'next/link';

// Eleven hand-made create buttons, one per line.
export function CreateButtonVariants({ t, busy }) {
  return (
    <>
      <Button><Plus className="mr-2 h-4 w-4" /> {t('add')}</Button>
      <Button><AddIcon /> {t('add')}</Button>
      <Button aria-label={t('add')}><PlusIcon /></Button>
      <Button icon={<PlusCircle />}>{t('add')}</Button>
      <Button>{busy ? t('saving') : <><CirclePlus /> {t('add')}</>}</Button>
      <Button asChild><Link href="/msp/tickets/new"><SquarePlus /> {t('new')}</Link></Button>
      <button><Plus /> {t('add')}</button>
      <Button>+ {t('add')}</Button>
      <Button>{t('add', { defaultValue: '+ Add line' })}</Button>
      <button>{`+ ${t('add')}`}</button>
      <button>{t('add', '+ Line')}</button>
    </>
  );
}
