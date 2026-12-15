import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getServiceRequestVisibilityProvider } from './providers/registry';
import type { ServiceRequestDefinitionShape } from './domain';
import type { RequestableEquipmentItem } from './equipmentField';
import { isAudienceSatisfied, loadRequesterRecord } from './definitionAudience';
import type { ServiceRequestPortalCatalogContext } from './portalCatalog';
import { resolveStaticDefaultValues } from './basicFormBuilder';
import { getServiceRequestFormBehaviorProvider } from './providers/registry';
import {
  collectElementVisibilityRules,
  computeVisibleFieldKeys,
  parseVisibilityRules,
  type VisibilityRule,
} from './formVisibility';
import {
  normalizeBasicFormSchema,
  type ServiceRequestInitialValues,
} from './formSchema';

interface PublishedDefinitionRow {
  tenant: string;
  definition_id: string;
  lifecycle_state: 'draft' | 'published' | 'archived';
  audience: unknown;
}

interface DefinitionVersionRow {
  definition_id: string;
  version_id: string;
  version_number: number;
  name: string;
  description: string | null;
  icon: string | null;
  category_id: string | null;
  sort_order: number;
  linked_service_id: string | null;
  visibility_provider: string;
  visibility_config: Record<string, unknown> | null;
  form_schema_snapshot: Record<string, unknown>;
  execution_provider: string;
  execution_config: Record<string, unknown> | null;
  form_behavior_provider: string;
  form_behavior_config: Record<string, unknown> | null;
}

export interface ServiceRequestPortalDefinitionDetail {
  definitionId: string;
  versionId: string;
  versionNumber: number;
  title: string;
  description: string | null;
  icon: string | null;
  formSchema: Record<string, unknown>;
  initialValues: ServiceRequestInitialValues;
  visibleFieldKeys: string[];
  executionProvider: string;
  executionConfig: Record<string, unknown>;
  formBehaviorProvider: string;
  formBehaviorConfig: Record<string, unknown>;
}

/**
 * Client portal projection of a definition detail: only what the request form
 * page renders. Execution/form-behavior config and version identifiers stay
 * server-side.
 */
export interface ServiceRequestPortalFormView {
  title: string;
  description: string | null;
  icon: string | null;
  formSchema: Record<string, unknown>;
  initialValues: ServiceRequestInitialValues;
  /**
   * The complete rule list, assembled server-side: every element's own `visibleWhen`
   * condition plus, for the advanced provider, its configured rules. The browser never
   * sees which provider the definition uses or what else its config holds.
   */
  visibilityRules: VisibilityRule[];
  /** The requester's client's requestable equipment; present only when the form has an Equipment field and `asset-checkout` is on. */
  equipmentItems?: RequestableEquipmentItem[];
}

export function toPortalFormView(
  detail: ServiceRequestPortalDefinitionDetail
): ServiceRequestPortalFormView {
  // One normalizer decides what an element is, so the portal and the builder agree.
  const normalized = normalizeBasicFormSchema(detail.formSchema);
  return {
    title: detail.title,
    description: detail.description,
    icon: detail.icon,
    formSchema: detail.formSchema,
    initialValues: detail.initialValues,
    visibilityRules: [
      ...collectElementVisibilityRules(normalized.fields),
      ...(detail.formBehaviorProvider === 'advanced'
        ? (parseVisibilityRules(detail.formBehaviorConfig) ?? [])
        : []),
    ],
  };
}

export async function getVisiblePublishedServiceRequestDefinitionDetail(
  knex: Knex,
  context: ServiceRequestPortalCatalogContext,
  definitionId: string
): Promise<ServiceRequestPortalDefinitionDetail | null> {
  const db = tenantDb(knex, context.tenant);
  const definition = (await db.table('service_request_definitions')
    .where({ definition_id: definitionId })
    .whereNot('lifecycle_state', 'archived')
    .first('tenant', 'definition_id', 'lifecycle_state', 'audience')) as PublishedDefinitionRow | undefined;

  if (!definition) {
    return null;
  }

  const latestVersion = (await db.table('service_request_definition_versions')
    .where({ definition_id: definitionId })
    .orderBy('version_number', 'desc')
    .first(
      'version_id',
      'definition_id',
      'version_number',
      'name',
      'description',
      'icon',
      'category_id',
      'sort_order',
      'linked_service_id',
      'visibility_provider',
      'visibility_config',
      'form_schema_snapshot',
      'execution_provider',
      'execution_config',
      'form_behavior_provider',
      'form_behavior_config'
    )) as DefinitionVersionRow | undefined;

  if (!latestVersion) {
    return null;
  }

  const visibilityProvider = getServiceRequestVisibilityProvider(latestVersion.visibility_provider);
  if (!visibilityProvider) {
    return null;
  }

  const definitionForVisibility: Pick<ServiceRequestDefinitionShape, 'tenant' | 'metadata' | 'linkedServiceId'> = {
    tenant: definition.tenant,
    metadata: {
      name: latestVersion.name,
      description: latestVersion.description,
      icon: latestVersion.icon,
      categoryId: latestVersion.category_id,
      sortOrder: latestVersion.sort_order,
    },
    linkedServiceId: latestVersion.linked_service_id,
  };

  const canAccess = await visibilityProvider.canAccessDefinition(
    {
      tenant: context.tenant,
      requesterUserId: context.requesterUserId,
      clientId: context.clientId,
      contactId: context.contactId ?? null,
    },
    definitionForVisibility,
    latestVersion.visibility_config ?? {}
  );
  if (!canAccess) return null;
  const requester = await loadRequesterRecord(knex, context.tenant, context);
  if (!isAudienceSatisfied(definition.audience, requester)) return null;

  const formBehaviorProvider = getServiceRequestFormBehaviorProvider(
    latestVersion.form_behavior_provider
  );
  if (!formBehaviorProvider) {
    return null;
  }

  const staticInitialValues = resolveStaticDefaultValues(latestVersion.form_schema_snapshot);
  const dynamicInitialValues = formBehaviorProvider.resolveInitialValues
    ? await formBehaviorProvider.resolveInitialValues(
        {
          tenant: context.tenant,
          requesterUserId: context.requesterUserId,
          clientId: context.clientId,
          contactId: context.contactId ?? null,
        },
        latestVersion.form_behavior_config ?? {}
      )
    : {};
  const resolvedInitialValues = {
    ...staticInitialValues,
    ...dynamicInitialValues,
  } as ServiceRequestInitialValues;

  // The provider decides when it has its own rule list; otherwise the elements' own
  // `visibleWhen` conditions decide, evaluated against the values the form opens with.
  const snapshotFields = Array.isArray((latestVersion.form_schema_snapshot as any)?.fields)
    ? ((latestVersion.form_schema_snapshot as any).fields as any[])
    : [];
  const visibleFieldKeys = formBehaviorProvider.resolveVisibleFieldKeys
    ? await formBehaviorProvider.resolveVisibleFieldKeys(
        {
          tenant: context.tenant,
          requesterUserId: context.requesterUserId,
          clientId: context.clientId,
          contactId: context.contactId ?? null,
        },
        latestVersion.form_schema_snapshot,
        resolvedInitialValues,
        latestVersion.form_behavior_config ?? {}
      )
    : computeVisibleFieldKeys(
        snapshotFields,
        collectElementVisibilityRules(snapshotFields),
        resolvedInitialValues,
        {
          requesterUserId: context.requesterUserId,
          clientId: context.clientId,
          contactId: context.contactId ?? null,
        }
      );

  return {
    definitionId,
    versionId: latestVersion.version_id,
    versionNumber: latestVersion.version_number,
    title: latestVersion.name,
    description: latestVersion.description,
    icon: latestVersion.icon,
    formSchema: latestVersion.form_schema_snapshot,
    initialValues: resolvedInitialValues,
    visibleFieldKeys,
    executionProvider: latestVersion.execution_provider,
    executionConfig: latestVersion.execution_config ?? {},
    formBehaviorProvider: latestVersion.form_behavior_provider,
    formBehaviorConfig: latestVersion.form_behavior_config ?? {},
  };
}
