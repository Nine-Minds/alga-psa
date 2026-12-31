import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useState } from 'react';
import { ITimeSheet } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';

interface ApprovalActionsProps {
  timeSheet: ITimeSheet;
  onApprove: () => void;
  onReject: (reason: string) => void;
  onRequestChanges: (changes: { entry_id: string; reason: string }[]) => void;
}

export function ApprovalActions({ timeSheet, onApprove, onReject, onRequestChanges }: ApprovalActionsProps) {
  const { t } = useTranslation('msp/time-entry');
  const [isRejectDialogOpen, setIsRejectDialogOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [isChangesDialogOpen, setIsChangesDialogOpen] = useState(false);
  const [changeRequests, setChangeRequests] = useState<{ entry_id: string; reason: string }[]>([]);

  const handleApprove = () => {
    onApprove();
  };

  const handleReject = () => {
    onReject(rejectReason);
    setIsRejectDialogOpen(false);
    setRejectReason('');
  };

  const handleRequestChanges = () => {
    onRequestChanges(changeRequests);
    setIsChangesDialogOpen(false);
    setChangeRequests([]);
  };

  const rejectFooter = (
    <FormActions
      id="approval-actions"
      form="approval-actions-form"
      mode="create"
      cancelId="cancel-reject-btn"
      saveId="confirm-reject-btn"
      saveLabel={t('approvalActions.confirm.reject', { defaultValue: 'Confirm reject' })}
      onCancel={() => setIsRejectDialogOpen(false)}
    />
  );

  const changesFooter = (
    <FormActions
      id="approval-actions-2"
      form="approval-actions-2-form"
      mode="create"
      cancelId="cancel-changes-btn"
      saveId="confirm-changes-btn"
      saveLabel={t('approvalActions.confirm.changes', { defaultValue: 'Confirm changes' })}
      onCancel={() => setIsChangesDialogOpen(false)}
    />
  );

  return (
    <div className="mb-field flex space-x-toolbar">
      <Button id="approve-timesheet-btn" onClick={handleApprove}>
        {t('common.actions.approve', { defaultValue: 'Approve' })}
      </Button>
      <Button id="reject-timesheet-btn" onClick={() => setIsRejectDialogOpen(true)}>
        {t('common.actions.reject', { defaultValue: 'Reject' })}
      </Button>
      <Button id="request-changes-btn" onClick={() => setIsChangesDialogOpen(true)}>
        {t('common.actions.requestChanges', { defaultValue: 'Request changes' })}
      </Button>

      <Dialog
        isOpen={isRejectDialogOpen}
        onClose={() => setIsRejectDialogOpen(false)}
        title={t('approvalActions.dialogs.rejectTitle', { defaultValue: 'Reject time sheet' })}
        footer={rejectFooter}
      >
        <DialogContent>
          <Form id="approval-actions-form" onSubmit={() => void (handleReject)()}>
          <FormField label={t('approvalActions.labels.rejectionReason', { defaultValue: 'Rejection reason' })}>
            <TextArea
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            placeholder={t('approvalActions.placeholders.rejectionReason', {
              defaultValue: 'Enter reason for rejection'
            })}
          />
          </FormField>
          </Form>
        </DialogContent>
      </Dialog>

      <Dialog
        isOpen={isChangesDialogOpen}
        onClose={() => setIsChangesDialogOpen(false)}
        title={t('approvalActions.dialogs.requestChangesTitle', { defaultValue: 'Request changes' })}
        footer={changesFooter}
      >
        <DialogContent>
          <Form id="approval-actions-2-form" onSubmit={() => void (handleRequestChanges)()}>
            <></>
          {/* Implement a form or interface for specifying change requests */}
          </Form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
