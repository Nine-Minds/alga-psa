import BackButton from '@/components/common/BackButton';
import { Button } from '@alga-psa/ui/components/Button';
import { ArrowLeft, ArrowLeft as GoBackIcon, ChevronLeft } from 'lucide-react';
import Link from 'next/link';

// Nine hand-made back controls, one per line.
export function BackNavVariants({ t }) {
  return (
    <>
      <Button><ArrowLeft /> Contracts</Button>
      <Button icon={<GoBackIcon />}>Contracts</Button>
      <Button asChild><Link href="/msp/contracts"><ArrowLeft /></Link></Button>
      <Button id="settings-back-to-main"><ChevronLeft /></Button>
      <a href="/msp"><ChevronLeft /> {t('nav.goBack')}</a>
      <a href="/msp"><ChevronLeft /> Back to dashboard</a>
      <Button asChild><Link href="/auth">← {t('signIn')}</Link></Button>
      <Link href="/auth">{t('signIn', { defaultValue: `← Sign in` })}</Link>
      <BackButton><ArrowLeft /> Back</BackButton>
    </>
  );
}
