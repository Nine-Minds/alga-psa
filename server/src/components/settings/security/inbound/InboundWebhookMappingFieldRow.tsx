'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { IUser, ITeam } from '@alga-psa/types';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormFieldBoundary } from '@alga-psa/ui/components/FormFieldContext';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Input } from '@alga-psa/ui/components/Input';
import { Switch } from '@alga-psa/ui/components/Switch';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import UserAndTeamPicker from '@alga-psa/ui/components/UserAndTeamPicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

import { InboundWebhookMappingField } from './InboundWebhookMappingField';
import type {
  InboundActionTargetField,
  InboundActionTargetFieldType,
} from '@alga-psa/shared/inboundWebhooks/actions/registry';
import {
  parseFieldMappingValue,
  serializeFieldMappingValue,
  FieldMappingValidationError,
  type FieldMappingMode,
} from '@/lib/inboundWebhooks/fieldMappingMode';
import {
  listInboundWebhookLookup,
  listUsersForInboundWebhook,
  listTeamsForInboundWebhook,
  type InboundWebhookLookupEntityType,
  type InboundWebhookLookupOption,
} from '@/lib/actions/inboundWebhookLookups';

const SUPPORTED_LOOKUP_ENTITY_TYPES: ReadonlySet<string> = new Set<InboundWebhookLookupEntityType>([
  'client',
  'board',
  'ticket_status',
  'ticket_priority',
  'ticket_category',
  'ticket_subcategory',
  'user',
  'team',
  'contact',
  'client_location',
  'asset',
  'service',
]);

function isSupportedRefEntity(refEntityType?: string): refEntityType is InboundWebhookLookupEntityType {
  return Boolean(refEntityType && SUPPORTED_LOOKUP_ENTITY_TYPES.has(refEntityType));
}

export interface InboundWebhookMappingFieldRowProps {
  field: InboundActionTargetField;
  value: string;
  onChange: (next: string) => void;
  samplePayload: unknown;
  onFocusExpression?: (fieldName: string) => void;
  scope?: Record<string, string | undefined>;
}

export function InboundWebhookMappingFieldRow({
  field,
  value,
  onChange,
  samplePayload,
  onFocusExpression,
  scope,
}: InboundWebhookMappingFieldRowProps) {
  const { t } = useTranslation('msp/profile');
  const parsed = useMemo(() => parseFieldMappingValue(value, field.type), [value, field.type]);
  const [mode, setMode] = useState<FieldMappingMode>(parsed.mode);
  const [invalidDraft, setInvalidDraft] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  // Keep mode in sync when a non-empty stored value changes from outside (e.g. switching
  // webhook or selecting a different action). When the value is empty, preserve the
  // user's chosen mode so toggling to "Map from payload" on an empty field sticks.
  useEffect(() => {
    if (value.trim()) {
      setMode(parsed.mode);
      setInvalidDraft(null);
      setValidationError(null);
    }
  }, [parsed.mode, value]);

  const updateValue = useCallback(
    (nextMode: FieldMappingMode, nextRaw: string) => {
      try {
        const serialized = serializeFieldMappingValue(nextMode, nextRaw, field.type);
        setInvalidDraft(null);
        setValidationError(null);
        onChange(serialized);
      } catch (error) {
        setInvalidDraft(nextRaw);
        if (error instanceof FieldMappingValidationError) {
          setValidationError(
            t(`security.webhooks.inbound.mapping.errors.${error.code}`, { value: error.value }),
          );
        } else {
          setValidationError(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [field.type, onChange, t],
  );

  const onModeChange = useCallback(
    (next: FieldMappingMode) => {
      setMode(next);
      // Don't auto-clear the user's prior input; just re-serialize what's already there
      // in the active mode so an empty static field clears to '' and the expression
      // textarea takes over with its own value.
      const currentRaw = next === 'static' ? parsed.staticValue : parsed.expression;
      updateValue(next, currentRaw);
    },
    [parsed.expression, parsed.staticValue, updateValue],
  );

  const modeLabel = mode === 'expression'
    ? t('security.webhooks.inbound.mapping.modeExpression')
    : t('security.webhooks.inbound.mapping.modeStatic');

  return (
    <FormField
      label={field.name}
      required={field.required}
      help={<>{field.description} ({t(`security.webhooks.inbound.handler.fieldTypes.${field.type}`, { defaultValue: field.type })})</>}
      error={validationError ?? (field.required && !value.trim()
        ? t('security.webhooks.inbound.messages.missingRequiredFields', { fields: field.name })
        : null)}
    >
      <div className="space-y-head">
        <FormFieldBoundary>
          <div className="flex items-center gap-toolbar">
            <Switch
              id={`inbound-webhook-mapping-mode-${field.name}`}
              aria-label={modeLabel}
              checked={mode === 'expression'}
              onCheckedChange={(checked) => onModeChange(checked ? 'expression' : 'static')}
            />
            <span className="text-xs text-muted-foreground">{modeLabel}</span>
          </div>
        </FormFieldBoundary>
        {mode === 'static' ? (
          <StaticInput
            field={field}
            value={invalidDraft ?? parsed.staticValue}
            onChange={(next) => updateValue('static', next)}
            scope={scope}
          />
        ) : (
          <InboundWebhookMappingField
            id={`inbound-webhook-mapping-${field.name}`}
            value={parsed.expression}
            samplePayload={samplePayload}
            placeholder={t('security.webhooks.inbound.handler.mappingPlaceholder')}
            onFocus={() => onFocusExpression?.(field.name)}
            onChange={(next) => updateValue('expression', next)}
          />
        )}
      </div>
    </FormField>
  );
}

interface StaticInputProps {
  field: InboundActionTargetField;
  value: string;
  onChange: (next: string) => void;
  scope?: Record<string, string | undefined>;
}

function StaticInput({ field, value, onChange, scope }: StaticInputProps) {
  const inputId = `inbound-webhook-static-${field.name}`;

  if (field.type === 'enum' && field.enumValues && field.enumValues.length > 0) {
    const options: SelectOption[] = field.enumValues.map((v) => ({ value: v, label: v }));
    return (
      <CustomSelect
        id={inputId}
        value={value}
        onValueChange={onChange}
        options={options}
        placeholder=""
      />
    );
  }

  if (field.type === 'ref' && isSupportedRefEntity(field.refEntityType)) {
    if (field.refEntityType === 'client') {
      return <ClientStaticPicker id={inputId} value={value} onChange={onChange} />;
    }
    if (field.refEntityType === 'user') {
      return <UserStaticPicker id={inputId} value={value} onChange={onChange} />;
    }
    if (field.refEntityType === 'team') {
      return <TeamStaticPicker id={inputId} value={value} onChange={onChange} />;
    }
    return (
      <RefStaticPicker
        id={inputId}
        entityType={field.refEntityType}
        value={value}
        onChange={onChange}
        scope={scope}
      />
    );
  }

  if (field.type === 'boolean') {
    return (
      <CustomSelect
        id={inputId}
        value={value}
        onValueChange={onChange}
        options={[
          { value: 'true', label: 'true' },
          { value: 'false', label: 'false' },
        ]}
        placeholder=""
      />
    );
  }

  if (field.type === 'json') {
    return (
      <TextArea
        id={inputId}
        className="font-mono"
        rows={3}
        value={value}
        placeholder="{}"
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }

  if (field.type === 'int' || field.type === 'number') {
    return (
      <NumericInput
        id={inputId}
        maxDecimals={field.type === 'int' ? 0 : 20}
        value={textToNumber(value)}
        onChange={(next) => onChange(numberToText(next))}
      />
    );
  }

  // string / unsupported ref → plain input
  return (
    <Input
      id={inputId}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

interface RefStaticPickerProps {
  id: string;
  entityType: InboundWebhookLookupEntityType;
  value: string;
  onChange: (next: string) => void;
  scope?: Record<string, string | undefined>;
}

function RefStaticPicker({ id, entityType, value, onChange, scope }: RefStaticPickerProps) {
  const { t } = useTranslation('msp/profile');
  const [options, setOptions] = useState<InboundWebhookLookupOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopeKey = useMemo(() => JSON.stringify(scope ?? {}), [scope]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    // scope object identity changes every parent render; we depend on its content
    // via scopeKey and reconstruct an effect-local scope from the parsed key to
    // avoid an infinite re-fetch loop.
    const effectScope = JSON.parse(scopeKey) as Record<string, string | undefined>;
    listInboundWebhookLookup({ entityType, scope: effectScope, limit: 100 })
      .then((result) => {
        if (!cancelled) {
          setOptions(result);
        }
      })
      .catch((lookupError) => {
        if (!cancelled) {
          setError(lookupError instanceof Error ? lookupError.message : String(lookupError));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [entityType, scopeKey]);

  const selectOptions: SelectOption[] = useMemo(
    () =>
      options.map((option) => ({
        value: option.value,
        label: option.label,
        dropdownHint: option.helperLabel,
      })),
    [options],
  );

  // If the selected value isn't in the loaded list (e.g. older saved UUID), inject it.
  const augmentedOptions = useMemo(() => {
    if (!value || selectOptions.some((option) => option.value === value)) {
      return selectOptions;
    }
    return [
      { value, label: value, dropdownHint: t('security.webhooks.inbound.mapping.unknownReference') },
      ...selectOptions,
    ];
  }, [selectOptions, t, value]);

  if (error) {
    return <p className="text-xs text-red-600">{error}</p>;
  }

  return (
    <CustomSelect
      id={id}
      value={value}
      onValueChange={onChange}
      options={augmentedOptions}
      placeholder={loading ? t('security.webhooks.inbound.mapping.loading') : ''}
    />
  );
}

interface ClientStaticPickerProps {
  id: string;
  value: string;
  onChange: (next: string) => void;
}

function ClientStaticPicker({ id, value, onChange }: ClientStaticPickerProps) {
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');

  // Searches and pages on the server through the shell's searcher; the selected client is named by id.
  return (
    <ClientPicker
      id={id}
      selectedClientId={value || null}
      onSelect={(clientId) => onChange(clientId ?? '')}
      filterState={filterState}
      onFilterStateChange={setFilterState}
      clientTypeFilter={clientTypeFilter}
      onClientTypeFilterChange={setClientTypeFilter}
      fitContent={false}
      modal
    />
  );
}

interface UserStaticPickerProps {
  id: string;
  value: string;
  onChange: (next: string) => void;
}

function UserStaticPicker({ id, value, onChange }: UserStaticPickerProps) {
  const { t } = useTranslation('msp/profile');
  const [users, setUsers] = useState<IUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    listUsersForInboundWebhook()
      .then((result) => {
        if (!cancelled) {
          setUsers(result);
          setError(null);
        }
      })
      .catch((loadError) => {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return <p className="text-xs text-red-600">{error}</p>;
  }

  return (
    <UserPicker
      id={id}
      users={users}
      value={value}
      onValueChange={onChange}
      buttonWidth="full"
      placeholder={loading ? t('security.webhooks.inbound.mapping.loading') : ''}
    />
  );
}

interface TeamStaticPickerProps {
  id: string;
  value: string;
  onChange: (next: string) => void;
}

function TeamStaticPicker({ id, value, onChange }: TeamStaticPickerProps) {
  const { t } = useTranslation('msp/profile');
  const [teams, setTeams] = useState<ITeam[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    listTeamsForInboundWebhook()
      .then((result) => {
        if (!cancelled) {
          setTeams(result);
          setError(null);
        }
      })
      .catch((loadError) => {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return <p className="text-xs text-red-600">{error}</p>;
  }

  return (
    <UserAndTeamPicker
      id={id}
      users={[]}
      teams={teams}
      value={value}
      onValueChange={onChange}
      buttonWidth="full"
      placeholder={loading ? t('security.webhooks.inbound.mapping.loading') : ''}
    />
  );
}

export default InboundWebhookMappingFieldRow;
