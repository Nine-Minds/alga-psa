// @ts-nocheck
// TODO: Argument count issues with model methods
'use server'

import { tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { createTenantKnex } from '@alga-psa/db';
import Invoice from '@alga-psa/billing/models/invoice'; // Assuming Invoice model has template methods
import { resolveClientInvoiceTemplate } from '../lib/resolveClientInvoiceTemplate';
import {
    IInvoiceTemplate,
    ICustomField,
    IConditionalRule,
    IInvoiceAnnotation,
    InvoiceTemplateSource,
    DeletionValidationResult,
    isClientUserType
} from '@alga-psa/types';
import type { TemplateAst, WasmInvoiceViewModel, RenderOutput } from '@alga-psa/types';
import { findAuthorizedInvoice } from '../lib/invoiceAuthorization';
import { v4 as uuidv4 } from 'uuid';
import { withAuth } from '@alga-psa/auth';
import { withSerializableAuth } from './serializableAuth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
    actionError,
    permissionError,
    type ActionMessageError,
    type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

import { evaluateTemplateAst, TemplateEvaluationError } from '../lib/invoice-template-ast/evaluator';
import { INVOICE_TEMPLATE_BINDING_ALIASES } from '../lib/invoice-template-ast/bindingAliases';
import { templateBindsLicenseBreakdown } from '../lib/invoice-template-ast/licenseBreakdown';
import { renderEvaluatedTemplateAst } from '../lib/invoice-template-ast/react-renderer';
import { localizeTemplateAstForLocale } from '../lib/invoice-template-ast/i18nLabels';
import { createPDFGenerationService } from '../services/pdfGenerationService';
import {
    appendLicenceBreakdownAppendixToHtmlDocumentBridge,
    buildInvoiceLicenceBreakdownTemplateRowsBridge,
    isEnterpriseMarketplaceBuild,
    isMarketplaceCoreFlagEnabled,
    readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge,
    renderInvoiceLicenceBreakdownAppendixHtmlBridge,
    type MarketplaceClientSafeInvoiceEvidenceSnapshotBridge,
} from '../services/enterpriseMarketplaceBridge';
import { deleteEntityWithValidation } from '@alga-psa/core/server';

const GLOBAL_TEMPLATE_LOOKUP = 'global-template-lookup';
type InvoiceTemplateActionError = ActionMessageError | ActionPermissionError;

function invoiceTemplateActionErrorFrom(error: unknown): InvoiceTemplateActionError | null {
    // Missing/invalid template bindings are an authored-template state, not a
    // server fault: surface the evaluator's diagnostic (e.g. which collection
    // failed to resolve) instead of letting the preview collapse to a generic
    // "Failed to render" message.
    if (error instanceof TemplateEvaluationError) {
        return actionError(
            `Template data binding failed: ${error.message}`,
            'msp/invoicing:errors.template.evaluationFailed',
            { details: error.message },
        );
    }
    if (error instanceof Error) {
        if (error.message.startsWith('Permission denied')) {
            return permissionError(error.message);
        }
        if (error.message === 'standard template selection requires a standard template code') {
            return actionError('Select a standard invoice template before saving.', 'msp/invoicing:errors.template.selectStandard');
        }
        if (error.message === 'Template id is required when no templateAst override is provided.') {
            return actionError('Select an invoice template before previewing.', 'msp/invoicing:errors.template.selectBeforePreview');
        }
        if (/^Template .+ not found for tenant .+$/.test(error.message) || error.message === 'TEMPLATE_NOT_FOUND') {
            return actionError('Invoice template not found. It may have been updated or deleted. Please refresh and try again.', 'msp/invoicing:errors.template.notFoundRefresh');
        }
        if (/^Template .+ does not have a canonical templateAst payload\.$/.test(error.message)) {
            return actionError('Invoice template is missing its design payload. Please choose another template.', 'msp/invoicing:errors.template.missingDesign');
        }
    }

    const dbError = error as { code?: string; column?: string };
    if (dbError?.code === '22P02') {
        return actionError('One of the selected invoice template values is invalid. Please refresh and try again.', 'msp/invoicing:errors.template.invalidValue');
    }
    if (dbError?.code === '23502') {
        return dbError.column
          ? actionError(
              `Missing required invoice template field: ${dbError.column}.`,
              'msp/invoicing:errors.template.missingFieldNamed',
              { field: dbError.column },
            )
          : actionError('Missing required invoice template field.', 'msp/invoicing:errors.template.missingField');
    }
    if (dbError?.code === '23503') {
        return actionError('The selected invoice template or client no longer exists. Please refresh and try again.', 'msp/invoicing:errors.template.referenceMissing');
    }
    if (dbError?.code === '23505') {
        return actionError('An invoice template with those settings already exists.', 'msp/invoicing:errors.template.duplicate');
    }

    return null;
}

export const getInvoiceTemplate = withAuth(async (
    user,
    { tenant },
    templateId: string
): Promise<IInvoiceTemplate | null> => {
    const { knex } = await createTenantKnex();
    const template = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      const record = await db.table('invoice_templates')
        .select(
          'template_id',
          'tenant',
          'name',
          'version',
          'is_default',
          'templateAst',
          'created_at',
          'updated_at'
        )
        .where({
          template_id: templateId
        })
        .first();

      if (!record) {
        return undefined;
      }

      const tenantAssignment = await db.table('invoice_template_assignments')
        .select('template_source', 'invoice_template_id')
        .where({ scope_type: 'tenant' })
        .whereNull('scope_id')
        .first();

      const isTenantDefault =
        tenantAssignment?.template_source === 'custom' &&
        tenantAssignment.invoice_template_id === record.template_id;

      return {
        ...record,
        isTenantDefault,
        is_default: isTenantDefault,
        templateSource: 'custom'
      } as IInvoiceTemplate;
    });

    return template ?? null;
});

export const getInvoiceTemplates = withAuth(async (
    user,
    { tenant }
): Promise<IInvoiceTemplate[] | InvoiceTemplateActionError> => {
    if (!await hasPermission(user, 'billing', 'read')) {
        return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }

    const { knex } = await createTenantKnex();
    return withTransaction(knex, async (trx: Knex.Transaction) => {
        // Returns all standard templates and tenant-specific templates.
        const templates: IInvoiceTemplate[] = await Invoice.getAllTemplates(trx, tenant);

        // No parsing needed; runtime rendering consumes templateAst.
        return templates;
    });
});

/**
 * The template that would render this client's invoices; `null` client id (a
 * hypothetical client) resolves to the tenant default. Takes an arbitrary client
 * id, so client-portal users are refused outright and a client outside the
 * caller's read scope returns `null`.
 */
export const getClientInvoiceTemplate = withAuth(async (
    user,
    { tenant },
    clientId: string | null
): Promise<IInvoiceTemplate | null | ActionPermissionError> => {
    if (isClientUserType(user.user_type) || !await hasPermission(user, 'billing', 'read')) {
        return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }

    const { knex } = await createTenantKnex();
    if (clientId) {
        const scope = await createClientScopeContext(knex, tenant, user);
        if (!await scope.permits('client', clientId)) return null;
    }
    const { templateId, templates } = await resolveClientInvoiceTemplate(knex, tenant, clientId);
    return templates.find((template) => template.template_id === templateId) ?? null;
});

type SetDefaultTemplatePayload =
    | { templateSource: Extract<InvoiceTemplateSource, 'custom'>; templateId: string }
    | { templateSource: Extract<InvoiceTemplateSource, 'standard'>; standardTemplateCode: string };

export const setDefaultTemplate = withAuth(async (
    user,
    { tenant },
    payload: SetDefaultTemplatePayload
): Promise<void | InvoiceTemplateActionError> => {
    if (!await hasPermission(user, 'billing', 'update')) {
        return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
    }
    if (payload.templateSource === 'standard' && !payload.standardTemplateCode) {
        return actionError('Select a standard invoice template before saving.', 'msp/invoicing:errors.template.selectStandard');
    }

    const { knex } = await createTenantKnex();

    try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        const db = tenantDb(trx, tenant);
        await db.table('invoice_template_assignments')
            .where({ scope_type: 'tenant' })
            .whereNull('scope_id')
            .del();

        await db.table('invoice_templates')
            .update({ is_default: false });

        if (payload.templateSource === 'custom') {
            const updated = await db.table('invoice_templates')
                .where({ template_id: payload.templateId })
                .update({ is_default: true });
            if (updated === 0) {
                throw new Error('TEMPLATE_NOT_FOUND');
            }
        }

        const baseAssignment = {
            tenant,
            scope_type: 'tenant' as const,
            scope_id: null,
            template_source: payload.templateSource,
            standard_invoice_template_code: null,
            invoice_template_id: null,
            created_by: null
        };

        const assignmentRecord =
            payload.templateSource === 'standard'
                ? {
                      ...baseAssignment,
                      standard_invoice_template_code: payload.standardTemplateCode
                  }
                : {
                      ...baseAssignment,
                      invoice_template_id: payload.templateId
                  };

        await db.table('invoice_template_assignments').insert(assignmentRecord);
    });
    } catch (error) {
        const expected = invoiceTemplateActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const getDefaultTemplate = withAuth(async (
    user,
    { tenant }
): Promise<IInvoiceTemplate | null> => {
    const { knex } = await createTenantKnex();
    return withTransaction(knex, async (trx: Knex.Transaction) => {
        const templates = await Invoice.getAllTemplates(trx, tenant);
        return templates.find((template) => template.isTenantDefault) ?? null;
    });
});

export const setClientTemplate = withAuth(async (
    user,
    { tenant },
    clientId: string,
    templateId: string | null
): Promise<void | InvoiceTemplateActionError> => {
    if (!await hasPermission(user, 'billing', 'update')) {
        return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
    }

    const { knex } = await createTenantKnex();
    try {
    const updated = await withTransaction(knex, async (trx: Knex.Transaction) => {
      return tenantDb(trx, tenant).table('clients')
          .where({
              client_id: clientId
          })
          .update({ invoice_template_id: templateId });
    });
    if (updated === 0) {
        return actionError('Client not found. It may have been updated or deleted. Please refresh and try again.', 'msp/billing:errors.client.notFoundRefresh');
    }
    } catch (error) {
        const expected = invoiceTemplateActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

// Saves tenant-specific invoice templates with AST as the canonical runtime payload.
export const saveInvoiceTemplate = withAuth(async (
    user,
    { tenant },
    template: Omit<IInvoiceTemplate, 'tenant'> & { isClone?: boolean }
): Promise<{ success: boolean; template?: IInvoiceTemplate; error?: string }> => {
    if (!await hasPermission(user, 'billing', 'update')) {
        return { success: false, error: 'Permission denied: billing update required' };
    }

    const { knex } = await createTenantKnex();

    if (!(template as any)?.templateAst) {
        return { success: false, error: 'Template AST is required.' };
    }

    console.log('saveInvoiceTemplate called with template:', {
        id: template.template_id,
        name: template.name,
        isClone: template.isClone,
        hasTemplateAst: 'templateAst' in template && Boolean((template as any).templateAst),
    });

    // When cloning, create a new template object with a new template_id
    const templateToSave = template.isClone ? {
        ...template,                // Keep all existing fields
        template_id: uuidv4(),      // Generate new ID for clone
        // Don't include isStandard as it's not a column in the database
        is_default: false,         // Cloned templates shouldn't be default initially
    } : template;

    // Remove the temporary flags before saving
    // Explicitly remove isStandard as it's not part of the DB schema
    const {
        isClone,
        isStandard,
        isTenantDefault: _isTenantDefault,
        templateSource: _templateSource,
        standard_invoice_template_code: _standardTemplateCode,
        selectValue: _selectValue,
        ...templateToSaveWithoutFlags
    } = templateToSave;

    console.log('Calling Invoice.saveTemplate with:', {
        id: templateToSaveWithoutFlags.template_id,
        name: templateToSaveWithoutFlags.name,
        version: templateToSaveWithoutFlags.version
    });

    console.log('Template data before saving:', {
        id: templateToSaveWithoutFlags.template_id,
        name: templateToSaveWithoutFlags.name,
        version: templateToSaveWithoutFlags.version,
        hasTemplateAst: Boolean((templateToSaveWithoutFlags as any).templateAst),
    });

    // Canonical AST templates are the only runtime path; persist metadata directly.
    try {
        const savedTemplate = await Invoice.saveTemplate(knex, tenant, templateToSaveWithoutFlags);

        console.log('Template metadata saved successfully (AST canonical):', {
            id: savedTemplate.template_id,
            name: savedTemplate.name,
            version: savedTemplate.version,
            hasTemplateAst: Boolean((savedTemplate as any).templateAst),
        });

        return { success: true, template: savedTemplate as IInvoiceTemplate };
    } catch (saveError: any) {
        console.error('Error saving template metadata:', saveError);
        const expected = invoiceTemplateActionErrorFrom(saveError);
        return {
            success: false,
            error: expected
                ? ('permissionError' in expected ? expected.permissionError : expected.actionError)
                : saveError?.message || String(saveError),
        };
    }
});

// --- Custom Fields, Conditional Rules, Annotations ---
// These seem like placeholders in the original file.
// Keeping them here as per the contract line, but they might need actual implementation.

export async function getCustomFields(): Promise<ICustomField[]> {
    // Implementation to fetch custom fields
    console.warn('getCustomFields implementation needed');
    return [];
}

export async function saveCustomField(field: ICustomField): Promise<ICustomField> {
    // Implementation to save or update a custom field
    console.warn('saveCustomField implementation needed');
    // Assuming it returns the saved field, potentially with a generated ID if new
    return { ...field, field_id: field.field_id || uuidv4() };
}

export async function getConditionalRules(templateId: string): Promise<IConditionalRule[]> {
    // Implementation to fetch conditional rules for a template
    console.warn(`getConditionalRules implementation needed for template ${templateId}`);
    return [];
}

export async function saveConditionalRule(rule: IConditionalRule): Promise<IConditionalRule> {
    // Implementation to save or update a conditional rule
    console.warn('saveConditionalRule implementation needed');
    return { ...rule, rule_id: rule.rule_id || uuidv4() };
}

export const addInvoiceAnnotation = withAuth(async (
    user,
    { tenant },
    annotation: Omit<IInvoiceAnnotation, 'annotation_id'>
): Promise<IInvoiceAnnotation> => {
    // Implementation to add an invoice annotation
    console.warn('addInvoiceAnnotation implementation needed');
    const { knex } = await createTenantKnex();
    const newAnnotation = {
        annotation_id: uuidv4(),
        tenant: tenant, // Assuming tenant is required
        ...annotation,
        created_at: new Date(), // Assuming timestamp needed (Use Date object)
    };
    return newAnnotation;
});

export const getInvoiceAnnotations = withSerializableAuth(withAuth(async (
    user,
    { tenant },
    invoiceId: string
): Promise<IInvoiceAnnotation[]> => {
    const { knex } = await createTenantKnex();
    const invoice = await findAuthorizedInvoice(knex, user, tenant, invoiceId, ['invoice', 'read'], ['invoice', 'read']);
    if (!invoice) return [];
    const annotations = tenantDb(knex, tenant).table('invoice_annotations').where({ invoice_id: invoiceId });
    if (isClientUserType(user.user_type)) annotations.where({ is_internal: false });
    return annotations.orderBy('created_at', 'asc');
}));
// --- Server-Side Rendering Action ---

/**
 * Renders an invoice template entirely on the server-side.
 * Evaluates template AST and renders the resulting output to HTML/CSS.
 *
 * @param templateId The ID of the template (standard or tenant).
 * @param invoiceData The data to populate the template with.
 * @returns A promise resolving to an object containing the rendered HTML and CSS.
 * @throws If template lookup, AST evaluation, or rendering fails.
 */
type RenderTemplateOnServerOptions = {
    templateAst?: TemplateAst | null;
    /**
     * The invoice this render is addressed to. When supplied the preview is
     * localized for its recipient, exactly as the generated PDF is — an MSP
     * checking an invoice before sending must see the client's language, not
     * their own. Sample-data previews omit it and stay in the authored labels.
     */
    invoiceId?: string | null;
    /**
     * Also return the render as the pages it prints as (`documentHtml`). A surface that
     * shows the document — rather than the fragment inline — asks for this, so a layout
     * with page breaks reads as separate sheets instead of one endless roll.
     */
    paginate?: boolean;
    /**
     * Whether to include the optional customer-safe marketplace licence breakdown
     * appendix when `marketplace-core` is enabled and a saved snapshot exists.
     * Defaults to `true`.
     */
    includeLicenceBreakdownAppendix?: boolean;
};

export const renderTemplateOnServer = withAuth(async (
    user,
    { tenant },
    templateId: string | null,
    invoiceData: WasmInvoiceViewModel | null, // Allow null invoiceData
    options?: RenderTemplateOnServerOptions
): Promise<RenderOutput | InvoiceTemplateActionError> => {
    // Handle null invoiceData early
    if (!invoiceData) {
        console.warn(`renderTemplateOnServer called with null invoiceData for template ${templateId}. Returning empty output.`);
        return { html: '', css: '' }; // Or throw an error if data is strictly required
    }

    try {
        let templateAst = (options?.templateAst ?? null) as TemplateAst | null;

        if (!templateAst) {
          if (!templateId) {
            throw new Error('Template id is required when no templateAst override is provided.');
          }
          const { knex } = await createTenantKnex();
          const templates = await withTransaction(knex, async (trx: Knex.Transaction) =>
            Invoice.getAllTemplates(trx, tenant)
          );
          const template = templates.find((entry) => entry.template_id === templateId);
          if (!template) {
            throw new Error(`Template ${templateId} not found for tenant ${tenant}.`);
          }
          templateAst = (template.templateAst ?? null) as TemplateAst | null;
        }

        if (!templateAst) {
          throw new Error(`Template ${templateId ?? '<inline>'} does not have a canonical templateAst payload.`);
        }

        // Same seam the PDF path uses, so the on-screen preview is authoritative.
        const invoiceId = options?.invoiceId ?? null;
        const pdfService = createPDFGenerationService(tenant);
        const recipientLocale = invoiceId
          ? await pdfService.resolveRenderLocale({ invoiceId })
          : null;
        // With no concrete invoice this resolves the tenant default, which is
        // what an unsent document would be dated in.
        const dateFormat = await pdfService.resolveRenderCountry(invoiceId ? { invoiceId } : {});
        const localized = await localizeTemplateAstForLocale(templateAst, recipientLocale);

        let effectiveInvoiceData: WasmInvoiceViewModel = invoiceData;
        let licenceSnapshot: MarketplaceClientSafeInvoiceEvidenceSnapshotBridge | null = null;
        const actorUserId = user?.user_id ?? user?.id;
        if (
          invoiceId &&
          options?.includeLicenceBreakdownAppendix !== false &&
          isEnterpriseMarketplaceBuild() &&
          typeof actorUserId === 'string' &&
          actorUserId.trim().length > 0 &&
          (await isMarketplaceCoreFlagEnabled({ tenantId: tenant, userId: actorUserId }))
        ) {
          const { knex } = await createTenantKnex();
          const actor = {
            user_id: actorUserId,
            tenant: user?.tenant ?? tenant,
            user_type: user?.user_type ?? null,
            contact_id: user?.contact_id ?? null,
          };
          try {
            const loaded = await readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(
              knex,
              tenant,
              {
                invoiceId,
                user: actor,
                allowDraftPreviewForInternal: !isClientUserType(actor.user_type),
              }
            );
            if (loaded && Array.isArray(loaded.segments) && loaded.segments.length > 0) {
              licenceSnapshot = loaded;
              const breakdownRows = await buildInvoiceLicenceBreakdownTemplateRowsBridge(
                loaded,
                {
                  locale: localized.locale ?? recipientLocale ?? undefined,
                  dateFormat,
                  t: localized.t,
                }
              );
              if (breakdownRows.length > 0) {
                effectiveInvoiceData = {
                  ...invoiceData,
                  licenseBreakdown: breakdownRows,
                };
              }
            }
          } catch (snapshotError: any) {
            const code = snapshotError?.code;
            if (code === 'not_finalized') {
              licenceSnapshot = null;
            } else if (code === 'forbidden' || code === 'unauthorized') {
              return permissionError(snapshotError?.message || 'Permission denied');
            } else {
              throw snapshotError;
            }
          }
        }

        const evaluation = evaluateTemplateAst(
          templateAst,
          effectiveInvoiceData as unknown as Record<string, unknown>,
          { bindingAliases: INVOICE_TEMPLATE_BINDING_ALIASES }
        );
        let { html, css } = await renderEvaluatedTemplateAst(localized.ast, evaluation, {
          locale: localized.locale,
          dateFormat,
          t: localized.t,
        });

        if (licenceSnapshot && !templateBindsLicenseBreakdown(templateAst)) {
          const appendixHtml = await renderInvoiceLicenceBreakdownAppendixHtmlBridge(
            licenceSnapshot,
            {
              locale: localized.locale ?? recipientLocale ?? undefined,
              dateFormat,
              t: localized.t,
            }
          );
          html = await appendLicenceBreakdownAppendixToHtmlDocumentBridge(html, appendixHtml);
        }

        console.log(`[Server Action] Successfully rendered template: ${templateId ?? 'inline-templateAst'}`);
        if (!options?.paginate) {
          return { html, css };
        }

        // The reader sees the pages this invoice prints as, chunked by the engine that prints
        // them — a template with page breaks is a stack of sheets, not one roll. Images are
        // inlined first, or the chunker measures a header the reader's frame draws taller.
        const { buildTemplateHtmlDocument, inlinePreviewDocumentImages } = await import('../lib/invoice-template-ast/server-render');
        const { paginateDocumentPreviewHtml } = await import('../lib/invoice-template-ast/previewPagination.server');
        const paginated = await paginateDocumentPreviewHtml(
          await inlinePreviewDocumentImages(
            buildTemplateHtmlDocument(localized.ast, { html, css, locale: localized.locale }, { title: 'Invoice preview' }),
          ),
          localized.ast,
        );
        return { html, css, documentHtml: paginated.html };

    } catch (error: any) {
        console.error(`[Server Action] Error rendering template ${templateId}:`, error);
        const expected = invoiceTemplateActionErrorFrom(error);
        if (expected) {
          return expected;
        }
        throw error;
    }
});

export const deleteInvoiceTemplate = withAuth(async (
    user,
    { tenant },
    templateId: string
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean; error?: string }> => {
    if (!await hasPermission(user, 'billing', 'delete')) {
        return {
            success: false,
            canDelete: false,
            code: 'VALIDATION_FAILED',
            message: 'Permission denied: billing delete required',
            dependencies: [],
            alternatives: [],
            error: 'Permission denied: billing delete required',
        };
    }

    const { knex } = await createTenantKnex();

    try {
        let templateWasTenantDefault = false;
        const result = await deleteEntityWithValidation('invoice_template', templateId, knex, tenant, async (trx) => {
            const db = tenantDb(trx, tenant);
            const tenantAssignment = await db.table('invoice_template_assignments')
                .select('assignment_id')
                .where({
                    scope_type: 'tenant',
                    template_source: 'custom',
                    invoice_template_id: templateId
                })
                .whereNull('scope_id')
                .first();

            templateWasTenantDefault = Boolean(tenantAssignment);

            await db.table('invoice_template_assignments')
                .where({
                    template_source: 'custom',
                    invoice_template_id: templateId
                })
                .del();

            // Clean up child records owned by the template
            await db.table('template_sections')
                .where({ template_id: templateId })
                .del();

            const deletedCount = await db.table('invoice_templates')
                .where({
                    template_id: templateId
                })
                .del();

            if (deletedCount === 0) {
                throw new Error('TEMPLATE_NOT_FOUND');
            }
        });

        if (result.deleted && templateWasTenantDefault) {
            await withTransaction(knex, async (trx) => {
                const db = tenantDb(trx, tenant);
                const fallbackCustom = await db.table('invoice_templates')
                    .select('template_id')
                    .orderBy('name')
                    .first();

                if (fallbackCustom) {
                    await setDefaultTemplate({
                        templateSource: 'custom',
                        templateId: fallbackCustom.template_id
                    });
                } else {
                    const fallbackStandard = await tenantDb(trx, GLOBAL_TEMPLATE_LOOKUP)
                        .unscoped('standard_invoice_templates', 'global standard invoice template fallback')
                        .select('standard_invoice_template_code')
                        .orderByRaw("CASE WHEN standard_invoice_template_code = 'standard-default' THEN 0 ELSE 1 END")
                        .orderBy('name')
                        .first();

                    if (fallbackStandard) {
                        await setDefaultTemplate({
                            templateSource: 'standard',
                            standardTemplateCode: fallbackStandard.standard_invoice_template_code
                        });
                    } else {
                        await db.table('invoice_template_assignments')
                            .where({ scope_type: 'tenant' })
                            .whereNull('scope_id')
                            .del();

                        await db.table('invoice_templates')
                            .update({ is_default: false });
                    }
                }
            });
        }

        console.log(`Successfully deleted template ${templateId} for tenant ${tenant}`);
        return {
            ...result,
            success: result.deleted === true,
            deleted: result.deleted
        };
    } catch (error: any) {
        console.error(`Error deleting invoice template ${templateId} for tenant ${tenant}:`, error);
        const expected = invoiceTemplateActionErrorFrom(error);
        const message = expected
            ? ('permissionError' in expected ? expected.permissionError : expected.actionError)
            : error?.message || 'An unexpected error occurred while deleting the template.';
        return {
            success: false,
            canDelete: false,
            code: 'VALIDATION_FAILED',
            message,
            dependencies: [],
            alternatives: [],
            error: message
        };
    }
});
