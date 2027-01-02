'use client';


import React, { useState, useEffect } from 'react';
import {
  getTicketNumberSettings,
  updateTicketPrefix,
  updateInitialValue,
  updateLastNumber,
  updatePaddingLength
} from '@alga-psa/tickets/actions/ticket-number-actions/ticketNumberActions';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Edit2, Info } from 'lucide-react';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { getCurrentUser } from '@alga-psa/user-composition/actions/userQueryActions';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface TicketNumberSettings {
  prefix: string;
  last_number: number;
  initial_value: number | null;
  padding_length: number;
}

const TicketNumberingSettings = () => {
  const { t } = useTranslation('msp/settings');
  // General state
  const [settings, setSettings] = useState<TicketNumberSettings | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Editing state
  const [isEditing, setIsEditing] = useState(false);
  const [showConfirmation, setShowConfirmation] = useState(false);

  // Form state
  const [formState, setFormState] = useState<Partial<TicketNumberSettings>>({});

  useEffect(() => {
    const init = async () => {
      try {
        const [numberSettings, user] = await Promise.all([
          getTicketNumberSettings(),
          getCurrentUser()
        ]);

        if (!numberSettings) {
          setError(t('ticketing.numbering.messages.error.noSettings'));
          return;
        }

        setSettings(numberSettings);
        setFormState(numberSettings);
        setIsAdmin(user?.roles?.some(role => role.role_name.toLowerCase() === 'admin') ?? false);
      } catch (err) {
        setError(t('ticketing.numbering.messages.error.loadFailed'));
        console.error('Error:', err);
      }
    };

    init();
  }, []);

  const handleInputChange = (patch: Partial<TicketNumberSettings>) => {
    setFormState(prev => ({ ...prev, ...patch }));
  };

  const handleSave = async () => {
    try {
      setError(null);

      if (!settings) return;

      // Update each field that changed
      if (formState.prefix !== settings.prefix) {
        await updateTicketPrefix(formState.prefix || '');
      }

      if (formState.padding_length !== settings.padding_length) {
        const result = await updatePaddingLength(formState.padding_length!);
        if (!result.success) {
          throw new Error(result.error || t('ticketing.numbering.messages.error.updatePaddingFailed'));
        }
      }

      if (formState.last_number !== settings.last_number) {
        const result = await updateLastNumber(formState.last_number!);
        if (!result.success) {
          throw new Error(result.error || t('ticketing.numbering.messages.error.updateLastNumberFailed'));
        }
      }

      if (settings.initial_value === null && formState.initial_value !== null) {
        const result = await updateInitialValue(formState.initial_value!);
        if (!result.success) {
          throw new Error(result.error || t('ticketing.numbering.messages.error.updateInitialValueFailed'));
        }
      }

      // Reload settings
      const updatedSettings = await getTicketNumberSettings();
      setSettings(updatedSettings);
      setFormState(updatedSettings);
      toast.success(t('ticketing.numbering.messages.success.updated'));
      setIsEditing(false);
      setShowConfirmation(false);
    } catch (err) {
      console.error(err);
      setError(t('ticketing.numbering.messages.error.updateFailed'));
    }
  };

  const handleCancel = () => {
    setError(null);
    setFormState(settings || {});
    setIsEditing(false);
  };

  if (!settings) {
    return <div>{t('ticketing.numbering.loading')}</div>;
  }

  const nextNumber = isEditing
    ? parseInt((formState.last_number?.toString() ?? '0'), 10) + 1
    : parseInt(settings.last_number.toString(), 10) + 1;

  const paddingLength = isEditing
    ? formState.padding_length ?? 6
    : settings.padding_length ?? 6;

  const prefix = isEditing
    ? (formState.prefix ?? '')
    : (settings.prefix ?? '');

  const paddedNumber = paddingLength > 0
    ? nextNumber.toString().padStart(paddingLength, '0')
    : nextNumber.toString();
  const previewNumber = `${prefix}${paddedNumber}`;

  const InfoTooltip: React.FC<{ text: string }> = ({ text }) => (
    <div className="group relative inline-block ml-toolbar">
      <Info className="h-4 w-4 text-gray-400 cursor-help" />
      <div className="hidden group-hover:block absolute z-10 w-64 p-inset mt-fact text-sm text-white bg-gray-900 rounded-lg shadow-lg -left-28">
        {text}
      </div>
    </div>
  );

  return (
    <div className="bg-white p-card rounded-lg shadow-sm">
      {error && (
        <Alert variant="destructive" className="mb-block">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {/* Section Header */}
      <div className="mb-block">
        <h3 className="text-base font-semibold text-gray-900">{t('ticketing.numbering.title')}</h3>
        <p className="text-sm text-gray-500 mt-title">{t('ticketing.numbering.description')}</p>
      </div>

      <div className="space-y-field">
        {/* Prefix Field */}
        <div>
          <div className="flex items-center mb-head">
            <Label htmlFor="ticket-prefix-input" className="text-sm font-medium text-gray-700">
              {t('ticketing.numbering.fields.prefix.label')}
            </Label>
            <InfoTooltip text={t('ticketing.numbering.fields.prefix.help')} />
          </div>
          <div className="flex items-center space-x-toolbar">
            <Input
              id="ticket-prefix-input"
              value={isEditing ? (formState.prefix ?? '') : (settings.prefix ?? '')}
              onChange={(e) => handleInputChange({ prefix: e.target.value })}
              disabled={!isEditing}
              className="!w-48"
              placeholder={t('ticketing.numbering.fields.prefix.placeholder')}
            />
            {!isEditing && isAdmin && (
              <Button
                id="edit-ticket-settings-button"
                variant="ghost"
                size="icon"
                onClick={() => setIsEditing(true)}
              >
                <Edit2 className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>

        {/* Minimum Digits Field */}
        <div>
          <div className="flex items-center mb-head">
            <Label htmlFor="ticket-padding-length-input" className="text-sm font-medium text-gray-700">
              {t('ticketing.numbering.fields.minimumDigits.label')}
            </Label>
            <InfoTooltip text={t('ticketing.numbering.fields.minimumDigits.help')} />
          </div>
          <div className="flex items-center space-x-toolbar">
            <NumericInput
              id="ticket-padding-length-input"
              disabled={!isEditing}
              className="!w-48"
              maxDecimals={0}
              min={0}
              max={10}
              value={isEditing ? formState.padding_length : settings.padding_length ?? 6}
              onChange={(value) => handleInputChange({ padding_length: value ?? 0 })}
            />
          </div>
        </div>

        {/* Initial Value Field (only if not yet set) */}
        {settings.initial_value === null && (
          <div>
            <div className="flex items-center mb-head">
              <Label htmlFor="ticket-initial-value-input" className="text-sm font-medium text-gray-700">
                {t('ticketing.numbering.fields.initialValue.label')}
              </Label>
              <InfoTooltip text={t('ticketing.numbering.fields.initialValue.help')} />
            </div>
            <div className="flex items-center space-x-toolbar">
              <NumericInput
                id="ticket-initial-value-input"
                disabled={!isEditing}
                className="!w-48"
                maxDecimals={0}
                min={1}
                value={isEditing ? formState.initial_value : undefined}
                onChange={(value) => handleInputChange({ initial_value: value ?? null })}
              />
            </div>
          </div>
        )}

        {/* Last Used Number Field */}
        <div>
          <div className="flex items-center mb-head">
            <Label htmlFor="ticket-last-number-input" className="text-sm font-medium text-gray-700">
              {t('ticketing.numbering.fields.lastUsedNumber.label')}
            </Label>
            <InfoTooltip text={t('ticketing.numbering.fields.lastUsedNumber.help')} />
          </div>
          <div className="flex items-center space-x-toolbar">
            <NumericInput
              id="ticket-last-number-input"
              disabled={!isEditing}
              className="!w-48"
              maxDecimals={0}
              min={settings.initial_value ?? 1}
              value={isEditing ? formState.last_number : settings.last_number}
              onChange={(value) => handleInputChange({ last_number: value })}
            />
          </div>
        </div>

        {/* Preview Section */}
        <div className="pt-block border-t">
          <div className="mb-head">
            <Label className="text-sm font-medium text-gray-700">
              {t('ticketing.numbering.fields.nextPreview.label')}
            </Label>
            <p className="text-xs text-gray-500 mt-title">{t('ticketing.numbering.fields.nextPreview.help')}</p>
          </div>
          <div className="inline-block p-tile bg-gray-50 border border-gray-200 rounded-lg">
            <span className="text-2xl font-identifier font-semibold text-gray-900">{previewNumber}</span>
          </div>
        </div>

        {/* Action Buttons */}
        {isEditing && (
          <FormActions
            id="ticket-settings"
            cancelId="cancel-ticket-settings-button"
            saveId="save-ticket-settings-button"
            mode="edit"
            saveDisabled={!isAdmin}
            onCancel={handleCancel}
            onSave={() => setShowConfirmation(true)}
            className="justify-start pt-block"
          />
        )}
      </div>

      <ConfirmationDialog
        id="ticket-settings-confirmation-dialog"
        isOpen={showConfirmation}
        onClose={() => setShowConfirmation(false)}
        onConfirm={handleSave}
        title={t('ticketing.numbering.dialog.title')}
        message={t('ticketing.numbering.dialog.message')}
        confirmLabel={t('ticketing.numbering.dialog.confirm')}
      />
    </div>
  );
};

export default TicketNumberingSettings;
