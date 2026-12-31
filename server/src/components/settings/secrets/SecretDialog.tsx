'use client';

import { useRef, useState, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Form, type FormHandle } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import {
  createSecret,
  updateSecret,
  validateSecretName
} from '@alga-psa/tenancy/actions/tenant-secret-actions';
import type { TenantSecretMetadata } from '@alga-psa/workflows/secrets';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Eye, EyeOff } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface SecretDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  secret: TenantSecretMetadata | null;
  onSuccess: () => void;
}

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

export default function SecretDialog({
  open,
  onOpenChange,
  secret,
  onSuccess
}: SecretDialogProps) {
  const { t } = useTranslation('msp/settings');
  const isEditing = !!secret;

  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [description, setDescription] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [saving, setSaving] = useState(false);
  const [nameErrors, setNameErrors] = useState<string[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const formRef = useRef<FormHandle>(null);

  // Reset form when dialog opens/closes or secret changes
  useEffect(() => {
    if (open) {
      if (secret) {
        setName(secret.name);
        setValue(''); // Never pre-fill value for security
        setDescription(secret.description ?? '');
      } else {
        setName('');
        setValue('');
        setDescription('');
      }
      setShowValue(false);
      setNameErrors([]);
      setSaveError(null);
    }
  }, [open, secret]);

  // Validate name on change (debounced)
  useEffect(() => {
    if (!open || isEditing || !name) {
      setNameErrors([]);
      return;
    }

    const timeoutId = setTimeout(async () => {
      try {
        const result = await validateSecretName(name);
        setNameErrors(result.errors);
      } catch (error) {
        console.error('Failed to validate secret name:', error);
      }
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [name, open, isEditing]);

  const handleSubmit = async () => {
    setSaveError(null);
    if (isEditing && !value && description === (secret.description ?? '')) {
      setSaveError(t('secrets.messages.error.noChanges'));
      return;
    }

    try {
      setSaving(true);

      if (isEditing) {
        const result = await updateSecret(secret.name, {
          value: value || undefined,
          description: description || undefined
        });
        if (isReturnedActionError(result)) {
          setSaveError(getErrorMessage(result));
          return;
        }
        toast.success(t('secrets.messages.success.updated', { name: secret.name }));
      } else {
        // Save may come before the check that follows the typing.
        const { errors } = await validateSecretName(name);
        if (errors.length > 0) {
          // The form finds the errors on its fields, so they have to be there before it looks.
          flushSync(() => setNameErrors(errors));
          formRef.current?.check();
          return;
        }
        const result = await createSecret({
          name,
          value,
          description: description || undefined
        });
        if (isReturnedActionError(result)) {
          setSaveError(getErrorMessage(result));
          return;
        }
        toast.success(t('secrets.messages.success.created', { name }));
      }

      onSuccess();
    } catch (error) {
      console.error('Failed to save secret:', error);
      setSaveError(t('secrets.messages.error.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleNameChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    // Auto-uppercase and replace invalid characters
    const normalized = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    setName(normalized);
  };

  return (
    <Dialog
      isOpen={open}
      onClose={() => !saving && onOpenChange(false)}
      title={isEditing ? t('secrets.dialog.editTitle') : t('secrets.dialog.createTitle')}
      footer={
        <FormActions
          id="secret-dialog"
          cancelId="cancel-secret-dialog"
          saveId="save-secret-button"
          form="secret-dialog-form"
          mode={isEditing ? 'edit' : 'create'}
          isSaving={saving}
          onCancel={() => onOpenChange(false)}
        />
      }
    >
      <Form id="secret-dialog-form" ref={formRef} onSubmit={() => void handleSubmit()} error={saveError}>
        <FormField
          label={t('secrets.dialog.fields.name.label')}
          required={!isEditing}
          help={isEditing ? undefined : t('secrets.dialog.fields.name.help')}
          error={isEditing || name ? nameErrors : t('secrets.messages.error.nameRequired')}
        >
          <Input
            id="secret-name"
            value={name}
            onChange={handleNameChange}
            placeholder={t('secrets.dialog.fields.name.placeholder')}
            disabled={isEditing || saving}
            className="font-identifier"
          />
        </FormField>

        <FormField
          label={t('secrets.dialog.fields.value.label')}
          required={!isEditing}
          help={isEditing ? t('secrets.dialog.fields.value.editHelp') : undefined}
          error={isEditing || value ? null : t('secrets.messages.error.valueRequired')}
        >
          <div className="relative">
            <Input
              id="secret-value"
              type={showValue ? 'text' : 'password'}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={isEditing ? t('secrets.dialog.fields.value.editPlaceholder') : t('secrets.dialog.fields.value.placeholder')}
              disabled={saving}
              className="pr-10"
            />
            <Button
              id="secret-value-visibility"
              type="button"
              variant="icon"
              size="icon"
              aria-label={showValue ? t('secrets.dialog.fields.value.hide') : t('secrets.dialog.fields.value.show')}
              onClick={() => setShowValue(!showValue)}
              className="absolute right-3 top-1/2 -translate-y-1/2"
            >
              {showValue ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </Button>
          </div>
        </FormField>

        <FormField label={t('secrets.dialog.fields.description.label')}>
          <TextArea
            id="secret-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t('secrets.dialog.fields.description.placeholder')}
            disabled={saving}
            rows={3}
          />
        </FormField>
      </Form>
    </Dialog>
  );
}
