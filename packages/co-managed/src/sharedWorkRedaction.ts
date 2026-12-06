import { InvalidRedactionError, isReadFieldHidden } from '@alga-psa/authorization/recordProjection';
import { CoManagedSharedWorkError } from './sharedWorkIdentity';

/** Runs a shared redaction predicate; a malformed redaction stays this package's forbidden error. */
export function withCoManagedRedactionError<T>(evaluate: () => T): T {
  try {
    return evaluate();
  } catch (error) {
    if (error instanceof InvalidRedactionError) throw new CoManagedSharedWorkError();
    throw error;
  }
}

/** A redacted source also hides its derived value; nested and parent paths
 * hide the whole candidate rather than return partially identifying objects. */
export function isCoManagedReadFieldHidden(redactions: readonly string[], names: readonly string[]): boolean {
  return withCoManagedRedactionError(() => isReadFieldHidden(redactions.map(withoutValuePrefixes), names));
}

/** `fields.values.x` and `values.x` name the same source as `x`; strip every such prefix before matching. */
function withoutValuePrefixes(redaction: string): string {
  if (typeof redaction !== 'string') return redaction;
  let path = redaction;
  while (path.startsWith('fields.') || path.startsWith('values.')) {
    path = path.slice(path.indexOf('.') + 1);
  }
  return path;
}
