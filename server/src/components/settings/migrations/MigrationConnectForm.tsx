'use client';

import { useMemo } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import type {
  MigrationPullCapabilities,
  MigrationPullFieldDescriptor,
  MigrationPullSourceDescriptor,
} from '@/lib/migrations/types';

/**
 * The connection form, rendered from the puller's own field descriptors.
 *
 * There is no per-source code here (FR2/F043): a source declares what it needs
 * and this renders it, so adding a source changes no browser file. Secret
 * fields are typed once and never read back — nothing echoes them, nothing
 * prefills them, and the only place they go is the submit that saves them.
 */

export type ConnectionValues = Record<string, string | boolean>;

interface MigrationConnectFormProps {
  source: MigrationPullSourceDescriptor;
  capabilities: MigrationPullCapabilities;
  values: ConnectionValues;
  onChange: (values: ConnectionValues) => void;
  disabled?: boolean;
}

/** The default a descriptor declares, as a form value. */
export function connectionDefaults(source: MigrationPullSourceDescriptor): ConnectionValues {
  const values: ConnectionValues = {};
  for (const field of source.fields) {
    if (field.defaultValue === undefined) continue;
    values[field.name] = typeof field.defaultValue === 'boolean'
      ? field.defaultValue
      : String(field.defaultValue);
  }
  return values;
}

const MigrationConnectForm = ({
  source,
  capabilities,
  values,
  onChange,
  disabled,
}: MigrationConnectFormProps): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const set = (name: string, value: string | boolean) => onChange({ ...values, [name]: value });

  return (
    <div className="space-y-block">
      <WhatYouNeed source={source} capabilities={capabilities} />

      {source.fields.map((field) => (
        <ConnectionField
          key={field.name}
          field={field}
          value={values[field.name]}
          disabled={disabled}
          onChange={(value) => set(field.name, value)}
        />
      ))}

      {/*
        Always visible, never behind a tooltip (FR6, UX notes): the operator is
        typing somebody else's credential into our product and has to be told
        where it goes, for how long, and how to take it away again. It says
        encrypted, not hashed — the job has to present it to the source, so it
        is recoverable by design.
      */}
      <Alert id="amp-pull-credential-notice" data-testid="amp-pull-credential-notice">
        <AlertDescription className="space-y-head text-sm">
          <p>
            {t('importExport.migration.pull.connect.credentialNotice', {
              defaultValue: 'The credentials you enter are saved to this account\'s secret store, encrypted at rest, and are read only by the import that uses them. They are kept until you remove the connection, which you can do from Saved connections below.',
            })}
          </p>
          <p>
            {t('importExport.migration.pull.connect.readOnlyAdvice', {
              defaultValue: 'Use an account at the source that can only read, and revoke it there whenever you like.',
            })}
          </p>
        </AlertDescription>
      </Alert>
    </div>
  );
};

/**
 * What the operator has to arrange at the source before this works: the
 * permission the account needs, and for a source behind a firewall the
 * addresses it has to accept connections from right now (FR34a/FR34b).
 */
const WhatYouNeed = ({
  source,
  capabilities,
}: {
  source: MigrationPullSourceDescriptor;
  capabilities: MigrationPullCapabilities;
}): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const permission = t(`importExport.migration.pull.connect.permission.${source.sourceType}`, {
    defaultValue: t('importExport.migration.pull.connect.permission.generic', {
      defaultValue: 'An account at the source that is allowed to read its data through its API.',
    }),
  });

  return (
    <div className="rounded-md border border-border bg-muted/40 p-tile text-sm" data-testid="amp-pull-what-you-need">
      <h4 className="font-semibold text-foreground">
        {t('importExport.migration.pull.connect.whatYouNeed', { defaultValue: 'What you need' })}
      </h4>
      <p className="mt-title text-muted-foreground">{permission}</p>
      {source.needsOutboundAddresses && (
        <div className="mt-block space-y-fact">
          {capabilities.outboundAddresses.length > 0 ? (
            <>
              <p className="text-muted-foreground">
                {t('importExport.migration.pull.connect.addresses', {
                  defaultValue: 'The source must accept connections from these addresses:',
                })}
              </p>
              <ul className="font-identifier text-xs text-foreground" data-testid="amp-pull-outbound-addresses">
                {capabilities.outboundAddresses.map((address) => <li key={address}>{address}</li>)}
              </ul>
              <p className="text-xs text-muted-foreground">
                {t('importExport.migration.pull.connect.addressesNote', {
                  defaultValue: 'These are the addresses imports leave from at the moment. They can change after this installation is updated, so if a copy is refused, allow the address the failure names and try again.',
                })}
              </p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="amp-pull-outbound-addresses-unknown">
              {t('importExport.migration.pull.connect.addressesUnknown', {
                defaultValue: 'This installation has not reported the address its imports leave from. Ask your administrator for it before allowing connections at the source.',
              })}
            </p>
          )}
        </div>
      )}
      {capabilities.allowPrivateAddresses && (
        <p className="mt-block text-xs text-muted-foreground">
          {t('importExport.migration.pull.connect.privateAllowed', {
            defaultValue: 'This installation is configured to reach source systems on private networks as well as public ones.',
          })}
        </p>
      )}
    </div>
  );
};

const ConnectionField = ({
  field,
  value,
  disabled,
  onChange,
}: {
  field: MigrationPullFieldDescriptor;
  value: string | boolean | undefined;
  disabled?: boolean;
  onChange: (value: string | boolean) => void;
}): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const id = `amp-pull-field-${field.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
  const label = t(field.labelKey, { defaultValue: field.name });
  const help = field.helpKey ? t(field.helpKey, { defaultValue: '' }) : '';

  const control = useMemo(() => {
    if (field.kind === 'toggle') {
      return (
        <Switch
          id={id}
          checked={value === true || value === 'true'}
          disabled={disabled}
          onCheckedChange={(checked: boolean) => onChange(checked)}
          label={label}
        />
      );
    }
    if (field.kind === 'select') {
      return (
        <CustomSelect
          id={id}
          value={typeof value === 'string' ? value : ''}
          disabled={disabled}
          onValueChange={(next) => onChange(next)}
          options={(field.choices ?? []).map((choice) => ({
            value: choice.value,
            label: t(choice.labelKey, { defaultValue: choice.value }),
          }))}
        />
      );
    }
    if (field.kind === 'port') {
      return (
        <NumericInput
          id={id}
          autoComplete="off"
          maxDecimals={0}
          value={typeof value === 'boolean' ? undefined : textToNumber(value)}
          disabled={disabled}
          onChange={(port) => onChange(numberToText(port))}
        />
      );
    }
    return (
      <Input
        id={id}
        // A secret is write-only: typed once, never rendered back, and never
        // put in a value a page restore could bring with it.
        type={field.kind === 'secret' ? 'password' : 'text'}
        autoComplete={field.kind === 'secret' ? 'new-password' : 'off'}
        value={typeof value === 'string' ? value : ''}
        maxLength={field.maxLength}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }, [disabled, field, id, label, onChange, t, value]);

  return (
    <div className="space-y-fact">
      {field.kind !== 'toggle' && (
        <Label htmlFor={id}>
          {label}
          {!field.required && (
            <span className="ml-toolbar text-xs font-normal text-muted-foreground">
              {t('importExport.migration.pull.connect.optional', { defaultValue: '(optional)' })}
            </span>
          )}
        </Label>
      )}
      {control}
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
    </div>
  );
};

export default MigrationConnectForm;
