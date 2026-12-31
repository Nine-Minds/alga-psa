'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useState } from 'react';
import toast from 'react-hot-toast';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { Switch } from '@alga-psa/ui/components/Switch';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  createClientContactGroup,
  updateClientContactGroup,
  type ClientContactGroup,
  type ContactGroupOptions,
} from '../../../actions/contactGroupActions';
import type { ContactGroupScope, ContactGroupServiceRequestScope } from '../../../lib/contactGroupValidation';
import { isContactGroupError } from './contactGroupsResult';

interface ContactGroupFormDialogProps {
  clientId: string;
  /** Omitted when creating. */
  group?: ClientContactGroup;
  boards: ContactGroupOptions['boards'];
  onClose: () => void;
  onSaved: () => void;
}

/** Mounted only while open, so its state starts from `group` each time. */
export default function ContactGroupFormDialog({ clientId, group, boards, onClose, onSaved }: ContactGroupFormDialogProps) {
  const { t } = useTranslation('msp/clients');
  const [name, setName] = useState(group?.name ?? '');
  const [description, setDescription] = useState(group?.description ?? '');
  const [limitsPortal, setLimitsPortal] = useState(group?.limits_portal_visibility ?? false);
  const [boardIds, setBoardIds] = useState<string[]>(group?.boards.map((board) => board.board_id) ?? []);
  const [scopes, setScopes] = useState<Record<'ticket' | 'asset' | 'project', ContactGroupScope>>({
    ticket: group?.ticket_scope ?? 'client',
    asset: group?.asset_scope ?? 'client',
    project: group?.project_scope ?? 'client',
  });
  const [serviceRequestScope, setServiceRequestScope] = useState<ContactGroupServiceRequestScope>(
    group?.service_request_scope ?? 'contact'
  );
  const [isSaving, setIsSaving] = useState(false);

  const memberCount = group?.members.length ?? 0;
  // A board that went inactive stays listed while the group still has it.
  const selectableBoards = [
    ...boards,
    ...(group?.boards ?? []).filter((stored) => !boards.some((board) => board.board_id === stored.board_id)),
  ];

  const toggleBoard = (boardId: string) =>
    setBoardIds((current) => current.includes(boardId) ? current.filter((id) => id !== boardId) : [...current, boardId]);

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const payload = {
        name: name.trim(),
        description: description.trim() || null,
        limitsPortalVisibility: limitsPortal,
        serviceRequestScope,
        ...(limitsPortal
          ? { boardIds, ticketScope: scopes.ticket, assetScope: scopes.asset, projectScope: scopes.project }
          : {}),
      };
      const result = group
        ? await updateClientContactGroup(group.group_id, payload)
        : await createClientContactGroup(clientId, payload);
      if (isContactGroupError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(group ? t('clientDetails.contactGroups.updated') : t('clientDetails.contactGroups.created'));
      onSaved();
    } catch (error) {
      console.error('Failed to save contact group:', error);
      toast.error(t('clientDetails.contactGroups.saveFailed'));
    } finally {
      setIsSaving(false);
    }
  };

  const scopeFields = [
    {
      scope: 'ticket' as const,
      label: t('clientDetails.contactGroups.scopeLabel'),
      client: t('clientDetails.contactGroups.scopeClient'),
      clientDescription: t('clientDetails.contactGroups.scopeClientDescription'),
      contact: t('clientDetails.contactGroups.scopeContact'),
      contactDescription: t('clientDetails.contactGroups.scopeContactDescription'),
    },
    {
      scope: 'asset' as const,
      label: t('clientDetails.contactGroups.assetScopeLabel'),
      client: t('clientDetails.contactGroups.assetScopeClient'),
      clientDescription: t('clientDetails.contactGroups.assetScopeClientDescription'),
      contact: t('clientDetails.contactGroups.assetScopeContact'),
      contactDescription: t('clientDetails.contactGroups.assetScopeContactDescription'),
    },
    {
      scope: 'project' as const,
      label: t('clientDetails.contactGroups.projectScopeLabel'),
      client: t('clientDetails.contactGroups.projectScopeClient'),
      clientDescription: t('clientDetails.contactGroups.projectScopeClientDescription'),
      contact: t('clientDetails.contactGroups.projectScopeContact'),
      contactDescription: t('clientDetails.contactGroups.projectScopeContactDescription'),
    },
  ];

  return (
    <Dialog
      id="client-contact-groups-form-dialog"
      isOpen
      onClose={onClose}
      title={group ? t('clientDetails.contactGroups.editTitle') : t('clientDetails.contactGroups.createTitle')}
      footer={
        <FormActions
          id="contact-group-form-dialog"
          form="contact-group-form-dialog-form"
          mode={group ? 'edit' : 'create'}
          cancelId="client-contact-groups-form-cancel-button"
          saveId="client-contact-groups-form-save-button"
          onCancel={onClose}
          isSaving={isSaving}
        />
      }
    >
      <DialogContent className="space-y-field">
        <Form id="contact-group-form-dialog-form" onSubmit={() => void handleSave()}>
        <FormField label={t('clientDetails.contactGroups.nameLabel')} required error={String((name) ?? '').trim() ? null : t('common:form.missing.enterName')}>
          <Input
            id="client-contact-groups-name-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={isSaving}
          />
        </FormField>
        <FormField label={t('clientDetails.contactGroups.descriptionLabel')}>
          <TextArea
            id="client-contact-groups-description-input"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder={t('clientDetails.contactGroups.descriptionPlaceholder')}
            rows={2}
            disabled={isSaving}
          />
        </FormField>

        <section id="client-contact-groups-portal-section" className="space-y-field border-t border-[rgb(var(--color-border-200))] pt-field">
          <h4 className="text-sm font-semibold">{t('clientDetails.contactGroups.portalSection')}</h4>
          <div className="space-y-fact">
            <FormField layout="inline" label={t('clientDetails.contactGroups.limitPortalLabel')}>
              <Switch
              id="client-contact-groups-limit-portal-switch"
              aria-label={t('clientDetails.contactGroups.limitPortalLabel')}
              checked={limitsPortal}
              onCheckedChange={setLimitsPortal}
              disabled={isSaving}
            />
            </FormField>
            <p className="text-sm text-muted-foreground">{t('clientDetails.contactGroups.limitPortalHelp')}</p>
          </div>

          {!limitsPortal && group?.limits_portal_visibility && memberCount > 0 && (
            <Alert id="client-contact-groups-limit-off-note" variant="warning">
              <AlertDescription>{t('clientDetails.contactGroups.limitOffWidensNote', { count: memberCount })}</AlertDescription>
            </Alert>
          )}

          {limitsPortal && (
            <>
              <div className="space-y-2">
                <Label>{t('clientDetails.contactGroups.boardsLabel')}</Label>
                {selectableBoards.length > 0 ? (
                  <div className="space-y-fact rounded-lg border p-tile max-h-56 overflow-y-auto">
                    {selectableBoards.map((board) => (
                      <FormField key={board.board_id} layout="inline" label={board.board_name}>
                        <Checkbox
                        id={`client-contact-groups-board-${board.board_id}`}
                        checked={boardIds.includes(board.board_id)}
                        onChange={() => toggleBoard(board.board_id)}
                        disabled={isSaving}
                      />
                      </FormField>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">{t('clientDetails.contactGroups.noBoards')}</p>
                )}
                {boardIds.length === 0 && (
                  <Alert id="client-contact-groups-no-boards-warning" variant="warning">
                    <AlertDescription>
                      {t('clientDetails.contactGroups.noBoardsWarning')}
                      {memberCount > 0 && <> {t('clientDetails.contactGroups.noBoardsWarningMembers', { count: memberCount })}</>}
                    </AlertDescription>
                  </Alert>
                )}
              </div>
              {scopeFields.map((field) => (
                <RadioGroup
                  key={field.scope}
                  id={`client-contact-groups-${field.scope}-scope`}
                  name={`client-contact-groups-${field.scope}-scope`}
                  label={field.label}
                  value={scopes[field.scope]}
                  onChange={(value) => setScopes((current) => ({ ...current, [field.scope]: value as ContactGroupScope }))}
                  disabled={isSaving}
                  orientation="vertical"
                  options={[
                    { value: 'client', label: field.client, description: field.clientDescription },
                    { value: 'contact', label: field.contact, description: field.contactDescription },
                  ]}
                />
              ))}
            </>
          )}

          <div className="space-y-fact">
            <RadioGroup
              id="client-contact-groups-service-request-scope"
              name="client-contact-groups-service-request-scope"
              label={t('clientDetails.contactGroups.serviceRequestScopeLabel')}
              value={serviceRequestScope}
              onChange={(value) => setServiceRequestScope(value as ContactGroupServiceRequestScope)}
              disabled={isSaving}
              orientation="vertical"
              options={[
                {
                  value: 'contact',
                  label: t('clientDetails.contactGroups.serviceRequestScopeContact'),
                  description: t('clientDetails.contactGroups.serviceRequestScopeContactDescription'),
                },
                {
                  value: 'group',
                  label: t('clientDetails.contactGroups.serviceRequestScopeGroup'),
                  description: t('clientDetails.contactGroups.serviceRequestScopeGroupDescription'),
                },
                {
                  value: 'client',
                  label: t('clientDetails.contactGroups.serviceRequestScopeClient'),
                  description: t('clientDetails.contactGroups.serviceRequestScopeClientDescription'),
                },
              ]}
            />
            <p className="text-sm text-muted-foreground">{t('clientDetails.contactGroups.serviceRequestScopeHelp')}</p>
          </div>
        </section>

        </Form>
      </DialogContent>
    </Dialog>
  );
}
