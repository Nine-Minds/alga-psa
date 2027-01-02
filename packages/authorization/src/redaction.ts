/** A redaction entry that cannot be evaluated must fail closed. */
export class InvalidRedactionError extends Error {
  constructor() {
    super('A field redaction could not be evaluated.');
    this.name = 'InvalidRedactionError';
  }
}

export function isResourceHidden(redactions: readonly string[], resources: readonly string[]): boolean {
  return redactions.some(redaction => {
    if (typeof redaction !== 'string') throw new InvalidRedactionError();
    if (redaction === '*' || redaction === 'fields') return true;
    const path = redaction.startsWith('fields.') ? redaction.slice('fields.'.length) : redaction;
    return resources.includes(path.startsWith('values.') ? path.slice('values.'.length) : path);
  });
}

export function isReadFieldHidden(
  redactions: readonly string[],
  names: readonly string[],
  options: boolean | { includeAncestors?: boolean } = true,
): boolean {
  const includeDescendants = typeof options === 'boolean' ? options : options.includeAncestors !== false;
  const matchTrailingWildcard = options === false;
  const overlaps = (pattern: string, source: string): boolean => {
    const segments = pattern.split('.');
    const sourceSegments = source.split('.');
    // A wildcard spans zero or more whole path segments, including omitted
    // collection indexes such as tasks.*.due_date -> tasks.0.due_date.
    let next = Array<boolean>(sourceSegments.length + 1).fill(true);
    for (let i = segments.length - 1; i >= 0; i--) {
      const current = Array<boolean>(sourceSegments.length + 1).fill(false);
      current[sourceSegments.length] = matchTrailingWildcard && segments[i] === '*' && next[sourceSegments.length];
      for (let j = sourceSegments.length - 1; j >= 0; j--) {
        current[j] = segments[i] === '*'
          ? next[j] || current[j + 1]
          : segments[i] === sourceSegments[j] && (next[j + 1] || (includeDescendants && j + 1 === sourceSegments.length));
      }
      next = current;
    }
    return next[0];
  };
  return redactions.some(redaction => {
    if (typeof redaction !== 'string') throw new InvalidRedactionError();
    if (redaction === '*' || redaction === 'fields') return true;
    const path = redaction.startsWith('fields.') ? redaction.slice(7) : redaction;
    return names.some(name => overlaps(path, name));
  });
}

export { isReadFieldHidden as isFieldHiddenByRedaction, isResourceHidden as isResourceHiddenByRedaction };
