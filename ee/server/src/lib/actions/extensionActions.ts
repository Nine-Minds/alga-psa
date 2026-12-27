'use server'

import { revalidatePath } from 'next/cache'
import { createTenantKnex } from '@/lib/db'
import { tenantDb, withTransaction } from '@alga-psa/db'
import { ExtensionRegistry } from '../extensions/registry'
import { ExtensionStorageService } from '../extensions/storage/storageService'
import logger from '@alga-psa/core/logger'
import { Extension } from '../extensions/types'
import { Knex } from 'knex'
import { withAuth, hasPermission } from '@alga-psa/auth'
import type { IUserWithRoles } from '@alga-psa/types'
import {
  deleteInstallSecretsRecord,
  getInstallConfig,
  upsertInstallConfigRecord,
  upsertInstallSecretsRecord,
} from '../extensions/installConfig'
import { listOrMaterializeEndpointsForVersion } from '../extensions/endpoints'
import { toggleExtensionV2, uninstallExtensionV2 } from './extRegistryV2Actions'

/**
 * Server actions for extension management
 */

const INSUFFICIENT_PERMISSIONS = 'Insufficient permissions'

/** On failure `error` is for the user: withAuth translates it through `messageKey`. */
type ExtensionSettingsResult = { success: boolean; error?: string; messageKey?: string }

const failure = (error: string, messageKey: string): ExtensionSettingsResult => ({ success: false, error, messageKey })
const permissionFailure = () => failure(INSUFFICIENT_PERMISSIONS, 'common:errors.auth.insufficientPermissions')
const notFoundFailure = () => failure('Extension not found', 'msp/extensions:settings.notFound')
const saveFailure = () => failure('Failed to save extension settings.', 'msp/extensions:messages.saveSettingsFailed')
const resetFailure = () => failure('Failed to reset extension settings.', 'msp/extensions:messages.resetSettingsFailed')
const secretsFailure = () => failure('Failed to update extension secrets.', 'msp/extensions:messages.updateSecretsFailed')

/** Extension settings and secrets are for staff holding the permission, never for client-portal users. */
async function hasExtensionAccess(user: IUserWithRoles, action: 'read' | 'write', knex: Knex): Promise<boolean> {
  if (user.user_type === 'client') return false
  return hasPermission(user, 'extension', action, knex)
}

/**
 * Fetch all extensions for the current tenant
 */
export const fetchExtensions = withAuth(async (user, { tenant }): Promise<Extension[]> => {
  const { knex } = await createTenantKnex()

  if (user.user_type === 'client') throw new Error('Insufficient permissions')
  const allowed = await hasPermission(user, 'extension', 'read', knex)
  if (!allowed) throw new Error('Insufficient permissions')

  // Prefer Registry v2 installs (EE) when available, otherwise fall back to legacy extensions table.
  try {
    const rows = await tenantDb(knex, tenant).table('tenant_extension_install as ti')
      .join('extension_registry as er', 'er.id', 'ti.registry_id')
      .join('extension_version as ev', 'ev.id', 'ti.version_id')
      .select({
        id: 'er.id',
        tenant_id: 'ti.tenant_id',
        name: 'er.name',
        description: 'er.description',
        version: 'ev.version',
        publisher: 'er.publisher',
        is_enabled: 'ti.is_enabled',
        created_at: 'ti.created_at',
        updated_at: 'ti.updated_at',
        main_entry: 'ev.main_entry',
        api_endpoints: 'ev.api_endpoints',
      })

    return rows.map((row: any) => ({
      id: row.id,
      tenant_id: row.tenant_id,
      name: row.name,
      description: row.description ?? null,
      version: row.version,
      manifest: {
        id: row.id,
        name: row.name,
        description: row.description ?? undefined,
        version: row.version,
        main: row.main_entry ?? undefined,
        author: row.publisher ?? undefined,
        settings: [],
        api: {
          endpoints: Array.isArray(row.api_endpoints)
            ? row.api_endpoints
            : (() => {
                try {
                  return JSON.parse(row.api_endpoints || '[]')
                } catch {
                  return []
                }
              })(),
        },
      },
      is_enabled: Boolean(row.is_enabled),
      created_at: row.created_at instanceof Date ? row.created_at : new Date(row.created_at ?? Date.now()),
      updated_at: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at ?? row.created_at ?? Date.now()),
    }))
  } catch (error: any) {
    const msg = error?.message ?? String(error)
    if (msg.toLowerCase().includes('tenant_extension_install') && msg.toLowerCase().includes('does not exist')) {
      return await withTransaction(knex, async (trx: Knex.Transaction) => {
        const registry = new ExtensionRegistry(trx)
        return await registry.getAllExtensions(tenant)
      })
    }
    throw error
  }
})

/**
 * Fetch a specific extension by ID
 */
export const fetchExtensionById = withAuth(async (user, { tenant }, extensionId: string): Promise<Extension | null> => {
  const { knex } = await createTenantKnex()

  if (user.user_type === 'client') throw new Error('Insufficient permissions')
  const allowed = await hasPermission(user, 'extension', 'read', knex)
  if (!allowed) throw new Error('Insufficient permissions')

  // Prefer Registry v2 installs by registryId, fall back to legacy extensionId.
  try {
    const row = await tenantDb(knex, tenant).table('tenant_extension_install as ti')
      .join('extension_registry as er', 'er.id', 'ti.registry_id')
      .join('extension_version as ev', 'ev.id', 'ti.version_id')
      .where('ti.registry_id', extensionId)
      .first({
        id: 'er.id',
        tenant_id: 'ti.tenant_id',
        name: 'er.name',
        description: 'er.description',
        version: 'ev.version',
        publisher: 'er.publisher',
        is_enabled: 'ti.is_enabled',
        created_at: 'ti.created_at',
        updated_at: 'ti.updated_at',
        main_entry: 'ev.main_entry',
        api_endpoints: 'ev.api_endpoints',
      })

    if (row) {
      const endpoints = Array.isArray((row as any).api_endpoints)
        ? (row as any).api_endpoints
        : (() => {
            try {
              return JSON.parse((row as any).api_endpoints || '[]')
            } catch {
              return []
            }
          })()

      return {
        id: row.id,
        tenant_id: row.tenant_id,
        name: row.name,
        description: row.description ?? null,
        version: row.version,
        manifest: {
          id: row.id,
          name: row.name,
          description: row.description ?? undefined,
          version: row.version,
          main: row.main_entry ?? undefined,
          author: row.publisher ?? undefined,
          settings: [],
          api: { endpoints },
        },
        is_enabled: Boolean(row.is_enabled),
        created_at: row.created_at instanceof Date ? row.created_at : new Date(row.created_at ?? Date.now()),
        updated_at: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at ?? row.created_at ?? Date.now()),
      }
    }
  } catch (error: any) {
    const msg = error?.message ?? String(error)
    if (!(msg.toLowerCase().includes('tenant_extension_install') && msg.toLowerCase().includes('does not exist'))) {
      throw error
    }
  }

  return await withTransaction(knex, async (trx: Knex.Transaction) => {
    const registry = new ExtensionRegistry(trx)
    return await registry.getExtension(extensionId, { tenant_id: tenant })
  })
})

/**
 * Enable or disable an extension
 */
export async function toggleExtension(extensionId: string): Promise<{ success: boolean; message: string }> {
  const out = await toggleExtensionV2(extensionId)
  if (!out.success) {
    return { success: false, message: out.message || 'Failed to toggle extension' }
  }
  revalidatePath('/msp/settings/extensions')
  revalidatePath(`/msp/settings/extensions/${extensionId}`)
  return { success: true, message: out.message || 'OK' }
}

/**
 * Uninstall an extension
 */
export async function uninstallExtension(extensionId: string): Promise<{ success: boolean; message: string }> {
  const out = await uninstallExtensionV2(extensionId)
  if (!out.success) {
    return { success: false, message: out.message || 'Failed to uninstall extension' }
  }
  revalidatePath('/msp/settings/extensions')
  return { success: true, message: out.message || 'OK' }
}

/**
 * Get extension settings
 */
export const getExtensionSettings = withAuth(async (user, { tenant }, extensionId: string): Promise<Record<string, any> | null> => {
  const { knex } = await createTenantKnex()
  if (!(await hasExtensionAccess(user, 'read', knex))) throw new Error(INSUFFICIENT_PERMISSIONS)

  const installConfig = await lookupInstallConfig(tenant, extensionId)
  if (installConfig) {
    return installConfig.config
  }
  
  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const storageService = new ExtensionStorageService(extensionId, tenant, trx)
      const settings = await storageService.get('settings')
      return settings || {}
    })
  } catch (error) {
    logger.error('Failed to get extension settings', { extensionId, error })
    return null
  }
})

/**
 * Update extension settings
 */
export const updateExtensionSettings = withAuth(async (
  user,
  { tenant },
  extensionId: string,
  settings: Record<string, any>
): Promise<ExtensionSettingsResult> => {
  const { knex } = await createTenantKnex()
  if (!(await hasExtensionAccess(user, 'write', knex))) {
    return permissionFailure()
  }

  const installConfig = await lookupInstallConfig(tenant, extensionId)
  if (installConfig) {
    try {
      await upsertInstallConfigRecord({
        installId: installConfig.installId,
        tenantId: tenant,
        config: settings,
        providers: installConfig.providers,
      })
      revalidatePath(`/msp/settings/extensions/${extensionId}/settings`)
      return { success: true }
    } catch (error) {
      logger.error('Failed to update extension install config', { extensionId, error })
      return saveFailure()
    }
  }
  
  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const registry = new ExtensionRegistry(trx)
      const extension = await registry.getExtension(extensionId, { tenant_id: tenant })
      
      if (!extension) {
        return notFoundFailure()
      }
      
      const storageService = new ExtensionStorageService(extensionId, tenant, trx)
      await storageService.set('settings', settings)
      
      logger.info('Extension settings updated', { extensionId, name: extension.name })
      
      // Revalidate the extension settings page
      revalidatePath(`/msp/settings/extensions/${extensionId}/settings`)
      
      return { success: true }
    })
  } catch (error) {
    logger.error('Failed to update extension settings', { extensionId, error })
    return saveFailure()
  }
})

/**
 * Reset extension settings to default
 */
export const resetExtensionSettings = withAuth(async (user, { tenant }, extensionId: string): Promise<ExtensionSettingsResult> => {
  const { knex } = await createTenantKnex()
  if (!(await hasExtensionAccess(user, 'write', knex))) {
    return permissionFailure()
  }

  const installConfig = await lookupInstallConfig(tenant, extensionId)
  if (installConfig) {
    try {
      await upsertInstallConfigRecord({
        installId: installConfig.installId,
        tenantId: tenant,
        config: {},
        providers: installConfig.providers,
      })
      revalidatePath(`/msp/settings/extensions/${extensionId}/settings`)
      return { success: true }
    } catch (error) {
      logger.error('Failed to reset extension install config', { extensionId, error })
      return resetFailure()
    }
  }
  
  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const registry = new ExtensionRegistry(trx)
      const extension = await registry.getExtension(extensionId, { tenant_id: tenant })
      
      if (!extension) {
        return notFoundFailure()
      }
      
      const storageService = new ExtensionStorageService(extensionId, tenant, trx)
      await storageService.delete('settings')
      
      logger.info('Extension settings reset', { extensionId, name: extension.name })
      
      // Revalidate the extension settings page
      revalidatePath(`/msp/settings/extensions/${extensionId}/settings`)
      
      return { success: true }
    })
  } catch (error) {
    logger.error('Failed to reset extension settings', { extensionId, error })
    return resetFailure()
  }
})

export interface ExtensionSecretsMetadata {
  installId: string
  secretsVersion?: string | null
  hasEnvelope: boolean
}

export const getExtensionSecretsMetadata = withAuth(async (user, { tenant }, extensionId: string): Promise<ExtensionSecretsMetadata | null> => {
  const { knex } = await createTenantKnex()
  if (!(await hasExtensionAccess(user, 'read', knex))) throw new Error(INSUFFICIENT_PERMISSIONS)

  const installConfig = await lookupInstallConfig(tenant, extensionId)
  if (!installConfig) {
    return null
  }

  return {
    installId: installConfig.installId,
    secretsVersion: installConfig.secretsVersion ?? null,
    hasEnvelope: Boolean(installConfig.secretEnvelope),
  }
})

export const updateExtensionSecrets = withAuth(async (
  user,
  { tenant },
  extensionId: string,
  secrets: Record<string, string>,
  options?: { clear?: boolean; expiresAt?: Date | string | null }
): Promise<ExtensionSettingsResult> => {
  const { knex } = await createTenantKnex()
  if (!(await hasExtensionAccess(user, 'write', knex))) {
    return permissionFailure()
  }

  const installConfig = await lookupInstallConfig(tenant, extensionId)
  if (!installConfig) {
    return notFoundFailure()
  }

  try {
    if (options?.clear) {
      await deleteInstallSecretsRecord({ installId: installConfig.installId, tenantId: tenant })
      revalidatePath(`/msp/settings/extensions/${extensionId}/settings`)
      return { success: true }
    }

    const entries = Object.entries(secrets).reduce<Record<string, string>>((acc, [key, value]) => {
      if (typeof value === 'string' && value.length > 0) {
        acc[key] = value
      }
      return acc
    }, {})

    if (Object.keys(entries).length === 0) {
      return { success: true }
    }

    await upsertInstallSecretsRecord({
      installId: installConfig.installId,
      tenantId: tenant,
      secrets: entries,
      expiresAt: options?.expiresAt ?? null,
    })

    revalidatePath(`/msp/settings/extensions/${extensionId}/settings`)
    return { success: true }
  } catch (error) {
    logger.error('Failed to update extension secrets', { extensionId, error })
    return secretsFailure()
  }
})

export interface ExtensionApiEndpointOption {
  id: string
  method: string
  path: string
  handler: string
}

/**
 * Returns the manifest-declared API endpoints for the currently-installed version of an extension.
 * Used for scheduled tasks endpoint selection.
 */
export const getExtensionApiEndpoints = withAuth(async (user, { tenant }, extensionId: string): Promise<ExtensionApiEndpointOption[]> => {
  if (user.user_type === 'client') throw new Error('Insufficient permissions')

  const { knex } = await createTenantKnex()
  const allowed = await hasPermission(user, 'extension', 'read', knex)
  if (!allowed) throw new Error('Insufficient permissions')

  const installConfig = await lookupInstallConfig(tenant, extensionId)
  if (!installConfig?.versionId) {
    return []
  }

  const rows = await listOrMaterializeEndpointsForVersion(installConfig.versionId)

  // v1: only expose schedulable endpoints (no path params).
  const isSchedulablePath = (p: string) => {
    const path = String(p || '')
    return !(path.includes('/:') || path.includes(':') || path.includes('{') || path.includes('}'))
  }
  const isSchedulableMethod = (m: string) => {
    const method = String(m || '').toUpperCase()
    return method === 'GET' || method === 'POST'
  }

  return rows
    .filter((row) => isSchedulablePath(row.path) && isSchedulableMethod(row.method))
    .map((row) => ({
      id: row.id,
      method: row.method,
      path: row.path,
      handler: row.handler,
    }))
})

async function lookupInstallConfig(tenantId: string, extensionId: string) {
  try {
    return await getInstallConfig({ tenantId, extensionId })
  } catch (error) {
    logger.error('Failed to load install config', { extensionId, tenantId, error })
    return null
  }
}
