import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';

// Six dialog footers without FormActions.
export function DialogFooters({ t, onClose, isEdit }) {
  const footer = <Button onClick={onClose}>{t('actions.close')}</Button>;
  return (
    <>
      <Dialog><DialogFooter><Button onClick={onClose}>{t('actions.cancel')}</Button></DialogFooter></Dialog>
      <Dialog footer={<div className="flex justify-end"><Button>{t('actions.cancel')}</Button></div>} />
      <Dialog footer={footer} />
      <ShareDialog footer={isEdit ? <Button>{t('send')}</Button> : null} />
      <Dialog><form><div className="mt-4 flex justify-end gap-2"><Button id="cancel-edit">{t('no')}</Button></div></form></Dialog>
      <Dialog><div className="flex justify-between"><button>{t('actions.close')}</button><FormActions id="a" mode="edit" /></div></Dialog>
    </>
  );
}
