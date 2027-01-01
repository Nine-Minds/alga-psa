import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Card, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Dialog, DialogContent, DialogTitle } from '@alga-psa/ui/components/Dialog';
import Drawer from '@alga-psa/ui/components/Drawer';

// Seven headings inside a dialog, a drawer or an alert.
export function DialogHeadings({ t }) {
  return (
    <>
      <Dialog title={t('title')}><section><h3>{t('dates')}</h3></section></Dialog>
      <DialogContent><DialogTitle>{t('title')}</DialogTitle></DialogContent>
      <Dialog><Card><CardHeader><CardTitle>{t('billing')}</CardTitle></CardHeader></Card></Dialog>
      <Drawer><h2>{t('ticket')}</h2></Drawer>
      <Alert><h4>{t('attention')}</h4></Alert>
      <AlertDescription><h5>{t('details')}</h5></AlertDescription>
    </>
  );
}
