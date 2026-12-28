import type { tenantDb } from '@alga-psa/db';
import { AMP_212_TABLES, AMP_29_COLUMNS, AMP_29_TABLES, workspaceFields, type AmpEntityType, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';
import { ownRows } from './ownRows';

/**
 * Some native columns hold the id of a record of one of several types, or a plain name: an author is
 * a user or `system`, a charge was adjusted by a discount, a revision or a segment. Nothing beside the
 * value says which, so it is looked up, and travels in the one field that fits.
 */
export interface LookedUpColumn {
  targets: AmpWorkspaceEntity[];
  /** The field for a value that is the id of none of these. */
  name?: string;
  /** The first of its fields, so that a row is counted once. */
  first: string;
}

/** The looked-up columns of an entity, by native column. */
export function lookedUpColumns(entity: AmpWorkspaceEntity): Map<string, LookedUpColumn> {
  const found = new Map<string, LookedUpColumn>();
  if (!AMP_29_TABLES.includes(entity) && !AMP_29_COLUMNS[entity] && !AMP_212_TABLES.includes(entity)) return found;
  const columns = Object.entries(WORKSPACE_MAPPING[entity].columns as Record<string, string>), fields = workspaceFields(entity);
  for (const [, native] of columns) {
    const sharing = columns.filter(([, other]) => other === native);
    if (sharing.length < 2 || found.has(native)) continue;
    found.set(native, {
      first: sharing[0][0],
      targets: sharing.flatMap(([column]) => fields[column].kind === 'reference' ? [fields[column].target as AmpWorkspaceEntity] : []),
      name: sharing.find(([column]) => fields[column].kind === 'text')?.[0],
    });
  }
  return found;
}

/** Ids of the tenant's records of the types a link can name, read once per type and export. */
export class RecordTypes {
  private readonly ids = new Map<string, ReadonlySet<string>>();
  constructor(private readonly own: ReturnType<typeof tenantDb>) {}

  async load(targets: Iterable<AmpWorkspaceEntity>): Promise<void> {
    for (const target of targets) {
      if (this.ids.has(target)) continue;
      const { table, key } = WORKSPACE_MAPPING[target];
      this.ids.set(target, new Set((await ownRows(this.own, table).pluck(key)).map(String)));
    }
  }

  readonly of = (targets: readonly AmpEntityType[], id: string): AmpEntityType | undefined => targets.find(target => this.ids.get(target)?.has(id));
}
