/**
 * Time-source registry.
 *
 * `registerTimeSource(kind, factory, selector)` adds a non-native source.
 * `resolveTimeSource(ctx)` returns the source that owns the time in `ctx`, or
 * the native singleton.
 *
 * THE DISCRIMINATOR NEVER QUERIES. It reads, in order:
 *   1. whether anything is registered at all (nothing registered => native,
 *      synchronously, before any other work);
 *   2. explicit markers already on the row / work item in `ctx`;
 *   3. L0a's cached `serves(capability, tenant)` verdict, only for a source
 *      that declared `servesCapability`.
 * The native fast path therefore costs 0 statements and 0 capability reads.
 *
 * AUTHORIZATION: hooks run before the native permission checks, so a source
 * answering `handled: true` owns authorization for that call (see the
 * contract on `TimeSource`).
 *
 * REGISTRY IDENTITY: the registry lives on `globalThis` (not in module scope)
 * because Next bundles this module more than once. Registration therefore must
 * not depend on module identity: providers are keyed by `kind`, and resolution
 * compares `source.kind`, never object identity against `nativeTimeSource` or a
 * factory reference. A duplicate `kind` still throws (see `registerTimeSource`).
 *
 * `delegateToTimeSource(ctx, call)` is what call sites use. It returns
 * `{ handled: false }` without invoking anything when the resolved source is
 * native, so the call site then runs today's body verbatim.
 */
import type { TimeSource, TimeSourceContext } from './timeSource';
import { nativeTimeSource } from './nativeTimeSource';
import { findRegisteredTimeSource } from './registry';

export type * from './timeSource';
export type { TimeSheetReadCollection, TimeSheetReadCollectionRow } from './timeSheetReadCollection';
export { nativeTimeSource } from './nativeTimeSource';
export {
  delegateRest,
  delegateToTimeSource,
  hasRegisteredTimeSources,
  registerTimeSource,
  resetTimeSourcesForTests,
} from './registry';

export async function resolveTimeSource(ctx: TimeSourceContext): Promise<TimeSource> {
  return (await findRegisteredTimeSource(ctx)) ?? nativeTimeSource;
}
