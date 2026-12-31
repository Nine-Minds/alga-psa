/**
 * Reads and writes of a project's phases and task numbers that adding a task needs. Apart from `./project` because
 * that module also deletes, and deleting pulls in the inventory code with its Next.js imports: the Temporal worker,
 * which imports tasks from a file, could not load it. `ProjectModel` offers the same functions.
 */
import type { Knex } from 'knex';
import type { IProject, IProjectPhase } from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

function tenantScopedTable<Row extends object = Record<string, any>>(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder<Row, any[]> {
  return tenantDb(conn, tenant).table<Row>(table) as Knex.QueryBuilder<Row, any[]>;
}

export const getByIdRecord = async (knexOrTrx: Knex | Knex.Transaction, tenant: string, projectId: string): Promise<IProject | null> => {
  if (!tenant) throw new Error('Tenant context is required for getting project');
  const row = await tenantScopedTable(knexOrTrx, 'projects', tenant)
    .select<IProject[]>('projects.*').where('projects.project_id', projectId).first() as IProject | undefined;
  return row ?? null;
};

/**
 * Get all phases for a project.
 */
export const getPhases = async (
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  projectId: string
): Promise<IProjectPhase[]> => {
  if (!tenant) {
    throw new Error('Tenant context is required for getting project phases');
  }

  try {
    const phases = await tenantScopedTable(knexOrTrx, 'project_phases', tenant)
      .where('project_id', projectId)
      .orderBy('wbs_code') as IProjectPhase[];

    // Sort phases by numeric values in WBS code
    return phases.sort((a, b) => {
      const aNumbers = a.wbs_code.split('.').map((n: string): number => parseInt(n));
      const bNumbers = b.wbs_code.split('.').map((n: string): number => parseInt(n));

      for (let i = 0; i < Math.max(aNumbers.length, bNumbers.length); i++) {
        const aNum = aNumbers[i] || 0;
        const bNum = bNumbers[i] || 0;
        if (aNum !== bNum) {
          return aNum - bNum;
        }
      }
      return 0;
    });
  } catch (error) {
    console.error('Error getting project phases:', error);
    throw error;
  }
};

/**
 * Add a new phase to a project.
 */
export const addPhase = async (
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  phaseData: Omit<IProjectPhase, 'phase_id' | 'created_at' | 'updated_at' | 'tenant'>
): Promise<IProjectPhase> => {
  if (!tenant) {
    throw new Error('Tenant context is required for adding project phase');
  }

  try {
    // Generate order_key for the new phase
    const { generateKeyBetween } = await import('fractional-indexing');
    const lastPhase = await tenantScopedTable(knexOrTrx, 'project_phases', tenant)
      .where({ project_id: phaseData.project_id })
      .orderBy('order_key', 'desc')
      .first();
    const orderKey = generateKeyBetween(lastPhase?.order_key || null, null);

    const [newPhase] = await tenantScopedTable<IProjectPhase>(knexOrTrx, 'project_phases', tenant)
      .insert({
        ...phaseData,
        phase_id: uuidv4(),
        order_key: orderKey,
        tenant: tenant,
        created_at: knexOrTrx.fn.now(),
        updated_at: knexOrTrx.fn.now()
      })
      .returning('*');

    return newPhase;
  } catch (error) {
    console.error('Error adding project phase:', error);
    throw error;
  }
};

export const getPhaseById = async (knexOrTrx: Knex | Knex.Transaction, tenant: string, phaseId: string): Promise<IProjectPhase | null> => {
  if (!tenant) {
    throw new Error('Tenant context is required for getting project phase by ID');
  }

  try {
    const phase = await tenantScopedTable(knexOrTrx, 'project_phases', tenant).where('phase_id', phaseId).first() as IProjectPhase | undefined;
    return phase || null;
  } catch (error) {
    console.error('Error getting project phase by ID:', error);
    throw error;
  }
};

export const generateNextWbsCode = async (knexOrTrx: Knex | Knex.Transaction, tenant: string, parentWbsCode: string): Promise<string> => {
  if (!tenant) {
    throw new Error('Tenant context is required for generating WBS codes');
  }

  try {
    // If no parent code, get next project number
    if (!parentWbsCode) {
      const projects = await tenantScopedTable(knexOrTrx, 'projects', tenant).whereNot('wbs_code', '').select('wbs_code') as Array<{ wbs_code: string }>;

      if (projects.length === 0) return '1';

      const numbers = projects
        .map((p): number => parseInt((p as any).wbs_code))
        .filter((n: number): boolean => !isNaN(n))
        .sort((a: number, b: number): number => b - a);

      return String(numbers[0] + 1);
    }

    // Split parent code into parts
    const parts = parentWbsCode.split('.');

    // For project level (single number), get next phase number
    if (parts.length === 1) {
      const phases = await tenantScopedTable(knexOrTrx, 'project_phases', tenant).where('wbs_code', 'like', `${parentWbsCode}.%`).select('wbs_code') as Array<{ wbs_code: string }>;

      if (phases.length === 0) return `${parentWbsCode}.1`;

      const numbers = phases
        .map((phase): number => {
          const phaseParts = (phase as any).wbs_code.split('.');
          return parseInt(phaseParts[1]);
        })
        .filter((n: number): boolean => !isNaN(n))
        .sort((a: number, b: number): number => b - a);

      return `${parentWbsCode}.${numbers[0] + 1}`;
    }

    // For phase level (two numbers), get next task number
    if (parts.length === 2) {
      const tasks = await tenantScopedTable(knexOrTrx, 'project_tasks', tenant).where('wbs_code', 'like', `${parentWbsCode}.%`).select('wbs_code') as Array<{ wbs_code: string }>;

      if (tasks.length === 0) return `${parentWbsCode}.1`;

      const numbers = tasks
        .map((task): number => {
          const taskParts = (task as any).wbs_code.split('.');
          return parseInt(taskParts[2]);
        })
        .filter((n: number): boolean => !isNaN(n))
        .sort((a: number, b: number): number => b - a);

      return `${parentWbsCode}.${numbers[0] + 1}`;
    }

    throw new Error('Invalid WBS code format');
  } catch (error) {
    console.error('Error generating next WBS code:', error);
    throw error;
  }
};
