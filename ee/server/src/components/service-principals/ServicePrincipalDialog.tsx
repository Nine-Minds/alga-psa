'use client';

import { FormRow } from '@alga-psa/ui/components/FormSection';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Switch } from '@alga-psa/ui/components/Switch';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  createServicePrincipalAction,
  setServicePrincipalRolesAction,
  updateServicePrincipalAction,
  type MspRoleOption,
  type ServicePrincipalRow,
} from '../../lib/actions/service-principal-actions';

export interface ServicePrincipalDialogProps {
  isOpen: boolean;
  /** Null creates; a row edits. */
  principal: ServicePrincipalRow | null;
  roles: MspRoleOption[];
  rateLimitCeiling: { maxTokens: number; refillPerMin: number };
  onClose: () => void;
  onSaved: () => void;
}

/** Create/edit dialog: name, description, MSP roles, act-as and the optional rate-limit override. */
export function ServicePrincipalDialog({
  isOpen,
  principal,
  roles,
  rateLimitCeiling,
  onClose,
  onSaved,
}: ServicePrincipalDialogProps) {
  const { t } = useTranslation('msp/settings');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [roleIds, setRoleIds] = useState<string[]>([]);
  const [allowActAs, setAllowActAs] = useState(false);
  const [maxTokens, setMaxTokens] = useState('');
  const [refill, setRefill] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setName(principal?.name ?? '');
    setDescription(principal?.description ?? '');
    setRoleIds(principal?.role_ids ?? []);
    setAllowActAs(principal?.allow_act_as ?? false);
    setMaxTokens(principal?.rate_limit_max_tokens != null ? String(principal.rate_limit_max_tokens) : '');
    setRefill(principal?.rate_limit_refill_per_min != null ? String(principal.rate_limit_refill_per_min) : '');
    setError(null);
  }, [isOpen, principal]);

  const toggleRole = (roleId: string, checked: boolean) =>
    setRoleIds((current) => (checked ? Array.from(new Set([...current, roleId])) : current.filter((id) => id !== roleId)));

  const parsed = (value: string): number | null => (value.trim() === '' ? null : Number(value));
  const tokens = parsed(maxTokens);
  const perMin = parsed(refill);
  const rateError = (value: number | null, other: number | null, max: number) => {
    const invalid = value === null ? other !== null : !Number.isInteger(value) || value < 1 || value > max;
    return invalid ? t('servicePrincipals.dialog.rateLimitInvalid', {
      defaultValue: 'Enter both rate-limit values, within the maximums shown, or leave both empty.',
    }) : null;
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      if (principal) {
        await updateServicePrincipalAction(principal.user_id, {
          name: name.trim(),
          description: description.trim() || null,
          allowActAs,
          rateLimitMaxTokens: tokens,
          rateLimitRefillPerMin: perMin,
        });
        await setServicePrincipalRolesAction(principal.user_id, roleIds);
      } else {
        await createServicePrincipalAction({
          kind: 'api',
          name: name.trim(),
          description: description.trim() || null,
          allowActAs,
          roleIds,
          rateLimitMaxTokens: tokens,
          rateLimitRefillPerMin: perMin,
        });
      }
      onSaved();
    } catch (err) {
      handleError(err, t('servicePrincipals.dialog.saveFailed', { defaultValue: 'Failed to save service principal' }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      id="service-principal-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={
        principal
          ? t('servicePrincipals.dialog.editTitle', { defaultValue: 'Edit service principal' })
          : t('servicePrincipals.dialog.createTitle', { defaultValue: 'New service principal' })
      }
      footer={
        <FormActions
          id="service-principal"
          mode={principal ? 'edit' : 'create'}
          isSaving={saving}
          onCancel={onClose}
          form="service-principal-form"
        />
      }
    >
      <DialogContent>
        <Form id="service-principal-form" onSubmit={handleSave} error={error}>
          <FormField
            label={t('servicePrincipals.dialog.name', { defaultValue: 'Name' })}
            required
            error={name.trim() ? null : t('servicePrincipals.dialog.nameRequired', { defaultValue: 'A name is required' })}
          >
            <Input
              id="service-principal-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </FormField>
          <FormField label={t('servicePrincipals.dialog.description', { defaultValue: 'Description' })}>
            <TextArea
              id="service-principal-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </FormField>
          <div className="space-y-label">
            <p className="text-sm font-medium">{t('servicePrincipals.dialog.roles', { defaultValue: 'Roles' })}</p>
            <div className="grid gap-field sm:grid-cols-2">
              {roles.map((role) => (
                <FormField key={role.role_id} layout="inline" label={role.role_name}>
                  <Checkbox
                    id={`service-principal-role-${role.role_id}`}
                    checked={roleIds.includes(role.role_id)}
                    onChange={(e) => toggleRole(role.role_id, e.target.checked)}
                  />
                </FormField>
              ))}
            </div>
          </div>
          <FormField
            layout="inline"
            label={t('servicePrincipals.dialog.allowActAs', { defaultValue: 'Allow acting on behalf of a user' })}
            help={t('servicePrincipals.dialog.allowActAsHelp', {
              defaultValue: 'When enabled, requests can act as an active internal user. Each action must be allowed for both the principal and that user.',
            })}
          >
            <Switch id="service-principal-allow-act-as" checked={allowActAs} onCheckedChange={setAllowActAs} />
          </FormField>
          <div className="space-y-label">
            <p className="text-sm font-medium">{t('servicePrincipals.dialog.rateLimit', { defaultValue: 'Rate limit override (optional)' })}</p>
            <FormRow>
              <FormField error={rateError(tokens, perMin, rateLimitCeiling.maxTokens)} label={t('servicePrincipals.dialog.rateLimitBurst', {
                  defaultValue: 'Burst size (max {{max}})',
                  max: rateLimitCeiling.maxTokens,
                })}>
                <NumericInput
                  id="service-principal-rate-max"
                  maxDecimals={0}
                  min={1}
                  max={rateLimitCeiling.maxTokens}
                  value={textToNumber(maxTokens)}
                  onChange={(value) => setMaxTokens(numberToText(value))}
                />
              </FormField>
              <FormField error={rateError(perMin, tokens, rateLimitCeiling.refillPerMin)} label={t('servicePrincipals.dialog.rateLimitRefill', {
                  defaultValue: 'Requests per minute (max {{max}})',
                  max: rateLimitCeiling.refillPerMin,
                })}>
                <NumericInput
                  id="service-principal-rate-refill"
                  maxDecimals={0}
                  min={1}
                  max={rateLimitCeiling.refillPerMin}
                  value={textToNumber(refill)}
                  onChange={(value) => setRefill(numberToText(value))}
                />
              </FormField>
            </FormRow>
          </div>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

export default ServicePrincipalDialog;
