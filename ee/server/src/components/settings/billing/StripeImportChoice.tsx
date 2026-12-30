'use client';

/** The "Import to" cell: the one choice a row has. */

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { ClientPicker, type PickerClientOption } from '@alga-psa/ui/components/ClientPicker';
import type { AlgaState, MatchOutcome, RowPlan, RowTarget, StripeCustomerSnapshot } from '@ee/lib/payments/stripeImportClassifier';

const NEW_PROFILE = '__new__';

export interface StripeImportChoiceProps {
  customer: StripeCustomerSnapshot;
  choice: RowTarget;
  plan: RowPlan;
  outcome: MatchOutcome | undefined;
  /** Set for a customer that already has a link: the choice is only whether to update it. */
  linked: { clientId: string; billingProfileId: string } | null;
  alga: AlgaState;
  knownClients: PickerClientOption[];
  /** Billing profile id to the customer name of the row that chose it. */
  chosenProfiles: Map<string, string>;
  sharedWith: string[];
  disabled: boolean;
  onChange: (choice: RowTarget) => void;
}

export const StripeImportChoice: React.FC<StripeImportChoiceProps> = ({
  customer, choice, plan, outcome, linked, alga, knownClients, chosenProfiles, sharedWith, disabled, onChange,
}) => {
  const { t } = useTranslation('msp/billing-settings');
  const id = customer.id;
  const clientName = (clientId: string) => alga.clients.find((client) => client.clientId === clientId)?.clientName;
  const activeProfiles = (clientId: string) => alga.profiles.filter((profile) => profile.clientId === clientId && profile.isActive);
  const holder = (billingProfileId: string) => alga.mappings.find((mapping) => mapping.billingProfileId === billingProfileId);

  const profileLabel = (billingProfileId: string) => {
    const profile = alga.profiles.find((p) => p.billingProfileId === billingProfileId);
    if (!profile) return '';
    let label = profile.profileName;
    if (profile.isDefault) label += ` ${t('payment.import.choice.defaultProfile', { defaultValue: '(default)' })}`;
    const mapping = holder(billingProfileId);
    if (mapping && mapping.customerId !== id) {
      label += ` — ${t('payment.import.choice.profileTaken', { defaultValue: 'uses another Stripe customer' })}`;
    } else if (chosenProfiles.has(billingProfileId) && !(choice.kind === 'profile' && choice.billingProfileId === billingProfileId)) {
      label += ` — ${t('payment.import.choice.profileChosen', { defaultValue: 'chosen for {{name}}', name: chosenProfiles.get(billingProfileId) })}`;
    }
    return label;
  };

  if (linked) {
    return (
      <div className="space-y-help whitespace-normal">
        <CustomSelect
          id={`stripe-import-mode-${id}`}
          value={choice.kind === 'skip' ? 'keep' : 'update'}
          disabled={disabled}
          options={[
            { value: 'keep', label: t('payment.import.choice.keep', { defaultValue: 'Leave as linked' }) },
            { value: 'update', label: t('payment.import.choice.update', { defaultValue: 'Update from Stripe' }) },
          ]}
          onValueChange={(value) => onChange(value === 'keep' ? { kind: 'skip' }
            : { kind: 'profile', clientId: linked.clientId, billingProfileId: linked.billingProfileId })}
        />
        <div className="text-xs text-[rgb(var(--color-text-500))]">
          {clientName(linked.clientId)} / {alga.profiles.find((p) => p.billingProfileId === linked.billingProfileId)?.profileName}
        </div>
      </div>
    );
  }

  const linking = choice.kind === 'profile' || choice.kind === 'new-profile' || (choice.kind === 'unset' && choice.clientId !== undefined);
  const mode = linking ? 'link' : choice.kind === 'new-client' ? 'create' : choice.kind === 'skip' ? 'skip' : '';
  const clientId = choice.kind === 'profile' || choice.kind === 'new-profile' ? choice.clientId
    : choice.kind === 'unset' ? choice.clientId ?? '' : '';
  const candidates = outcome?.kind === 'candidates' ? outcome.candidates : [];

  const linkTo = (nextClientId: string): RowTarget => {
    const profiles = activeProfiles(nextClientId);
    const only = profiles.length === 1 ? profiles[0] : undefined;
    const free = only && (!holder(only.billingProfileId) || holder(only.billingProfileId)!.customerId === id)
      && !chosenProfiles.has(only.billingProfileId);
    return free ? { kind: 'profile', clientId: nextClientId, billingProfileId: only.billingProfileId } : { kind: 'unset', clientId: nextClientId };
  };

  const setMode = (next: string) => {
    if (next === mode) return;
    if (next === 'skip') onChange({ kind: 'skip' });
    else if (next === 'create') onChange({ kind: 'new-client', name: customer.name ?? '', billingEmail: customer.email ?? '', profileName: '' });
    else onChange({ kind: 'unset', clientId: '' });
  };

  // Candidate profiles of the chosen client are offered first.
  const offered = new Set(candidates.map((candidate) => candidate.billingProfileId));
  const profiles = [...activeProfiles(clientId)].sort((a, b) => Number(offered.has(b.billingProfileId)) - Number(offered.has(a.billingProfileId)));
  const suggestions = [...new Set(candidates.map((candidate) => candidate.clientId))].filter((candidate) => candidate !== clientId);

  return (
    <div className="space-y-field whitespace-normal">
      <CustomSelect
        id={`stripe-import-mode-${id}`}
        value={mode}
        disabled={disabled}
        placeholder={t('payment.import.choice.placeholder', { defaultValue: 'Choose…' })}
        options={[
          { value: 'link', label: t('payment.import.choice.link', { defaultValue: 'Link to a client' }) },
          ...(alga.permissions.createClient
            ? [{ value: 'create', label: t('payment.import.choice.create', { defaultValue: 'Create a client' }) }] : []),
          { value: 'skip', label: t('payment.import.choice.skip', { defaultValue: "Don't import" }) },
        ]}
        onValueChange={setMode}
      />

      {suggestions.length > 0 && mode !== 'skip' && mode !== 'create' && (
        <div className="flex flex-col gap-label text-xs">
          <span>{t('payment.import.choice.suggested', { defaultValue: 'Suggested:' })}</span>
          {suggestions.map((candidate) => (
            <Button key={candidate} id={`stripe-import-suggest-${id}-${candidate}`} variant="outline" size="sm" disabled={disabled}
              className="w-full justify-start" onClick={() => onChange(linkTo(candidate))}>
              <span className="truncate">{clientName(candidate)}</span>
            </Button>
          ))}
        </div>
      )}

      {mode === 'link' && (
        <>
          <ClientPicker
            id={`stripe-import-client-${id}`}
            selectedClientId={clientId || null}
            knownClients={knownClients}
            disabled={disabled}
            onSelect={(next) => onChange(next ? linkTo(next) : { kind: 'unset', clientId: '' })}
          />
          {clientId && (
            <CustomSelect
              id={`stripe-import-profile-${id}`}
              value={choice.kind === 'new-profile' ? NEW_PROFILE : choice.kind === 'profile' ? choice.billingProfileId : ''}
              disabled={disabled}
              placeholder={t('payment.import.choice.chooseProfile', { defaultValue: 'Choose a billing profile' })}
              options={[
                ...profiles.map((profile) => ({ value: profile.billingProfileId, label: profileLabel(profile.billingProfileId) })),
                ...(alga.permissions.createProfile
                  ? [{ value: NEW_PROFILE, label: t('payment.import.choice.newProfile', { defaultValue: 'New billing profile…' }) }] : []),
              ]}
              onValueChange={(next) => onChange(next === NEW_PROFILE
                ? { kind: 'new-profile', clientId, profileName: '' }
                : { kind: 'profile', clientId, billingProfileId: next })}
            />
          )}
          {choice.kind === 'new-profile' && (
            <Input
              id={`stripe-import-profile-name-${id}`}
              label={t('payment.import.choice.profileName', { defaultValue: 'Billing profile name' })}
              value={choice.profileName}
              disabled={disabled}
              onChange={(e) => onChange({ ...choice, profileName: e.target.value })}
            />
          )}
        </>
      )}

      {choice.kind === 'new-client' && (
        <>
          <Input
            id={`stripe-import-client-name-${id}`}
            label={t('payment.import.choice.clientName', { defaultValue: 'Client name' })}
            value={choice.name}
            disabled={disabled}
            onChange={(e) => onChange({ ...choice, name: e.target.value })}
          />
          {plan.newClient?.primary !== false ? (
            <Input
              id={`stripe-import-client-email-${id}`}
              label={t('payment.import.choice.billingEmail', { defaultValue: 'Billing email' })}
              value={choice.billingEmail}
              disabled={disabled}
              onChange={(e) => onChange({ ...choice, billingEmail: e.target.value })}
            />
          ) : (
            <>
              <Input
                id={`stripe-import-profile-name-${id}`}
                label={t('payment.import.choice.profileName', { defaultValue: 'Billing profile name' })}
                value={choice.profileName}
                disabled={disabled}
                onChange={(e) => onChange({ ...choice, profileName: e.target.value })}
              />
              <div className="text-xs text-[rgb(var(--color-text-500))]">
                {t('payment.import.choice.sharedEmail', { defaultValue: 'Billing email of the shared client: {{email}}', email: plan.newClient.billingEmail || '—' })}
              </div>
            </>
          )}
          {sharedWith.length > 0 && (
            <div className="text-xs text-[rgb(var(--color-text-500))]">
              {t('payment.import.choice.sharedWith', { defaultValue: 'One new client, shared with {{names}}', names: sharedWith.join(', ') })}
            </div>
          )}
          {plan.reason === 'client-name-taken' && plan.existingClientId && (
            <Button id={`stripe-import-link-existing-${id}`} variant="outline" size="sm" disabled={disabled}
              onClick={() => onChange(linkTo(plan.existingClientId!))}>
              {t('payment.import.choice.linkExisting', { defaultValue: 'Link to {{name}}', name: clientName(plan.existingClientId) })}
            </Button>
          )}
        </>
      )}
    </div>
  );
};
