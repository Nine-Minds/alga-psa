'use server';

import type { Knex } from 'knex';
import { withTransaction, createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { permissionError, type ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { validateOpeningBalance } from '../lib/openingBalanceCsv';
import type { OpeningBalanceOptions, OpeningBalancePreview } from '../lib/openingBalanceCsv';

/** The preview of an opening balances file. The import itself is a records import: lib/recordsImport/openingBalanceRecordsImport.ts. */
export const validateOpeningBalanceImport = withAuth(
  async (user, { tenant }, csvText: string, opts?: OpeningBalanceOptions): Promise<OpeningBalancePreview | ActionPermissionError> => {
    if (!(await hasPermission(user, 'inventory', 'create'))) {
      return permissionError('Permission denied: inventory create required');
    }
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => validateOpeningBalance({ trx, tenant, user }, csvText, opts));
  },
);

export type {
  OpeningBalanceNote,
  OpeningBalanceNotes,
  OpeningBalanceOptions,
  OpeningBalancePreview,
  OpeningBalancePreviewRow,
} from '../lib/openingBalanceCsv';
