'use server';

import { revalidatePath } from 'next/cache';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import type { IDocument, IDocumentAssociation, IDocumentAssociationInput } from '@alga-psa/types';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { authorizeAndRedactDocuments, authorizeAndRedactDocumentsForAction } from '@shared/lib/documentAuthorization';
import { createAssetReadContext, isAssetMutationAllowed, isAssetReadAllowed } from '../lib/assetReadAuthorization';
import {
    assetActionErrorFrom,
    type AssetActionError,
} from './assetActionErrors';

function tenantScopedTable(conn: Knex | Knex.Transaction, tenant: string, table: string): Knex.QueryBuilder<any, any> {
    return tenantDb(conn, tenant).table(table) as Knex.QueryBuilder<any, any>;
}

export const associateDocumentWithAsset = withAuth(async (
    user,
    { tenant },
    input: IDocumentAssociationInput
): Promise<IDocumentAssociation | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset updating (document associations are considered update operations)
    if (!await hasPermission(user, 'asset', 'read') ||
        !await hasPermission(user, 'asset', 'update') ||
        !await hasPermission(user, 'document', 'read') ||
        !await hasPermission(user, 'document', 'update')) {
        return permissionError('Permission denied: Cannot associate documents with assets', 'msp/assets:errors.permissions.associateDocuments');
    }
    if (!input || typeof input.entity_id !== 'string' || !input.entity_id.trim() ||
        typeof input.document_id !== 'string' || !input.document_id.trim()) {
        return permissionError('Permission denied: Cannot associate documents with assets', 'msp/assets:errors.permissions.associateDocuments');
    }

    try {
        const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const db = tenantDb(trx, tenant);
            const asset = await db.table('assets')
                .where({ asset_id: input.entity_id })
                .forUpdate()
                .first('asset_id', 'client_id');
            const context = await createAssetReadContext(trx, tenant, user as any);
            if (!asset || !await isAssetMutationAllowed(trx, tenant, context, asset, 'update')) {
                return permissionError('Permission denied: Cannot associate documents with assets', 'msp/assets:errors.permissions.associateDocuments');
            }

            const document = await db.table('documents')
                .where({ document_id: input.document_id })
                .forUpdate()
                .first();
            if (!document || (await authorizeAndRedactDocumentsForAction(trx, tenant, user, [document], 'update')).length === 0) {
                return permissionError('Permission denied: Cannot associate documents with assets', 'msp/assets:errors.permissions.associateDocuments');
            }

            const [association] = await tenantScopedTable(trx, tenant, 'document_associations')
                .insert({
                    tenant,
                    entity_id: asset.asset_id,
                    entity_type: 'asset',
                    document_id: document.document_id,
                })
                .returning(['association_id', 'tenant', 'entity_id', 'entity_type', 'document_id', 'created_at']);
            return association;
        });

        if ('permissionError' in result) return result;
        revalidatePath(`/assets/${input.entity_id}`);
        return result;
    } catch (error) {
        console.error('Error associating document with asset:', error);
        const expectedError = assetActionErrorFrom(error);
        if (expectedError) {
            return expectedError;
        }
        throw error;
    }
});

export const removeDocumentFromAsset = withAuth(async (
    user,
    { tenant },
    association_id: string
): Promise<void | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset deletion
    if (!await hasPermission(user, 'asset', 'read') ||
        !await hasPermission(user, 'asset', 'delete') ||
        !await hasPermission(user, 'document', 'read') ||
        !await hasPermission(user, 'document', 'delete')) {
        return permissionError('Permission denied: Cannot remove documents from assets', 'msp/assets:errors.permissions.removeDocuments');
    }
    if (typeof association_id !== 'string' || !association_id.trim()) {
        return permissionError('Permission denied: Cannot remove documents from assets', 'msp/assets:errors.permissions.removeDocuments');
    }

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const db = tenantDb(trx, tenant);
            const association = await tenantScopedTable(trx, tenant, 'document_associations')
                .where({ association_id, entity_type: 'asset' })
                .first();

            if (!association || association.entity_type !== 'asset') {
                return permissionError('Permission denied: Cannot remove documents from assets', 'msp/assets:errors.permissions.removeDocuments');
            }

            const asset = await db.table('assets')
                .where({ asset_id: association.entity_id })
                .forUpdate()
                .first('asset_id', 'client_id');
            const context = await createAssetReadContext(trx, tenant, user as any);
            if (!asset ||
                !await isAssetMutationAllowed(trx, tenant, context, asset, 'delete')) {
                return permissionError('Permission denied: Cannot remove documents from assets', 'msp/assets:errors.permissions.removeDocuments');
            }

            const document = await db.table('documents')
                .where({ document_id: association.document_id })
                .forUpdate()
                .first();
            if (!document || (await authorizeAndRedactDocumentsForAction(trx, tenant, user, [document], 'delete')).length === 0) {
                return permissionError('Permission denied: Cannot remove documents from assets', 'msp/assets:errors.permissions.removeDocuments');
            }

            await tenantScopedTable(trx, tenant, 'document_associations')
                .where({ association_id, entity_type: 'asset', entity_id: asset.asset_id, document_id: document.document_id })
                .delete();

            revalidatePath(`/assets/${asset.asset_id}`);
        });
    } catch (error) {
        console.error('Error removing document from asset:', error);
        const expectedError = assetActionErrorFrom(error);
        if (expectedError) {
            return expectedError;
        }
        throw error;
    }
});

export const getAssetDocuments = withAuth(async (
    user,
    { tenant },
    asset_id: string
): Promise<(IDocument & { association_id: string })[] | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset reading
    if (!await hasPermission(user, 'asset', 'read') || !await hasPermission(user, 'document', 'read')) {
        return permissionError('Permission denied: Cannot read asset documents', 'msp/assets:errors.permissions.readDocuments');
    }

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const db = tenantDb(trx, tenant);
            const asset = await db.table('assets').where({ asset_id }).first('asset_id', 'client_id');
            const context = await createAssetReadContext(trx, tenant, user as any);
            if (!asset || !await isAssetReadAllowed(trx, tenant, context, asset)) {
                return permissionError('Permission denied: Cannot read asset documents', 'msp/assets:errors.permissions.readDocuments');
            }
            const query = db.table('document_associations as da');
            db.tenantJoin(query, 'documents', 'documents.document_id', 'da.document_id');
            db.tenantJoin(query, 'users', 'documents.created_by', 'users.user_id', {
                type: 'left',
                rootTenantColumn: 'documents.tenant',
            });
            db.tenantJoin(query, 'document_types as dt', 'documents.type_id', 'dt.type_id', {
                type: 'left',
                rootTenantColumn: 'documents.tenant',
            });
            const documents = await query
            .select(
                'documents.*',
                'da.association_id',
                trx.raw(`
                    COALESCE(dt.type_name, sdt.type_name) as type_name,
                    COALESCE(dt.icon, sdt.icon) as type_icon
                `),
                trx.raw(`
                    CONCAT(users.first_name, ' ', users.last_name) as created_by_full_name
                `)
            )
            .leftJoin('shared_document_types as sdt', 'documents.shared_type_id', 'sdt.type_id')
            .where({
                'da.entity_id': asset_id,
                'da.entity_type': 'asset'
            })
            .orderBy('documents.entered_at', 'desc');
            const visible = user.user_type === 'client'
                ? documents.filter((document: IDocument) => document.is_client_visible === true)
                : documents;
            return authorizeAndRedactDocuments(trx, tenant, user, visible);
        });
    } catch (error) {
        console.error('Error getting asset documents:', error);
        const expectedError = assetActionErrorFrom(error);
        if (expectedError) {
            return expectedError;
        }
        throw error;
    }
});
