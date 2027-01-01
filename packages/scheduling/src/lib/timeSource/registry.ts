/**
 * Who owns a piece of time besides the native source, and how a call reaches them. Apart from `./index` because the
 * native source there forwards to the server actions, and the Temporal worker, which exports time, cannot load those.
 */
import type {
  TimeSource,
  TimeSourceFactory,
  TimeSourceContext,
  TimeSourceKind,
  TimeSourceResult,
  TimeSourceSelector,
  TimeSheetReadScope,
} from './timeSource';
import { collectScopedTimeSheetRows } from './timeSheetReadCollection';

interface Registration {
  kind: TimeSourceKind;
  factory: TimeSourceFactory;
  selector: TimeSourceSelector;
  instance?: TimeSource;
}

// One registry per process. It lives on globalThis because Next bundles this module
// more than once; a module-level Map would give each bundle its own copy.
const REGISTRY_KEY = Symbol.for('alga.timeSource.registry');
type RegistryHost = typeof globalThis & { [REGISTRY_KEY]?: Map<TimeSourceKind, Registration> };

const registry: Map<TimeSourceKind, Registration> = ((globalThis as RegistryHost)[REGISTRY_KEY] ??= new Map());

export function registerTimeSource(
  kind: TimeSourceKind,
  factory: TimeSourceFactory,
  selector: TimeSourceSelector = {},
): void {
  if (kind === 'native') {
    throw new Error("Time source kind 'native' is built in and cannot be registered");
  }
  if (registry.has(kind)) {
    throw new Error(`A time source is already registered for kind '${kind}'`);
  }
  registry.set(kind, { kind, factory, selector });
}

/** Test seam: forget every registration. Not for production code. */
export function resetTimeSourcesForTests(): void {
  registry.clear();
}

export function hasRegisteredTimeSources(): boolean {
  return registry.size > 0;
}

function instanceOf(reg: Registration): TimeSource {
  reg.instance ??= reg.factory();
  return reg.instance;
}

function matchesMarkers(selector: TimeSourceSelector, ctx: TimeSourceContext): boolean {
  if (ctx.workItemType && selector.workItemTypes?.includes(ctx.workItemType)) return true;
  if (ctx.rowMarker && selector.rowMarkers?.includes(ctx.rowMarker)) return true;
  if (ctx.workItemId && selector.workItemIdPrefixes?.some((p) => ctx.workItemId!.startsWith(p))) return true;
  return false;
}

async function servesTenant(capability: 'co-managed', tenant: string): Promise<boolean> {
  // Lazy: nothing imports the capability gate unless a source asked for it.
  const { serves } = await import('@alga-psa/core/capability');
  return (await serves(capability, tenant)).served;
}

/** The registered source that owns the time in `ctx`, or null when it is native. */
export async function findRegisteredTimeSource(ctx: TimeSourceContext): Promise<TimeSource | null> {
  if (registry.size === 0) return null;

  for (const reg of registry.values()) {
    if (matchesMarkers(reg.selector, ctx)) return instanceOf(reg);
  }
  for (const reg of registry.values()) {
    const capability = reg.selector.servesCapability;
    if (capability && ctx.tenant && (await servesTenant(capability, ctx.tenant))) {
      return instanceOf(reg);
    }
  }
  return null;
}

/**
 * Ask the owning non-native source to handle a call. Returns `{ handled: false }`
 * (never calling `call`) when the time is native, so the caller falls through to
 * its own native body. A non-native source may itself answer `{ handled: false }`.
 */
// A `handled: true` answer owns authorization for the call: native hasPermission has NOT run.
export async function delegateToTimeSource<R extends { handled: boolean }>(
  ctx: TimeSourceContext,
  call: (source: TimeSource, ctx: TimeSourceContext) => Promise<R> | R,
): Promise<R | { handled: false }> {
  if (registry.size === 0) return { handled: false };
  const source = await findRegisteredTimeSource(ctx);
  if (!source) return { handled: false };
  return call(source, ctx);
}

/**
 * REST-service flavour of `delegateToTimeSource`: looks the method up by name on
 * the resolved source's `rest.<surface>`. Native (or an omitted method) is a miss.
 */
// A `handled: true` answer owns authorization for the call: native hasPermission has NOT run.
export async function delegateRest(
  ctx: TimeSourceContext,
  surface: 'entries' | 'sheets',
  method: string,
  args: readonly unknown[],
  resolveAuthorizationScope?: () => Promise<unknown>,
): Promise<TimeSourceResult<{ value: any }>> {
  if (registry.size === 0) return { handled: false };
  const source = await findRegisteredTimeSource(ctx);
  if (!source) return { handled: false };

  if (surface === 'sheets' && TIME_SHEET_READ_METHODS.has(method)) {
    const legacyReader = source.rest?.sheets?.[method];
    const collectRows = source.rest?.collectTimeSheetReadRows;
    if (typeof collectRows !== 'function') {
      if (legacyReader) {
        throw new Error(`Time source '${source.kind}' cannot handle ${method}: an unpaged time-sheet read collection is required`);
      }
      return { handled: false };
    }
    if (!resolveAuthorizationScope) {
      throw new Error(`TimeSheetService.${method} must provide its resolved read scope before delegation`);
    }
    const scope = await resolveAuthorizationScope();
    const collection = await collectRows(ctx);
    const rows = await collectScopedTimeSheetRows(collection, scope as TimeSheetReadScope);
    return { handled: true, value: rows };
  }

  const fn = source.rest?.[surface]?.[method];
  if (!fn) return { handled: false };
  return fn(ctx, ...args);
}

const TIME_SHEET_READ_METHODS = new Set([
  'list', 'getById', 'getWithDetails', 'search', 'getStatistics',
  'getTimeSheetComments', 'getTimeSheetEntries', 'getTimeSheetSummary', 'exportTimeSheets',
]);
