'use server'

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { mayReadBoardOptions, readableBoardIdsForOptions } from '@alga-psa/shared/lib/boardOptionAccess';
import { ITicketCategory, DeletionDependency, DeletionValidationResult } from '@alga-psa/types';
import type { Knex } from 'knex';
import { hasPermission, withAuth } from '@alga-psa/auth';
import { attachRetainedCategoryFilterIds, findCategoryParentBoardProblem, listCategoriesForBoard, retainStandardCategoryIdentities } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { evaluateBoardMutationPolicy, BOARD_PERMISSION_DENIED, type BoardMutationAction } from '@alga-psa/auth/boardPolicy';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import {
  actionError,
  isAuthorizationThrow,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
  type ActionResultMessageKey,
} from '@alga-psa/ui/lib/errorHandling';

type CategoryActionError = ActionMessageError | ActionPermissionError;

/**
 * R2. While its board is ITIL, a standard row cannot be renamed, re-parented, moved or deleted,
 * and no other category can be added to that board. Both refusals start with these prefixes so
 * `categoryActionErrorFrom` passes them through to the user with a translation key.
 */
const STANDARD_CATEGORY_LOCKED_PREFIX = 'Standard ITIL category';
const ITIL_BOARD_OWNS_ITS_SET_PREFIX = 'This board uses the standard ITIL categories';

const EXPECTED_CATEGORY_MESSAGES = [
  'Category name is required',
  'Board ID is required',
  'A ticket category with this name already exists in this board',
  'Category ID is required',
  'Category name cannot be empty',
  'Ticket category not found',
  'Board not found',
  'Category not found',
  'Source and target boards must be different',
  'Category selection is required',
  'Cannot copy subcategories without their parent categories',
  'Ticket categories can only be copied between boards with the same category type',
  'Permission denied: Cannot update ticket settings',
  'Permission denied: Cannot delete ticket settings',
  STANDARD_CATEGORY_LOCKED_PREFIX,
  ITIL_BOARD_OWNS_ITS_SET_PREFIX,
];

function categoryActionErrorFrom(error: unknown): CategoryActionError | null {
  if (error instanceof Error) {
    if (isAuthorizationThrow(error)) {
      return permissionError(
        error.message,
        error.message === 'Permission denied: Cannot update ticket settings'
          ? 'features/tickets:errors.settings.updateDenied'
          : undefined,
      );
    }
    if (error.message === 'Ticket categories can only be copied between boards with the same category type') {
      return actionError(
        error.message,
        'features/tickets:settings.categories.copyBoardTypeMismatch',
      );
    }
    if (error.message.startsWith(STANDARD_CATEGORY_LOCKED_PREFIX)) {
      return actionError(error.message, 'features/tickets:errors.category.standardLocked');
    }
    if (error.message.startsWith(ITIL_BOARD_OWNS_ITS_SET_PREFIX)) {
      return actionError(error.message, 'features/tickets:errors.category.itilBoardOwnsItsSet');
    }
    if (EXPECTED_CATEGORY_MESSAGES.some((message) => error.message.startsWith(message))) {
      return actionError(error.message);
    }
  }

  const dbError = error as { code?: string; column?: string; constraint?: string };
  if (dbError?.code === '22P02') {
    return actionError('The selected category or board is invalid. Please refresh and try again.', 'features/tickets:errors.category.invalidReference');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required category field: ${dbError.column}.`,
          'features/tickets:errors.category.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required category field.', 'features/tickets:errors.category.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected board or parent category is no longer valid. Please refresh and try again.', 'features/tickets:errors.category.referenceInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('A category with these settings already exists.', 'features/tickets:errors.category.duplicate');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the category values is invalid. Please refresh and try again.', 'features/tickets:errors.category.invalidValue');
  }

  return null;
}

function tenantScopedTable<Row extends object = Record<string, unknown>>(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>(table);
}

/**
 * The permission half of the board policy, named for what it is: the policy takes its checker as a
 * value (`evaluateBoardMutationPolicy(user, action, hasPermission)`), so without a name here the
 * check is invisible to a reader — and to the permission-coverage contract — at the call site.
 * Same wrapper, same reason, as `checkBoardMutationPermission` in `board-actions/boardActions.ts`.
 */
async function checkCategoryBoardPermission(
  user: { user_type?: string } & Record<string, any>,
  action: BoardMutationAction,
  trx?: Knex | Knex.Transaction
) {
  return evaluateBoardMutationPolicy(user, action, hasPermission, trx);
}

/** Whether a board owns the standard ITIL set, so its categories are not the admin's to edit. */
async function isItilCategoryBoard(
  conn: Knex | Knex.Transaction,
  tenant: string,
  boardId: string | null | undefined
): Promise<boolean> {
  if (!boardId) return false;
  const board = await tenantScopedTable(conn, 'boards', tenant)
    .where('board_id', boardId)
    .first('category_type') as { category_type?: string | null } | undefined;
  return board?.category_type === 'itil';
}

/** R2: a standard row of an ITIL board is the product's, not the tenant's. */
async function assertCategoryMutable(
  conn: Knex | Knex.Transaction,
  tenant: string,
  categoryId: string
): Promise<void> {
  const category = await tenantScopedTable(conn, 'categories', tenant)
    .where('category_id', categoryId)
    .first('category_name', 'board_id', 'standard_category_id') as
      { category_name: string; board_id?: string | null; standard_category_id?: string | null } | undefined;
  if (!category) return;
  if (!category.standard_category_id) return;
  if (!(await isItilCategoryBoard(conn, tenant, category.board_id))) return;
  throw new Error(
    `${STANDARD_CATEGORY_LOCKED_PREFIX} ‘${category.category_name}’ cannot be changed while its board uses the standard ITIL categories`
  );
}

/** R2: an ITIL board holds exactly its copy of the standard set; nothing else is added to it. */
async function assertBoardAcceptsNewCategory(
  conn: Knex | Knex.Transaction,
  tenant: string,
  boardId: string | null | undefined
): Promise<void> {
  if (!(await isItilCategoryBoard(conn, tenant, boardId))) return;
  throw new Error(
    `${ITIL_BOARD_OWNS_ITS_SET_PREFIX}; add the category to a board with its own categories instead`
  );
}

async function orderCategoriesHierarchically(categories: ITicketCategory[]): Promise<ITicketCategory[]> {
  // First separate parent categories and subcategories
  const parentCategories = categories.filter(cat => !cat.parent_category);
  const subcategories = categories.filter(cat => cat.parent_category);

  // Create a map of parent IDs to their subcategories
  const subcategoriesByParent = subcategories.reduce((acc, sub) => {
    if (!acc[sub.parent_category!]) {
      acc[sub.parent_category!] = [];
    }
    acc[sub.parent_category!].push(sub);
    return acc;
  }, {} as Record<string, ITicketCategory[]>);

  // Combine parents with their children in order
  const orderedCategories: ITicketCategory[] = [];
  parentCategories.forEach(parent => {
    orderedCategories.push(parent);
    if (subcategoriesByParent[parent.category_id]) {
      orderedCategories.push(...subcategoriesByParent[parent.category_id]);
    }
  });

  // Add any orphaned subcategories at the end
  const orphanedSubcategories = subcategories.filter(
    sub => !subcategoriesByParent[sub.parent_category!]?.includes(sub)
  );
  orderedCategories.push(...orphanedSubcategories);

  return orderedCategories;
}

/** Narrow a categories query to the boards the caller may read; a no-op for a caller nothing restricts. */
async function narrowCategoriesToReadableBoards(
  trx: Knex.Transaction,
  tenant: string,
  user: unknown,
  query: Knex.QueryBuilder,
): Promise<void> {
  const readable = await readableBoardIdsForOptions(trx, tenant, user as IUserWithRoles);
  if (readable) query.whereIn('board_id', readable);
}

export const getTicketCategories = withAuth(async (user, { tenant }) => {
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      // Get all categories ordered by name
      const query = tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
        .select('*')
        .orderBy('category_name');
      await narrowCategoriesToReadableBoards(trx, tenant, user, query);
      const categories = await query;

      // Order them hierarchically
      return await orderCategoriesHierarchically(await attachRetainedCategoryFilterIds(trx, tenant, categories));
    } catch (error) {
      const expected = categoryActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Error fetching ticket categories:', error);
      throw error;
    }
  });
});

export const createTicketCategory = withAuth(async (user, { tenant }, categoryName: string, boardId: string, parentCategory?: string): Promise<ITicketCategory | CategoryActionError> => {
  try {
    if (!categoryName || categoryName.trim() === '') {
      throw new Error('Category name is required');
    }

    if (!boardId) {
      throw new Error('Board ID is required');
    }

    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // A category is board configuration: it needs ticket-settings authority (and an MSP principal)
      // for the target board, before anything is read or written. A co-managed seat role does not
      // hold ticket_settings, so a stock seat is refused here however the form was reached.
      const decision = await checkCategoryBoardPermission(user, 'update', trx);
      if (decision.allowed === false) {
        throw new Error(BOARD_PERMISSION_DENIED.update.message);
      }
      const targetBoard = await tenantScopedTable(trx, 'boards', tenant).where({ board_id: boardId }).first('board_id');
      if (!targetBoard) {
        throw new Error('Board not found');
      }
      await assertBoardAcceptsNewCategory(trx, tenant, boardId);

      if (parentCategory) {
        const problem = await findCategoryParentBoardProblem(trx, tenant, boardId, parentCategory);
        if (problem) return actionError(problem.message, problem.messageKey, problem.messageParams);
      }

      // Check if category with same name exists in the board
      const existingCategory = await tenantScopedTable(trx, 'categories', tenant)
        .where({
          category_name: categoryName,
          board_id: boardId
        })
        .first();

      if (existingCategory) {
        throw new Error('A ticket category with this name already exists in this board');
      }

      if (!tenant) {
        throw new Error("user is not logged in");
      }

      const [newCategory] = await tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
        .insert({
          tenant,
          category_name: categoryName.trim(),
          board_id: boardId,
          parent_category: parentCategory,
          created_by: user.user_id
        })
        .returning('*');

      return newCategory;
    });
  } catch (error) {
    const expected = categoryActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error creating ticket category:', error);
    throw error;
  }
});

export interface CopyTicketCategoriesResult {
  created: number;
  skipped: number;
  conflicts: number;
}

export const copyTicketCategoriesToBoard = withAuth(async (user, { tenant }, sourceBoardId: string, targetBoardId: string, categoryIds: string[]): Promise<CopyTicketCategoriesResult | CategoryActionError> => {
  try {
    if (!sourceBoardId || !targetBoardId) throw new Error('Board ID is required');
    if (sourceBoardId === targetBoardId) throw new Error('Source and target boards must be different');
    if (!Array.isArray(categoryIds) || categoryIds.length === 0) throw new Error('Category selection is required');

    const { knex: db } = await createTenantKnex();
    const { result, events } = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket_settings', 'update', trx)) {
        throw new Error('Permission denied: Cannot update ticket settings');
      }
      const boards = await tenantScopedTable<{ board_id: string; category_type?: string | null }>(trx, 'boards', tenant)
        .whereIn('board_id', [sourceBoardId, targetBoardId]).select('board_id', 'category_type');
      if (boards.length !== 2) throw new Error('Board not found');
      const targetBoard = boards.find(board => board.board_id === targetBoardId);
      const sourceCategories = await tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
        .where({ board_id: sourceBoardId }).select('*').orderBy('display_order').orderBy('category_name');
      const selected = sourceCategories.filter(category => categoryIds.includes(category.category_id));
      if (selected.length !== new Set(categoryIds).size) throw new Error('Category not found');
      const selectedIds = new Set(selected.map(category => category.category_id));
      if (selected.some(category => category.parent_category && !selectedIds.has(category.parent_category))) {
        throw new Error('Cannot copy subcategories without their parent categories');
      }
      // R2: an ITIL board holds exactly its own copy of the standard set, so it is never a copy
      // target. Copying the other way is allowed and produces plain categories of the target board.
      if (targetBoard?.category_type === 'itil') {
        throw new Error(
          `${ITIL_BOARD_OWNS_ITS_SET_PREFIX}; it cannot receive copied categories`
        );
      }

      const targetCategories = await tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
        .where({ board_id: targetBoardId }).select('*');
      const mappedIds = new Map<string, string>();
      let created = 0;
      let skipped = 0;
      let conflicts = 0;
      const events: Array<{ category: ITicketCategory }> = [];
      const ordered = [...selected.filter(category => !category.parent_category), ...selected.filter(category => category.parent_category)];
      for (const category of ordered) {
        const targetParent = category.parent_category ? mappedIds.get(category.parent_category) : undefined;
        // Category creation enforces exact name uniqueness within a board, regardless
        // of parent. Match that rule and map collisions to the existing target ID.
        const normalizedName = category.category_name.trim();
        const existing = targetCategories.find(target => target.category_name.trim() === normalizedName);
        if (existing) {
          mappedIds.set(category.category_id, existing.category_id);
          skipped++;
          if ((existing.parent_category ?? undefined) !== targetParent) conflicts++;
          continue;
        }
        const [copy] = await tenantScopedTable<ITicketCategory>(trx, 'categories', tenant).insert({
          tenant,
          board_id: targetBoardId,
          parent_category: targetParent,
          category_name: normalizedName,
          display_order: category.display_order,
          created_by: user.user_id,
          // A copy is the target board's own category: no standard link, no flag (R2/R3).
          is_from_itil_standard: false,
        }).returning('*');
        targetCategories.push(copy);
        mappedIds.set(category.category_id, copy.category_id);
        created++;
        events.push({ category: copy });
      }
      return { result: { created, skipped, conflicts }, events };
    });
    for (const { category } of events) {
      await publishEvent({
        eventType: 'CATEGORY_CREATED',
        payload: {
          tenantId: tenant,
          categoryId: category.category_id,
          boardId: category.board_id ?? null,
          userId: user.user_id,
          changes: { after: category },
          timestamp: new Date().toISOString(),
        },
      });
    }
    return result;
  } catch (error) {
    const expected = categoryActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error copying ticket categories:', error);
    throw error;
  }
});

/**
 * Legacy delete function - throws errors for backward compatibility.
 * Use deleteCategory() for new code (returns result object).
 */
export async function deleteTicketCategory(categoryId: string): Promise<boolean> {
  if (!categoryId) {
    throw new Error('Category ID is required');
  }

  const result = await deleteCategory(categoryId, false);

  if (!result.success) {
    throw new Error(result.message || 'Category deletion returned an unsuccessful result without a message.');
  }

  return true;
}

export const updateTicketCategory = withAuth(async (user, { tenant }, categoryId: string, categoryData: Partial<ITicketCategory>): Promise<ITicketCategory | CategoryActionError> => {
  try {
    if (!categoryId) {
      throw new Error('Category ID is required');
    }

    if (categoryData.category_name && categoryData.category_name.trim() === '') {
      throw new Error('Category name cannot be empty');
    }

    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket_settings', 'update', trx)) {
        throw new Error('Permission denied: Cannot update ticket settings');
      }
      await assertCategoryMutable(trx, tenant, categoryId);

      // Only the three fields a category screen owns. The board, the ITIL flag and the standard
      // link are set by board setup and ITIL seeding alone (R2/R3), never by a caller's payload.
      const updateData: Pick<ITicketCategory, 'category_name' | 'display_order' | 'parent_category'> =
        {} as Pick<ITicketCategory, 'category_name' | 'display_order' | 'parent_category'>;
      if (categoryData.category_name !== undefined) updateData.category_name = categoryData.category_name.trim();
      if (categoryData.display_order !== undefined) updateData.display_order = categoryData.display_order;
      if (categoryData.parent_category !== undefined) updateData.parent_category = categoryData.parent_category;

      if (updateData.parent_category) {
        const category = await tenantScopedTable(trx, 'categories', tenant)
          .where({ category_id: categoryId }).first();
        const problem = await findCategoryParentBoardProblem(trx, tenant, category?.board_id as string | undefined, updateData.parent_category);
        if (problem) return actionError(problem.message, problem.messageKey, problem.messageParams);
      }

      // Check if new name conflicts with existing category in the same board
      if (updateData.category_name) {
        const categoryForBoard = await tenantScopedTable(trx, 'categories', tenant)
          .where({ category_id: categoryId })
          .first();
        const existingCategory = await tenantScopedTable(trx, 'categories', tenant)
          .where({
            category_name: updateData.category_name,
            board_id: categoryForBoard?.board_id
          })
          .whereNot('category_id', categoryId)
          .first();

        if (existingCategory) {
          throw new Error('A ticket category with this name already exists in this board');
        }
      }

      if (!tenant) {
        throw new Error("user is not logged in");
      }

      if (Object.keys(updateData).length === 0) {
        const unchanged = await tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
          .where({ category_id: categoryId })
          .first();
        if (!unchanged) {
          throw new Error('Ticket category not found');
        }
        return unchanged;
      }

      const [updatedCategory] = await tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
        .where({
          category_id: categoryId
        })
        .update(updateData)
        .returning('*');

      if (!updatedCategory) {
        throw new Error('Ticket category not found');
      }

      return updatedCategory;
    });
  } catch (error) {
    const expected = categoryActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error updating ticket category:', error);
    throw error;
  }
});

export interface BoardCategoryData {
  categories: ITicketCategory[];
  /** The board's two kinds. Whether a form shows Impact and Urgency follows from `priority_type` (R4). */
  boardConfig: {
    category_type: 'custom' | 'itil';
    priority_type: 'custom' | 'itil';
  };
}

type BoardCategoryConfigRow = {
  category_type?: 'custom' | 'itil' | null;
  priority_type?: 'custom' | 'itil' | null;
};

type MaxDisplayOrderRow = {
  max: number | string | null;
};

export const getTicketCategoriesByBoard = withAuth(async (user, { tenant }, boardId: string): Promise<BoardCategoryData | CategoryActionError> => {
  try {
    if (!boardId) {
      throw new Error('Board ID is required');
    }

    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // A board's categories follow the board: a board outside the caller's read scope is indistinguishable
      // from a board that does not exist.
      if (!await mayReadBoardOptions(trx, tenant, user as IUserWithRoles, boardId)) {
        throw new Error('Board not found');
      }
      // Get board configuration
      const board = await tenantScopedTable<BoardCategoryConfigRow>(trx, 'boards', tenant)
        .where('board_id', boardId)
        .select('category_type', 'priority_type')
        .first();

      if (!board) {
        throw new Error('Board not found');
      }

      const boardConfig = {
        category_type: (board.category_type || 'custom') as 'custom' | 'itil',
        priority_type: (board.priority_type || 'custom') as 'custom' | 'itil',
      };

      // R2: a board's categories are the rows it owns, whatever its kind — an ITIL board owns its
      // own copy of the standard set (D9). One rule, one implementation (the shared rules module).
      const categories = (await listCategoriesForBoard(trx, tenant, boardId)) as unknown as ITicketCategory[];

      return {
        categories,
        boardConfig
      };
    });
  } catch (error) {
    const expected = categoryActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching ticket categories by board:', error);
    throw error;
  }
});

export const getAllCategories = withAuth(async (user, { tenant }): Promise<ITicketCategory[] | CategoryActionError> => {
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      // The standard link travels with the row: the settings screen badges a standard category
      // and disables its edit, delete and add controls (R2).
      const query = tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
        .select(
          'category_id',
          'category_name',
          'display_order',
          'parent_category',
          'board_id',
          'is_from_itil_standard',
          'standard_category_id'
        )
        .orderBy('display_order', 'asc');
      await narrowCategoriesToReadableBoards(trx, tenant, user, query);
      const categories = await query;

      return categories;
    } catch (error) {
      const expected = categoryActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Error fetching all categories:', error);
      throw error;
    }
  });
});

export const createCategory = withAuth(async (user, { tenant }, data: {
  category_name: string;
  display_order?: number;
  board_id: string;
  parent_category?: string;
}): Promise<ITicketCategory | CategoryActionError> => {
  try {
    if (!data.category_name || data.category_name.trim() === '') {
      throw new Error('Category name is required');
    }

    if (!data.board_id) {
      throw new Error('Board ID is required');
    }

    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket_settings', 'update', trx)) {
        throw new Error('Permission denied: Cannot update ticket settings');
      }
      await assertBoardAcceptsNewCategory(trx, tenant, data.board_id);

      if (data.parent_category) {
        const problem = await findCategoryParentBoardProblem(trx, tenant, data.board_id, data.parent_category);
        if (problem) return actionError(problem.message, problem.messageKey, problem.messageParams);
      }

      // If no display_order provided, get the next available order
      let displayOrder = data.display_order;
      if (displayOrder === undefined || displayOrder === 0) {
        if (data.parent_category) {
          // For subcategories, get max order within the parent
          const maxOrder = await tenantScopedTable(trx, 'categories', tenant)
            .where({ parent_category: data.parent_category })
            .max('display_order as max')
            .first() as MaxDisplayOrderRow | undefined;
          displayOrder = Number(maxOrder?.max || 0) + 1;
        } else {
          // For parent categories
          const maxOrder = await tenantScopedTable(trx, 'categories', tenant)
            .whereNull('parent_category')
            .max('display_order as max')
            .first() as MaxDisplayOrderRow | undefined;
          displayOrder = Number(maxOrder?.max || 0) + 1;
        }
      }

      const [newCategory] = await tenantScopedTable(trx, 'categories', tenant)
        .insert({
          category_name: data.category_name.trim(),
          display_order: displayOrder,
          board_id: data.board_id,
          parent_category: data.parent_category || null,
          tenant,
          created_by: user.user_id
        })
        .returning(['category_id', 'category_name', 'display_order', 'board_id', 'parent_category']) as ITicketCategory[];

      await publishEvent({
        eventType: 'CATEGORY_CREATED',
        payload: {
          tenantId: tenant,
          categoryId: newCategory.category_id,
          boardId: newCategory.board_id ?? null,
          userId: user.user_id,
          changes: { after: newCategory },
          timestamp: new Date().toISOString(),
        },
      });

      return newCategory;
    });
  } catch (error) {
    const expected = categoryActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error creating category:', error);
    throw error;
  }
});

export const updateCategory = withAuth(async (
  _user,
  { tenant },
  categoryId: string,
  data: {
    category_name?: string;
    display_order?: number;
    board_id?: string;
  }
): Promise<ITicketCategory | CategoryActionError> => {
  try {
    if (!categoryId) {
      throw new Error('Category ID is required');
    }

    if (data.category_name !== undefined && data.category_name.trim() === '') {
      throw new Error('Category name cannot be empty');
    }

    // Runtime callers can submit more than the TypeScript shape. Only these fields are editable;
    // standard identity, tenant and parentage must never be mass-assigned.
    const updateData = {
      ...(data.category_name !== undefined ? { category_name: data.category_name.trim() } : {}),
      ...(data.display_order !== undefined ? { display_order: data.display_order } : {}),
      ...(data.board_id !== undefined ? { board_id: data.board_id } : {}),
    };

    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(_user, 'ticket_settings', 'update', trx)) {
        throw new Error('Permission denied: Cannot update ticket settings');
      }
      await assertCategoryMutable(trx, tenant, categoryId);

      // Check if this is a parent category and board is being changed
      const currentCategory = await tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
        .where({ category_id: categoryId })
        .first();

      if (!currentCategory) {
        throw new Error('Category not found');
      }

      if (Object.keys(updateData).length === 0) return currentCategory;

      if (data.board_id !== undefined && data.board_id !== currentCategory.board_id) {
        await assertBoardAcceptsNewCategory(trx, tenant, data.board_id);
        if (currentCategory.parent_category) {
          const problem = await findCategoryParentBoardProblem(trx, tenant, data.board_id, currentCategory.parent_category);
          if (problem) return actionError(problem.message, problem.messageKey, problem.messageParams);
        } else {
          // Do not move a foreign or locked child along with a legacy malformed hierarchy.
          const children = await tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
            .where({ parent_category: categoryId }).select('*');
          for (const child of children) {
            await assertCategoryMutable(trx, tenant, child.category_id);
            const problem = await findCategoryParentBoardProblem(trx, tenant, child.board_id, categoryId);
            if (problem) return actionError(problem.message, problem.messageKey, problem.messageParams);
          }
        }
      }

      // Update the category
      const [updatedCategory] = await tenantScopedTable<ITicketCategory>(trx, 'categories', tenant)
        .where({ category_id: categoryId })
        .update(updateData)
        .returning(['category_id', 'category_name', 'display_order', 'board_id', 'parent_category']);

      // If this is a parent category and board_id was changed, update all subcategories
      if (!currentCategory.parent_category && data.board_id && data.board_id !== currentCategory.board_id) {
        await tenantScopedTable(trx, 'categories', tenant)
          .where({ parent_category: categoryId })
          .update({ board_id: data.board_id });
      }

      await publishEvent({
        eventType: 'CATEGORY_UPDATED',
        payload: {
          tenantId: tenant,
          categoryId,
          boardId: updatedCategory.board_id ?? null,
          userId: _user.user_id,
          changes: updateData,
          timestamp: new Date().toISOString(),
        },
      });

      return updatedCategory;
    });
  } catch (error) {
    const expected = categoryActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error updating category:', error);
    throw error;
  }
});

/**
 * Helper to recursively collect all subcategory IDs.
 * Returns IDs in deletion order (deepest children first).
 */
async function collectAllSubcategoryIds(
  trx: Knex.Transaction,
  parentId: string,
  tenant: string
): Promise<string[]> {
  const directChildren = await tenantScopedTable(trx, 'categories', tenant)
    .where({ parent_category: parentId })
    .select('category_id') as Array<{ category_id: string }>;

  const childIds = directChildren.map((c) => c.category_id);

  // Recursively collect grandchildren
  const allDescendantIds: string[] = [];
  for (const childId of childIds) {
    const descendants = await collectAllSubcategoryIds(trx, childId, tenant);
    allDescendantIds.push(...descendants);
  }

  // Return deepest first, then direct children
  return [...allDescendantIds, ...childIds];
}

function buildCategoryDependency(type: string, label: string, count: number): DeletionDependency {
  return {
    type,
    count,
    label: count === 1 ? label : `${label}s`
  };
}

function buildDependencyMessage(dependencies: DeletionDependency[]): string {
  const labels = dependencies.map((dependency) => `${dependency.count} ${dependency.label}`).join(', ');
  return `Cannot delete because ${labels} exist.`;
}

async function validateCategoryDeletionInternal(
  trx: Knex.Transaction,
  tenant: string,
  categoryId: string
): Promise<DeletionValidationResult & ActionResultMessageKey> {
  const category = await tenantScopedTable(trx, 'categories', tenant)
    .where({ category_id: categoryId })
    .first();

  if (!category) {
    return {
      canDelete: false,
      code: 'NOT_FOUND',
      message: 'Category not found',
      dependencies: [],
      alternatives: []
    };
  }

  // R2: a standard row is part of its ITIL board's set and goes only when the board does.
  if (category.standard_category_id && await isItilCategoryBoard(trx, tenant, category.board_id as string | null)) {
    return {
      canDelete: false,
      code: 'VALIDATION_FAILED',
      message: `${STANDARD_CATEGORY_LOCKED_PREFIX} ‘${category.category_name}’ cannot be deleted while its board uses the standard ITIL categories. Change the board's type or delete the board.`,
      messageKey: 'features/tickets:errors.category.standardLocked',
      dependencies: [],
      alternatives: []
    };
  }

  const allSubcategoryIds = await collectAllSubcategoryIds(trx, categoryId, tenant);
  const allCategoryIds = [categoryId, ...allSubcategoryIds];

  const ticketCount = await tenantScopedTable(trx, 'tickets', tenant)
    .where(function () {
      this.whereIn('category_id', allCategoryIds)
        .orWhereIn('subcategory_id', allCategoryIds);
    })
    .count('ticket_id as count')
    .first();

  const ticketNum = Number(ticketCount?.count || 0);
  const dependencies: DeletionDependency[] = [];

  if (ticketNum > 0) {
    dependencies.push(buildCategoryDependency('ticket', 'ticket', ticketNum));
  }

  if (allSubcategoryIds.length > 0) {
    dependencies.push(buildCategoryDependency('subcategory', 'subcategory', allSubcategoryIds.length));
  }

  if (dependencies.length === 0) {
    return {
      canDelete: true,
      dependencies: [],
      alternatives: []
    };
  }

  const alternatives =
    ticketNum === 0 && allSubcategoryIds.length > 0
      ? [
          {
            action: 'force_delete',
            label: 'Delete subcategories',
            description: 'Deletes this category and all of its subcategories.',
            warning: 'This action cannot be undone.'
          }
        ]
      : [];

  return {
    canDelete: false,
    code: 'DEPENDENCIES_EXIST',
    message: buildDependencyMessage(dependencies),
    dependencies,
    alternatives
  };
}

export const validateCategoryDeletion = withAuth(async (
  _user,
  { tenant },
  categoryId: string
): Promise<DeletionValidationResult & ActionResultMessageKey> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    return validateCategoryDeletionInternal(trx, tenant, categoryId);
  });
});

/**
 * Delete a category with hasDependencies pattern (like deleteClient).
 *
 * - If tickets exist in category or any subcategory → BLOCK
 * - If subcategories exist and force=false → return info, prompt user
 * - If subcategories exist and force=true → delete them too
 *
 * @param categoryId - The category to delete
 * @param force - If true, delete subcategories too (still blocks on tickets)
 */
type DeleteCategoryResult = DeletionValidationResult & ActionResultMessageKey & {
  success: boolean;
  deleted?: boolean;
  error?: string;
};

export const deleteCategory = withAuth(async (
  _user,
  { tenant },
  categoryId: string,
  force = false
): Promise<DeleteCategoryResult> => {
  const { knex: db } = await createTenantKnex();
  const permitted = await withTransaction(db, (trx: Knex.Transaction) =>
    hasPermission(_user, 'ticket_settings', 'delete', trx)
  );
  if (!permitted) {
    return {
      canDelete: false,
      code: 'PERMISSION_DENIED',
      message: 'Permission denied: Cannot delete ticket settings',
      messageKey: 'features/tickets:errors.category.deleteDenied',
      dependencies: [],
      alternatives: [],
      success: false
    };
  }
  const validation = await withTransaction(db, (trx: Knex.Transaction) =>
    validateCategoryDeletionInternal(trx, tenant, categoryId)
  );

  const hasTicketDependency = validation.dependencies.some((dep) => dep.type === 'ticket');
  const hasSubcategoryDependency = validation.dependencies.some((dep) => dep.type === 'subcategory');

  if (!validation.canDelete && !(force && hasSubcategoryDependency && !hasTicketDependency)) {
    return { ...validation, success: false };
  }

  if (force && hasSubcategoryDependency) {
    return withTransaction(db, async (trx: Knex.Transaction): Promise<DeleteCategoryResult> => {
      const allSubcategoryIds = await collectAllSubcategoryIds(trx, categoryId, tenant);

      // The cascade takes the children too, so every standard copy about to go keeps its identity.
      await retainStandardCategoryIdentities(trx, tenant, [categoryId, ...allSubcategoryIds]);

      if (allSubcategoryIds.length > 0) {
        await tenantScopedTable(trx, 'categories', tenant)
          .whereIn('category_id', allSubcategoryIds)
          .delete();
      }

      const deletedCount = await tenantScopedTable(trx, 'categories', tenant)
        .where({ category_id: categoryId })
        .delete();

      if (deletedCount === 0) {
        return {
          canDelete: false,
          code: 'NOT_FOUND',
          message: 'Category not found',
          dependencies: [],
          alternatives: [],
          success: false
        };
      }

      await publishEvent({
        eventType: 'CATEGORY_DELETED',
        payload: {
          tenantId: tenant,
          categoryId,
          userId: _user.user_id,
          timestamp: new Date().toISOString(),
        },
      });

      return {
        canDelete: true,
        dependencies: [],
        alternatives: [],
        success: true,
        deleted: true,
        message: 'Category and subcategories deleted successfully'
      };
    });
  }

  const result = await deleteEntityWithValidation('category', categoryId, db, tenant, async (trx, tenantId) => {
    // A standard copy left behind by a board that no longer uses the standard set keeps its
    // identity, so cross-board filters still match the other boards' copies.
    await retainStandardCategoryIdentities(trx, tenantId, [categoryId]);

    const deletedCount = await tenantScopedTable(trx, 'categories', tenantId)
      .where({ category_id: categoryId })
      .delete();

    if (deletedCount === 0) {
      throw new Error('Category not found');
    }
  });

  if (result.deleted === true) {
    await publishEvent({
      eventType: 'CATEGORY_DELETED',
      payload: {
        tenantId: tenant,
        categoryId,
        userId: _user.user_id,
        timestamp: new Date().toISOString(),
      },
    });
  }

  return {
    ...result,
    success: result.deleted === true,
    deleted: result.deleted
  };
});
