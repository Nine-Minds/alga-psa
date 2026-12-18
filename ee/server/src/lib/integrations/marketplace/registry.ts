/**
 * Enterprise marketplace provider registry (plan pl-1c2265e9, slice S1, F001/F004).
 *
 * Initialized with zero providers by default. Discovery is pure metadata
 * inspection — zero network calls, zero vendor I/O, zero secret reads.
 */
import {
  MARKETPLACE_CURRENCY_REQUIREMENTS,
  MARKETPLACE_ENTITY_FAMILIES,
  MARKETPLACE_FEED_MODES,
  MARKETPLACE_MEASURE_VALUE_TYPES,
  MARKETPLACE_READER_KINDS,
  MARKETPLACE_REMOVAL_SEMANTICS,
  MARKETPLACE_SECRET_KINDS,
  MarketplaceProviderRegistryError,
  SUPPORTED_MARKETPLACE_CONTRACT_VERSIONS,
  type MarketplaceContractVersion,
  type MarketplaceCredentialRequirement,
  type MarketplaceEntityFamily,
  type MarketplaceFeedMode,
  type MarketplaceMeasureDescriptor,
  type MarketplaceProviderCapabilities,
  type MarketplaceProviderRegistration,
  type MarketplaceProviderRegistry,
  type MarketplaceReader,
  type MarketplaceReaderKind,
  type MarketplaceRemovalSemantics,
  type MarketplaceStreamDescriptor,
} from './contracts';

const PROVIDER_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SLOT_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FORBIDDEN_RAW_CREDENTIAL_FIELDS = [
  'value',
  'secret',
  'secretValue',
  'token',
  'password',
  'apiKey',
  'clientSecret',
] as const;

const VALID_CONTRACT_VERSIONS = new Set<string>(SUPPORTED_MARKETPLACE_CONTRACT_VERSIONS);
const VALID_READER_KINDS = new Set<string>(MARKETPLACE_READER_KINDS);
const VALID_FEED_MODES = new Set<string>(MARKETPLACE_FEED_MODES);
const VALID_REMOVAL_SEMANTICS = new Set<string>(MARKETPLACE_REMOVAL_SEMANTICS);
const VALID_ENTITY_FAMILIES = new Set<string>(MARKETPLACE_ENTITY_FAMILIES);
const VALID_VALUE_TYPES = new Set<string>(MARKETPLACE_MEASURE_VALUE_TYPES);
const VALID_CURRENCY_REQUIREMENTS = new Set<string>(MARKETPLACE_CURRENCY_REQUIREMENTS);
const VALID_SECRET_KINDS = new Set<string>(MARKETPLACE_SECRET_KINDS);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateUniqueNonEmptyStrings<T extends string>(
  values: readonly unknown[],
  allowed: Set<string>,
  errorCode: ConstructorParameters<typeof MarketplaceProviderRegistryError>[0],
  fieldName: string
): readonly T[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new MarketplaceProviderRegistryError(
      errorCode,
      `${fieldName} must be a non-empty array.`
    );
  }
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of values) {
    if (typeof item !== 'string' || !allowed.has(item)) {
      throw new MarketplaceProviderRegistryError(
        errorCode,
        `Invalid ${fieldName} value: ${String(item)}.`
      );
    }
    if (seen.has(item)) {
      throw new MarketplaceProviderRegistryError(
        errorCode,
        `Duplicate ${fieldName} value: ${item}.`
      );
    }
    seen.add(item);
    result.push(item as T);
  }
  return Object.freeze(result);
}

function validateMeasures(
  measures: readonly MarketplaceMeasureDescriptor[]
): { frozen: readonly MarketplaceMeasureDescriptor[]; byKey: Set<string> } {
  if (!Array.isArray(measures) || measures.length === 0) {
    throw new MarketplaceProviderRegistryError(
      'invalid_measure',
      'Provider must declare at least one measure.'
    );
  }
  const byKey = new Set<string>();
  const frozen: MarketplaceMeasureDescriptor[] = [];

  for (const measure of measures) {
    if (!measure || typeof measure !== 'object') {
      throw new MarketplaceProviderRegistryError(
        'invalid_measure',
        'Measure descriptor must be an object.'
      );
    }
    if (!isNonEmptyString(measure.measure) || !SLOT_KEY_PATTERN.test(measure.measure)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_measure',
        `Invalid measure key "${String(measure.measure)}".`
      );
    }
    if (byKey.has(measure.measure)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_measure',
        `Duplicate measure key "${measure.measure}".`
      );
    }
    if (!isNonEmptyString(measure.displayName)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_measure',
        `Measure "${measure.measure}" must have a non-empty displayName.`
      );
    }
    const entityFamilies = validateUniqueNonEmptyStrings<MarketplaceEntityFamily>(
      measure.entityFamilies,
      VALID_ENTITY_FAMILIES,
      'invalid_measure',
      `measure "${measure.measure}" entityFamilies`
    );
    if (typeof measure.valueType !== 'string' || !VALID_VALUE_TYPES.has(measure.valueType)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_measure',
        `Measure "${measure.measure}" has invalid valueType "${String(measure.valueType)}".`
      );
    }
    if (!Array.isArray(measure.supportedUnits) || measure.supportedUnits.length === 0) {
      throw new MarketplaceProviderRegistryError(
        'invalid_measure',
        `Measure "${measure.measure}" must declare at least one explicit supported unit.`
      );
    }
    const seenUnits = new Set<string>();
    const units: string[] = [];
    for (const unit of measure.supportedUnits) {
      if (!isNonEmptyString(unit) || unit.trim() !== unit) {
        throw new MarketplaceProviderRegistryError(
          'invalid_measure',
          `Measure "${measure.measure}" contains an invalid unit "${String(unit)}".`
        );
      }
      if (seenUnits.has(unit)) {
        throw new MarketplaceProviderRegistryError(
          'invalid_measure',
          `Measure "${measure.measure}" contains duplicate unit "${unit}".`
        );
      }
      seenUnits.add(unit);
      units.push(unit);
    }
    if (
      typeof measure.currencyRequirement !== 'string' ||
      !VALID_CURRENCY_REQUIREMENTS.has(measure.currencyRequirement)
    ) {
      throw new MarketplaceProviderRegistryError(
        'invalid_measure',
        `Measure "${measure.measure}" has invalid currencyRequirement "${String(measure.currencyRequirement)}".`
      );
    }

    byKey.add(measure.measure);
    frozen.push(
      Object.freeze({
        measure: measure.measure,
        displayName: measure.displayName.trim(),
        entityFamilies,
        valueType: measure.valueType,
        supportedUnits: Object.freeze(units),
        currencyRequirement: measure.currencyRequirement,
        ...(measure.description !== undefined ? { description: measure.description } : {}),
      })
    );
  }

  return { frozen: Object.freeze(frozen), byKey };
}

function validateStreams(
  streams: readonly MarketplaceStreamDescriptor[],
  declaredReaderKinds: Set<MarketplaceReaderKind>,
  declaredFeedModes: Set<MarketplaceFeedMode>,
  declaredRemovalSemantics: Set<MarketplaceRemovalSemantics>,
  declaredMeasures: Set<string>
): readonly MarketplaceStreamDescriptor[] {
  if (!Array.isArray(streams) || streams.length === 0) {
    throw new MarketplaceProviderRegistryError(
      'invalid_stream',
      'Provider must declare at least one stream.'
    );
  }

  const seenStreamKeys = new Set<string>();
  const frozen: MarketplaceStreamDescriptor[] = [];

  for (const stream of streams) {
    if (!stream || typeof stream !== 'object') {
      throw new MarketplaceProviderRegistryError(
        'invalid_stream',
        'Stream descriptor must be an object.'
      );
    }
    if (!isNonEmptyString(stream.streamKey) || !SLOT_KEY_PATTERN.test(stream.streamKey)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_stream',
        `Invalid streamKey "${String(stream.streamKey)}".`
      );
    }
    if (seenStreamKeys.has(stream.streamKey)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_stream',
        `Duplicate streamKey "${stream.streamKey}".`
      );
    }
    if (!declaredReaderKinds.has(stream.readerKind)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_stream',
        `Stream "${stream.streamKey}" references undeclared readerKind "${String(stream.readerKind)}".`
      );
    }
    if (!isNonEmptyString(stream.displayName)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_stream',
        `Stream "${stream.streamKey}" must have a non-empty displayName.`
      );
    }
    const entityFamilies = validateUniqueNonEmptyStrings<MarketplaceEntityFamily>(
      stream.entityFamilies,
      VALID_ENTITY_FAMILIES,
      'invalid_stream',
      `stream "${stream.streamKey}" entityFamilies`
    );
    const feedModes = validateUniqueNonEmptyStrings<MarketplaceFeedMode>(
      stream.feedModes,
      VALID_FEED_MODES,
      'invalid_stream',
      `stream "${stream.streamKey}" feedModes`
    );
    for (const mode of feedModes) {
      if (!declaredFeedModes.has(mode)) {
        throw new MarketplaceProviderRegistryError(
          'invalid_stream',
          `Stream "${stream.streamKey}" uses feedMode "${mode}" not declared on provider.`
        );
      }
    }
    if (!declaredRemovalSemantics.has(stream.removalSemantics)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_stream',
        `Stream "${stream.streamKey}" uses removalSemantics "${String(stream.removalSemantics)}" not declared on provider.`
      );
    }
    if (!Array.isArray(stream.measures) || stream.measures.length === 0) {
      throw new MarketplaceProviderRegistryError(
        'invalid_stream',
        `Stream "${stream.streamKey}" must reference at least one declared measure.`
      );
    }
    const seenMeasures = new Set<string>();
    const streamMeasures: string[] = [];
    for (const measureKey of stream.measures) {
      if (!isNonEmptyString(measureKey) || !declaredMeasures.has(measureKey)) {
        throw new MarketplaceProviderRegistryError(
          'invalid_stream',
          `Stream "${stream.streamKey}" references undeclared measure "${String(measureKey)}".`
        );
      }
      if (seenMeasures.has(measureKey)) {
        throw new MarketplaceProviderRegistryError(
          'invalid_stream',
          `Stream "${stream.streamKey}" lists duplicate measure "${measureKey}".`
        );
      }
      seenMeasures.add(measureKey);
      streamMeasures.push(measureKey);
    }

    seenStreamKeys.add(stream.streamKey);
    frozen.push(
      Object.freeze({
        streamKey: stream.streamKey,
        readerKind: stream.readerKind,
        displayName: stream.displayName.trim(),
        entityFamilies,
        feedModes,
        removalSemantics: stream.removalSemantics,
        measures: Object.freeze(streamMeasures),
        ...(stream.description !== undefined ? { description: stream.description } : {}),
      })
    );
  }

  return Object.freeze(frozen);
}

function validateCredentialRequirements(
  requirements: readonly MarketplaceCredentialRequirement[]
): readonly MarketplaceCredentialRequirement[] {
  if (!Array.isArray(requirements)) {
    throw new MarketplaceProviderRegistryError(
      'invalid_credential_requirement',
      'credentialRequirements must be an array.'
    );
  }

  const seenKeys = new Set<string>();
  const frozen: MarketplaceCredentialRequirement[] = [];

  for (const requirement of requirements) {
    if (!requirement || typeof requirement !== 'object') {
      throw new MarketplaceProviderRegistryError(
        'invalid_credential_requirement',
        'Credential requirement must be an object.'
      );
    }
    const rawRecord = requirement as unknown as Record<string, unknown>;
    for (const forbidden of FORBIDDEN_RAW_CREDENTIAL_FIELDS) {
      if (forbidden in rawRecord && rawRecord[forbidden] !== undefined) {
        throw new MarketplaceProviderRegistryError(
          'invalid_credential_requirement',
          `Credential requirement "${String(requirement.key)}" must not carry raw secret field "${forbidden}". Use tenant-scoped secret references only.`
        );
      }
    }
    if (!isNonEmptyString(requirement.key) || !SLOT_KEY_PATTERN.test(requirement.key)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_credential_requirement',
        `Invalid credential requirement key "${String(requirement.key)}".`
      );
    }
    if (seenKeys.has(requirement.key)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_credential_requirement',
        `Duplicate credential requirement key "${requirement.key}".`
      );
    }
    if (requirement.storageMode !== 'tenant_secret_ref') {
      throw new MarketplaceProviderRegistryError(
        'invalid_credential_requirement',
        `Credential requirement "${requirement.key}" must set storageMode to "tenant_secret_ref".`
      );
    }
    if (!isNonEmptyString(requirement.label)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_credential_requirement',
        `Credential requirement "${requirement.key}" must have a non-empty label.`
      );
    }
    if (typeof requirement.required !== 'boolean') {
      throw new MarketplaceProviderRegistryError(
        'invalid_credential_requirement',
        `Credential requirement "${requirement.key}" must specify a boolean required flag.`
      );
    }
    if (typeof requirement.secretKind !== 'string' || !VALID_SECRET_KINDS.has(requirement.secretKind)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_credential_requirement',
        `Credential requirement "${requirement.key}" has invalid secretKind "${String(requirement.secretKind)}".`
      );
    }
    if (!isNonEmptyString(requirement.description)) {
      throw new MarketplaceProviderRegistryError(
        'invalid_credential_requirement',
        `Credential requirement "${requirement.key}" must have a non-empty description.`
      );
    }

    seenKeys.add(requirement.key);
    frozen.push(
      Object.freeze({
        key: requirement.key,
        label: requirement.label.trim(),
        required: requirement.required,
        storageMode: 'tenant_secret_ref' as const,
        secretKind: requirement.secretKind,
        description: requirement.description.trim(),
      })
    );
  }

  return Object.freeze(frozen);
}

function validateAndFreezeProvider(
  provider: MarketplaceProviderRegistration,
  existingKeys: Set<string>
): {
  registration: MarketplaceProviderRegistration;
  capabilities: MarketplaceProviderCapabilities;
} {
  if (!provider || typeof provider !== 'object') {
    throw new MarketplaceProviderRegistryError(
      'invalid_provider_key',
      'Provider registration must be an object.'
    );
  }
  if (!isNonEmptyString(provider.providerKey) || !PROVIDER_KEY_PATTERN.test(provider.providerKey)) {
    throw new MarketplaceProviderRegistryError(
      'invalid_provider_key',
      `Invalid providerKey "${String(provider.providerKey)}". Must match ${PROVIDER_KEY_PATTERN.source}.`
    );
  }
  if (existingKeys.has(provider.providerKey)) {
    throw new MarketplaceProviderRegistryError(
      'duplicate_provider',
      `Marketplace provider "${provider.providerKey}" is already registered.`
    );
  }
  if (
    typeof provider.contractVersion !== 'string' ||
    !VALID_CONTRACT_VERSIONS.has(provider.contractVersion)
  ) {
    throw new MarketplaceProviderRegistryError(
      'unsupported_contract_version',
      `Unsupported marketplace contract version "${String(provider.contractVersion)}". Supported versions: ${SUPPORTED_MARKETPLACE_CONTRACT_VERSIONS.join(', ')}.`
    );
  }
  if (!isNonEmptyString(provider.displayName)) {
    throw new MarketplaceProviderRegistryError(
      'invalid_display_name',
      `Provider "${provider.providerKey}" must have a non-empty displayName.`
    );
  }

  const readerKinds = validateUniqueNonEmptyStrings<MarketplaceReaderKind>(
    provider.readerKinds,
    VALID_READER_KINDS,
    'invalid_reader_kinds',
    'readerKinds'
  );
  const feedModes = validateUniqueNonEmptyStrings<MarketplaceFeedMode>(
    provider.feedModes,
    VALID_FEED_MODES,
    'invalid_feed_modes',
    'feedModes'
  );
  const removalSemantics = validateUniqueNonEmptyStrings<MarketplaceRemovalSemantics>(
    provider.removalSemantics,
    VALID_REMOVAL_SEMANTICS,
    'invalid_removal_semantics',
    'removalSemantics'
  );

  if (!provider.readers || typeof provider.readers !== 'object') {
    throw new MarketplaceProviderRegistryError(
      'missing_reader',
      `Provider "${provider.providerKey}" must supply readers for declared readerKinds.`
    );
  }

  const declaredReaderKindSet = new Set<MarketplaceReaderKind>(readerKinds);
  const frozenReaders: Partial<Record<MarketplaceReaderKind, MarketplaceReader>> = {};

  for (const kind of readerKinds) {
    const reader = provider.readers[kind];
    if (!reader || typeof reader !== 'object' || typeof reader.readPage !== 'function') {
      throw new MarketplaceProviderRegistryError(
        'missing_reader',
        `Provider "${provider.providerKey}" declared readerKind "${kind}" without a valid reader implementation.`
      );
    }
    if (reader.kind !== kind) {
      throw new MarketplaceProviderRegistryError(
        'missing_reader',
        `Provider "${provider.providerKey}" reader for "${kind}" reported mismatched kind "${String(reader.kind)}".`
      );
    }
    frozenReaders[kind] = reader;
  }

  for (const suppliedKind of Object.keys(provider.readers)) {
    if (!declaredReaderKindSet.has(suppliedKind as MarketplaceReaderKind)) {
      throw new MarketplaceProviderRegistryError(
        'unexpected_reader',
        `Provider "${provider.providerKey}" supplied reader "${suppliedKind}" not listed in readerKinds.`
      );
    }
  }

  const { frozen: measures, byKey: measureKeys } = validateMeasures(provider.measures);
  const streams = validateStreams(
    provider.streams,
    declaredReaderKindSet,
    new Set(feedModes),
    new Set(removalSemantics),
    measureKeys
  );
  const credentialRequirements = validateCredentialRequirements(
    provider.credentialRequirements
  );

  const capabilities: MarketplaceProviderCapabilities = Object.freeze({
    providerKey: provider.providerKey,
    contractVersion: provider.contractVersion as MarketplaceContractVersion,
    displayName: provider.displayName.trim(),
    readerKinds,
    streams,
    measures,
    feedModes,
    removalSemantics,
    credentialRequirements,
  });

  const registration: MarketplaceProviderRegistration = Object.freeze({
    ...capabilities,
    readers: Object.freeze(frozenReaders),
  });

  return { registration, capabilities };
}

export function createMarketplaceProviderRegistry(): MarketplaceProviderRegistry {
  const providers = new Map<
    string,
    {
      registration: MarketplaceProviderRegistration;
      capabilities: MarketplaceProviderCapabilities;
    }
  >();

  return {
    register(provider: MarketplaceProviderRegistration): void {
      const validated = validateAndFreezeProvider(
        provider,
        new Set(providers.keys())
      );
      providers.set(validated.registration.providerKey, validated);
    },

    getProvider(providerKey: string): MarketplaceProviderRegistration | undefined {
      return providers.get(providerKey)?.registration;
    },

    getReader(
      providerKey: string,
      readerKind: MarketplaceReaderKind
    ): MarketplaceReader | undefined {
      return providers.get(providerKey)?.registration.readers[readerKind];
    },

    listProviders(): readonly MarketplaceProviderRegistration[] {
      return Array.from(providers.values())
        .map((entry) => entry.registration)
        .sort((a, b) => a.providerKey.localeCompare(b.providerKey));
    },

    discoverCapabilities(
      providerKey?: string
    ): readonly MarketplaceProviderCapabilities[] {
      if (providerKey !== undefined) {
        const entry = providers.get(providerKey);
        return entry ? [entry.capabilities] : [];
      }
      return Array.from(providers.values())
        .map((entry) => entry.capabilities)
        .sort((a, b) => a.providerKey.localeCompare(b.providerKey));
    },
  };
}

/**
 * Default process-wide marketplace provider registry.
 * Ships with zero registered providers in S1.
 */
export const defaultMarketplaceProviderRegistry: MarketplaceProviderRegistry =
  createMarketplaceProviderRegistry();

export function registerMarketplaceProvider(
  provider: MarketplaceProviderRegistration
): void {
  defaultMarketplaceProviderRegistry.register(provider);
}

export function getMarketplaceProvider(
  providerKey: string
): MarketplaceProviderRegistration | undefined {
  return defaultMarketplaceProviderRegistry.getProvider(providerKey);
}

export function getMarketplaceReader(
  providerKey: string,
  readerKind: MarketplaceReaderKind
): MarketplaceReader | undefined {
  return defaultMarketplaceProviderRegistry.getReader(providerKey, readerKind);
}

export function listMarketplaceProviders(): readonly MarketplaceProviderRegistration[] {
  return defaultMarketplaceProviderRegistry.listProviders();
}

export function discoverMarketplaceCapabilities(
  providerKey?: string
): readonly MarketplaceProviderCapabilities[] {
  return defaultMarketplaceProviderRegistry.discoverCapabilities(providerKey);
}
