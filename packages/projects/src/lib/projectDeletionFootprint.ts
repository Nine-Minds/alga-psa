import type { Knex } from 'knex';

interface DatabaseForeignKey {
  child_table: string;
  parent_table: string;
  child_columns: string[];
  parent_columns: string[];
  delete_rule: 'CASCADE' | 'SET NULL' | 'NO ACTION' | 'RESTRICT';
}

export interface ProjectDeletionRoot {
  table: string;
  keyColumn: string;
  ids: readonly string[];
  projectId: string;
}

export interface ProjectDeletionEffect {
  resource: string;
  kind: 'delete' | 'update';
  fields: string[];
  projectIds: string[];
}

interface ScopedRow {
  table: string;
  row: Record<string, unknown>;
  projectId: string;
}

/**
 * Finds the live database effects of deleting the supplied rows. This reads
 * the current PostgreSQL catalog so environments with a different installed
 * constraint set follow their actual CASCADE and SET NULL behavior.
 */
export async function resolveProjectDeletionEffects(
  trx: Knex.Transaction,
  tenant: string,
  roots: readonly ProjectDeletionRoot[],
): Promise<ProjectDeletionEffect[]> {
  if (roots.length === 0) return [];

  const catalogResult = await trx.raw(`
    SELECT
      child.relname AS child_table,
      parent.relname AS parent_table,
      to_json(array_agg(child_column.attname ORDER BY key_column.ordinality)) AS child_columns,
      to_json(array_agg(parent_column.attname ORDER BY key_column.ordinality)) AS parent_columns,
      CASE constraint_row.confdeltype
        WHEN 'c' THEN 'CASCADE'
        WHEN 'n' THEN 'SET NULL'
        WHEN 'r' THEN 'RESTRICT'
        ELSE 'NO ACTION'
      END AS delete_rule
    FROM pg_constraint AS constraint_row
    JOIN pg_class AS child ON child.oid = constraint_row.conrelid
    JOIN pg_namespace AS child_schema ON child_schema.oid = child.relnamespace
    JOIN pg_class AS parent ON parent.oid = constraint_row.confrelid
    JOIN pg_namespace AS parent_schema ON parent_schema.oid = parent.relnamespace
    CROSS JOIN LATERAL unnest(constraint_row.conkey, constraint_row.confkey)
      WITH ORDINALITY AS key_column(child_attnum, parent_attnum, ordinality)
    JOIN pg_attribute AS child_column
      ON child_column.attrelid = child.oid AND child_column.attnum = key_column.child_attnum
    JOIN pg_attribute AS parent_column
      ON parent_column.attrelid = parent.oid AND parent_column.attnum = key_column.parent_attnum
    WHERE constraint_row.contype = 'f'
      AND child_schema.nspname = current_schema()
      AND parent_schema.nspname = current_schema()
    GROUP BY constraint_row.oid, child.relname, parent.relname
  `) as unknown as { rows?: DatabaseForeignKey[] };
  const foreignKeys = catalogResult.rows ?? [];

  const outgoing = new Map<string, DatabaseForeignKey[]>();
  const owningForeignKeys = new Map<string, DatabaseForeignKey[]>();
  for (const foreignKey of foreignKeys) {
    const owners = owningForeignKeys.get(foreignKey.child_table) ?? [];
    owners.push(foreignKey);
    owningForeignKeys.set(foreignKey.child_table, owners);

    if (foreignKey.delete_rule !== 'CASCADE' && foreignKey.delete_rule !== 'SET NULL') continue;
    const edges = outgoing.get(foreignKey.parent_table) ?? [];
    edges.push(foreignKey);
    outgoing.set(foreignKey.parent_table, edges);
  }

  const effects = new Map<string, ProjectDeletionEffect>();
  const columnsByTable = new Map<string, string[]>();
  const visited = new Set<string>();
  let pending: ScopedRow[] = [];

  for (const root of roots) {
    if (root.ids.length === 0) continue;
    const tenantColumn = resolveTenantColumn(await getTableColumns(trx, root.table, columnsByTable));
    const rows = await trx(root.table)
      .where(tenantColumn, tenant)
      .whereIn(root.keyColumn, root.ids)
      .select('*') as Record<string, unknown>[];
    pending.push(...rows.map((row) => ({ table: root.table, row, projectId: root.projectId })));
  }

  while (pending.length > 0) {
    const grouped = new Map<string, ScopedRow[]>();
    for (const item of pending) {
      const rows = grouped.get(item.table) ?? [];
      rows.push(item);
      grouped.set(item.table, rows);
    }
    pending = [];

    for (const [parentTable, parentRows] of grouped) {
      for (const foreignKey of outgoing.get(parentTable) ?? []) {
        const childColumns = await getTableColumns(trx, foreignKey.child_table, columnsByTable);
        const tenantColumn = resolveTenantColumn(childColumns);
        const childRows = await trx(foreignKey.child_table)
          .where(tenantColumn, tenant)
          .where(function matchDeletedParents() {
            for (const parent of parentRows) {
              this.orWhere(function matchOneParent() {
                foreignKey.child_columns.forEach((childColumn, index) => {
                  this.where(childColumn, parent.row[foreignKey.parent_columns[index]] as Knex.Value);
                });
              });
            }
          })
          .select('*') as Record<string, unknown>[];

        for (const childRow of childRows) {
          const matchingParents = parentRows.filter((parent) =>
            foreignKey.child_columns.every((childColumn, index) =>
              String(childRow[childColumn]) === String(parent.row[foreignKey.parent_columns[index]]),
            ),
          );
          if (matchingParents.length === 0) continue;

          const owningProjectIds = await resolveOwningProjectIds(
            trx,
            tenant,
            foreignKey.child_table,
            childRow,
            columnsByTable,
            owningForeignKeys,
          );
          if (owningProjectIds.length === 0) {
            throw new Error(
              `Unable to resolve the owning project for ${foreignKey.child_table} row affected by project deletion`,
            );
          }
          // Fail closed: union the owning project(s) with the projects that
          // triggered the write so neither dimension can be skipped.
          const projectIds = new Set([
            ...matchingParents.map((parent) => String(parent.projectId)),
            ...owningProjectIds,
          ]);
          const kind = foreignKey.delete_rule === 'CASCADE' ? 'delete' : 'update';
          const fields = kind === 'delete'
            ? childColumns
            : foreignKey.child_columns.filter((column) => column !== tenantColumn);
          if (fields.length === 0) continue;

          const key = `${foreignKey.child_table}:${kind}`;
          const effect = effects.get(key) ?? {
            resource: foreignKey.child_table,
            kind,
            fields: [],
            projectIds: [],
          };
          effect.fields = [...new Set([...effect.fields, ...fields])];
          effect.projectIds = [...new Set([...effect.projectIds, ...projectIds])];
          effects.set(key, effect);

          if (kind === 'delete') {
            for (const projectId of projectIds) {
              const rowKey = `${foreignKey.child_table}:${projectId}:${JSON.stringify(Object.keys(childRow).sort().map((column) => [column, childRow[column]]))}`;
              if (visited.has(rowKey)) continue;
              visited.add(rowKey);
              pending.push({ table: foreignKey.child_table, row: childRow, projectId });
            }
          }
        }
      }
    }
  }

  return [...effects.values()];
}

async function getTableColumns(
  trx: Knex.Transaction,
  table: string,
  cache: Map<string, string[]>,
): Promise<string[]> {
  const cached = cache.get(table);
  if (cached) return cached;
  const columns = Object.keys(await trx(table).columnInfo());
  cache.set(table, columns);
  return columns;
}

function resolveTenantColumn(columns: readonly string[]): string {
  const tenantColumn = findTenantColumn(columns);
  if (tenantColumn) return tenantColumn;
  throw new Error('Project deletion FK footprint contains a row without tenant scope');
}

function findTenantColumn(columns: readonly string[]): string | null {
  if (columns.includes('tenant')) return 'tenant';
  if (columns.includes('tenant_id')) return 'tenant_id';
  return null;
}

/**
 * Resolves a row's owning project(s) by walking its foreign-key lineage until
 * it reaches a project-scoped row. Rows without a direct project_id (for
 * example billing schedule entries reached through config_id) must not be
 * attributed to whichever project happened to trigger the deletion.
 */
async function resolveOwningProjectIds(
  trx: Knex.Transaction,
  tenant: string,
  sourceTable: string,
  sourceRow: Record<string, unknown>,
  columnsByTable: Map<string, string[]>,
  owningForeignKeys: Map<string, DatabaseForeignKey[]>,
): Promise<string[]> {
  const owners = new Set<string>();
  const visited = new Set<string>();
  const pending: Array<{ table: string; row: Record<string, unknown> }> = [
    { table: sourceTable, row: sourceRow },
  ];

  while (pending.length > 0) {
    const current = pending.shift()!;
    const columns = await getTableColumns(trx, current.table, columnsByTable);
    const directProjectId = current.row.project_id;
    if (typeof directProjectId === 'string' && directProjectId.length > 0) {
      owners.add(directProjectId);
      continue;
    }

    const visitKey = `${current.table}:${JSON.stringify(columns.map((column) => [column, current.row[column]]))}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    for (const foreignKey of owningForeignKeys.get(current.table) ?? []) {
      if (!foreignKey.child_columns.every((column) => current.row[column] != null)) continue;
      const parentMatch: Record<string, Knex.Value> = {};
      foreignKey.child_columns.forEach((childColumn, index) => {
        parentMatch[foreignKey.parent_columns[index]] = current.row[childColumn] as Knex.Value;
      });
      const parentColumns = await getTableColumns(trx, foreignKey.parent_table, columnsByTable);
      const tenantColumn = findTenantColumn(parentColumns);
      let query = trx(foreignKey.parent_table).where(parentMatch);
      if (tenantColumn) query = query.where(tenantColumn, tenant);
      const parentRows = await query.select('*') as Record<string, unknown>[];
      for (const parentRow of parentRows) {
        const matches = foreignKey.parent_columns.every((parentColumn, index) =>
          String(parentRow[parentColumn]) === String(current.row[foreignKey.child_columns[index]]),
        );
        if (matches) pending.push({ table: foreignKey.parent_table, row: parentRow });
      }
    }
  }

  return [...owners];
}
