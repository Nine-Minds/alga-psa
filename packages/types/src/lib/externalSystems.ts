import {
  BUILT_IN_EXTERNAL_SYSTEM_KEY_PATTERN,
  BUILT_IN_EXTERNAL_SYSTEMS,
  CUSTOM_EXTERNAL_SYSTEM_KEY_PATTERN,
  type ExternalSystemDefinition,
  type IExternalEntityLink,
  type ITenantExternalSystem,
} from '../interfaces/externalSystem.interfaces';
import type { TicketOriginDisplay } from '../interfaces/ticket.interfaces';

/** Shared external-system registry resolution and safe URL rendering. */
export function isBuiltInExternalSystemKey(key: string): boolean {
  return BUILT_IN_EXTERNAL_SYSTEM_KEY_PATTERN.test(key) && !key.startsWith('custom:');
}

export function isCustomExternalSystemKey(key: string): boolean {
  return CUSTOM_EXTERNAL_SYSTEM_KEY_PATTERN.test(key);
}

export function findBuiltInExternalSystem(key: string): ExternalSystemDefinition | null {
  return BUILT_IN_EXTERNAL_SYSTEMS.find((entry) => entry.key === key) ?? null;
}

function isValidCustomKey(key: string): boolean {
  return CUSTOM_EXTERNAL_SYSTEM_KEY_PATTERN.test(key)
    && !BUILT_IN_EXTERNAL_SYSTEMS.some((entry) => entry.key === key);
}

export function customExternalSystemToDefinition(
  row: Pick<ITenantExternalSystem, 'key' | 'label' | 'url_template'>,
): ExternalSystemDefinition | null {
  if (!isValidCustomKey(row.key)) return null;
  return {
    key: row.key,
    label: row.label,
    icon: 'Link',
    urlTemplate: row.url_template ?? undefined,
    originCategory: 'other',
  };
}

export function resolveExternalSystem(
  tenantSystems: readonly ITenantExternalSystem[] | null | undefined,
  key: string,
): ExternalSystemDefinition | null {
  const builtIn = findBuiltInExternalSystem(key);
  if (builtIn) return builtIn;
  const custom = tenantSystems?.find((row) => row.key === key);
  return custom ? customExternalSystemToDefinition(custom) : null;
}

/** A system as a link form offers it: its definition, and the template a tenant stored for its own system. */
export interface ExternalSystemOption extends ExternalSystemDefinition {
  isCustom: boolean;
  url_template: string | null;
}

/** Every system a tenant can link to, built-in ones first. */
export function toExternalSystemOptions(tenantSystems: readonly ITenantExternalSystem[]): ExternalSystemOption[] {
  return listExternalSystems(tenantSystems).map((definition) => {
    const custom = tenantSystems.find((row) => row.key === definition.key);
    return { ...definition, isCustom: custom !== undefined, url_template: custom?.url_template ?? null };
  });
}

export function listExternalSystems(
  tenantSystems: readonly ITenantExternalSystem[] | null | undefined,
): ExternalSystemDefinition[] {
  const customs = (tenantSystems ?? [])
    .map(customExternalSystemToDefinition)
    .filter((entry): entry is ExternalSystemDefinition => entry !== null);
  return [...BUILT_IN_EXTERNAL_SYSTEMS, ...customs];
}

/** Only http(s) URLs are accepted; anything else is rejected. */
export function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function isValidExternalUrl(value: unknown): boolean {
  return typeof value === 'string' && safeExternalUrl(value) !== null;
}

/** Without an entity type a link is an item link (ticket, task or comment level). */
type LinkLevel = Partial<Pick<IExternalEntityLink, 'entity_type'>>;

/** The addresses of a link's level, the rendered one first. A project is not an item, so neither borrows the other's. */
function urlTemplatesFor(definition: ExternalSystemDefinition | null, link: LinkLevel): {
  rendered: string | undefined;
  recognised: string[];
} {
  const isProject = link.entity_type === 'project';
  const rendered = isProject ? definition?.projectUrlTemplate : definition?.urlTemplate;
  const alternates = isProject ? [] : definition?.alternateUrlTemplates ?? [];
  return { rendered, recognised: [...(rendered ? [rendered] : []), ...alternates] };
}

/** The address template a link of this level is rendered with; none means the link needs its own URL. */
export function externalLinkUrlTemplate(definition: ExternalSystemDefinition | null, link: LinkLevel = {}): string | undefined {
  return urlTemplatesFor(definition, link).rendered;
}

export function renderExternalLinkUrl(
  definition: ExternalSystemDefinition | null,
  link: Pick<IExternalEntityLink, 'external_id' | 'realm' | 'url'> & LinkLevel,
): string | null {
  const explicit = safeExternalUrl(link.url);
  if (explicit) return explicit;
  const template = urlTemplatesFor(definition, link).rendered;
  if (!template) return null;
  const realm = link.realm?.trim();
  if (template.includes('{realm}') && !realm) return null;
  const href = template
    .replaceAll('{realm}', encodeRealmForUrl(realm ?? ''))
    .replaceAll('{external_id}', encodeURIComponent(link.external_id));
  return safeExternalUrl(href);
}

/**
 * The reverse of `renderExternalLinkUrl`: the site a record's URL names, or null. Null unless the URL
 * matches one of the system's templates and carries exactly this external id, so it never guesses.
 */
export function externalRealmFromUrl(
  definition: ExternalSystemDefinition | null,
  link: Pick<IExternalEntityLink, 'external_id' | 'url'> & LinkLevel,
): string | null {
  const externalId = link.external_id.trim();
  const address = comparableAddress(safeExternalUrl(link.url));
  if (!definition || !externalId || !address) return null;
  for (const template of urlTemplatesFor(definition, link).recognised) {
    const realm = realmPattern(template, externalId)?.exec(address)?.[1].trim();
    if (!realm) continue;
    const segments = realm.split('/');
    if (segments.some((segment) => !segment.trim())) continue;
    if (definition.realmPathSegments && segments.length !== definition.realmPathSegments) continue;
    return realm;
  }
  return null;
}

/**
 * The site that identifies a link: its own realm, or the one its URL names when it was stored without.
 * Compare links by this and not by `realm`, because older URL-only links have none.
 */
export function externalLinkSite(
  definition: ExternalSystemDefinition | null,
  link: Pick<IExternalEntityLink, 'external_id' | 'realm' | 'url'> & LinkLevel,
): string | null {
  return link.realm?.trim() || externalRealmFromUrl(definition, link);
}

/** Lowercase and alphanumeric, so URL parsing leaves them as they are even in the host. */
const REALM_TOKEN = 'x0realm0x';
const EXTERNAL_ID_TOKEN = 'x0externalid0x';
const ANY_SEGMENT_TOKEN = 'x0any0x';

function realmPattern(template: string, externalId: string): RegExp | null {
  const address = comparableAddress(
    template
      .replaceAll('{realm}', REALM_TOKEN)
      .replaceAll('{external_id}', EXTERNAL_ID_TOKEN)
      .replaceAll('{any}', ANY_SEGMENT_TOKEN),
  );
  if (!address?.includes(REALM_TOKEN) || !address.includes(EXTERNAL_ID_TOKEN)) return null;
  const [before, ...after] = address.split(REALM_TOKEN);
  const literal = (text: string) =>
    escapeRegExp(text.replaceAll(EXTERNAL_ID_TOKEN, () => externalId)).replaceAll(ANY_SEGMENT_TOKEN, '[^/]+');
  // A realm may span segments (`owner/repo`) only where it fills whole ones, not inside `{realm}.slack.com`.
  const fillsSegments = before.endsWith('/') && (after[0] === '' || after[0].startsWith('/'));
  return new RegExp(`^${literal(before)}(${fillsSegments ? '.+' : '[^/]+'})${after.map(literal).join('\\1')}$`);
}

/** Scheme, host and decoded path; the query, hash and trailing slashes do not identify a record. */
function comparableAddress(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${decodeURIComponent(url.pathname).replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** An external record as shown to people: the site is part of its identity, so it is shown when known. */
export function externalRecordReference(link: Pick<IExternalEntityLink, 'external_id' | 'realm'>): string {
  return link.realm ? `${link.realm}/${link.external_id}` : link.external_id;
}

function encodeRealmForUrl(realm: string): string {
  return realm.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

export function resolveExternalSystemOrigin(
  tenantSystems: readonly ITenantExternalSystem[] | null | undefined,
  key: string | null | undefined,
): TicketOriginDisplay | null {
  if (!key) return null;
  return resolveExternalSystem(tenantSystems, key)?.originCategory ?? null;
}
