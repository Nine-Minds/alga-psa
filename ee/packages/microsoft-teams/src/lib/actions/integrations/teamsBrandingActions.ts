import { hasPermission } from '@alga-psa/auth/rbac';
import { withAuth } from '@alga-psa/auth/withAuth';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { StorageService, getEntityLogoFile } from '@alga-psa/storage';
import { getTeamsAvailability } from '../../teams/teamsAvailability';
import {
  buildTeamsBrandingPrefill,
  nextTeamsBrandingRevision,
  parseSavedTeamsBranding,
  resolveEffectiveTeamsBranding,
  validateTeamsBrandingInput,
  type TeamsBrandingRow,
  type TeamsSavedBranding,
} from '../../teams/teamsBranding';
import {
  TEAMS_BRANDING_ICON_MAX_BYTES,
  TeamsBrandingIconError,
  buildTeamsBrandingIcons,
  hashTeamsBrandingImage,
  sniffTeamsBrandingImage,
  uprightTeamsBrandingImage,
  type TeamsBrandingIcons,
} from '../../teams/teamsBrandingIcons';
import type {
  TeamsBrandingIconPreviewResponse,
  TeamsBrandingSettings,
  TeamsBrandingSettingsResponse,
  TeamsBrandingValues,
} from '../../teams/teamsContracts';

const NOT_CONFIGURED = 'Teams is not configured for this tenant';
const FORBIDDEN = 'Forbidden';

type ActionContext = { tenant: string };
type SavedIcon = Pick<TeamsSavedBranding, 'iconOrigin' | 'iconFileId' | 'iconHash'>;

const DEFAULT_ICON: SavedIcon = { iconOrigin: 'default', iconFileId: null, iconHash: null };

/** Why this user may not manage Teams branding, or null when they may. */
async function denyReason(user: any, tenant: string): Promise<string | null> {
  if (user?.user_type === 'client') return FORBIDDEN;
  if (!(await hasPermission(user, 'system_settings', 'update'))) return FORBIDDEN;
  const availability = await getTeamsAvailability({ tenantId: tenant, userId: user?.user_id });
  return availability.enabled === false ? availability.message : null;
}

function failure(error: unknown, fallback: string): { success: false; error: string } {
  logger.error(`[TeamsBranding] ${fallback}`, { error });
  return { success: false, error: fallback };
}

function previewsOf(icons: TeamsBrandingIcons) {
  const dataUrl = (png: Buffer) => `data:image/png;base64,${png.toString('base64')}`;
  return {
    iconPreview: dataUrl(icons.color),
    outlinePreview: dataUrl(icons.outline),
    outlineFallback: icons.outlineFallback,
  };
}

const NO_PREVIEWS = { iconPreview: null, outlinePreview: null, outlineFallback: false };

async function readBrandingRow(knex: any, tenant: string): Promise<TeamsBrandingRow | undefined> {
  return tenantDb(knex, tenant)
    .table('teams_integrations')
    .select('branding_enabled', 'branding', 'branding_revision')
    .first();
}

async function readStoredImage(fileId: string): Promise<Buffer> {
  return (await StorageService.downloadFile(fileId)).buffer;
}

async function buildStoredIcons(fileId: string, what: string): Promise<TeamsBrandingIcons | null> {
  try {
    return await buildTeamsBrandingIcons(await readStoredImage(fileId));
  } catch (error) {
    logger.warn(`[TeamsBranding] The ${what} cannot be used as the Teams icon`, { fileId, error });
    return null;
  }
}

async function readTenantBranding(knex: any, tenant: string): Promise<TeamsBrandingValues> {
  const row = await tenantDb(knex, tenant).table('tenant_settings').select('settings').first();
  const logo = await getEntityLogoFile('tenant', tenant, tenant);
  const icons = logo ? await buildStoredIcons(logo.fileId, 'tenant logo') : null;

  return {
    ...buildTeamsBrandingPrefill(row?.settings?.branding, icons !== null),
    ...(icons ? previewsOf(icons) : NO_PREVIEWS),
  };
}

async function loadSettings(knex: any, tenant: string): Promise<TeamsBrandingSettings> {
  const row = await readBrandingRow(knex, tenant);
  const saved = parseSavedTeamsBranding(row?.branding);
  const icons = saved?.iconFileId ? await buildStoredIcons(saved.iconFileId, 'saved icon') : null;

  return {
    configured: Boolean(row),
    enabled: row?.branding_enabled === true,
    revision: Number(row?.branding_revision ?? 0),
    saved: saved && {
      appName: saved.appName,
      accentColor: saved.accentColor,
      iconOrigin: saved.iconOrigin,
      ...(icons ? previewsOf(icons) : NO_PREVIEWS),
    },
    iconUnavailable: Boolean(saved?.iconFileId) && !icons,
    tenantBranding: await readTenantBranding(knex, tenant),
  };
}

/** Checks an uploaded image and returns its bytes. */
async function readUploadedIcon(tenant: string, formData: FormData): Promise<Buffer> {
  const file = formData.get('icon');
  if (!file || typeof file === 'string' || file.size === 0) throw new TeamsBrandingIconError('unsupported');
  if (file.size > TEAMS_BRANDING_ICON_MAX_BYTES) throw new TeamsBrandingIconError('too_large');

  const bytes = Buffer.from(await file.arrayBuffer());
  const mime = sniffTeamsBrandingImage(bytes);
  if (!mime) throw new TeamsBrandingIconError('unsupported');
  try {
    await StorageService.validateFileUpload(tenant, mime, bytes.length);
  } catch (error) {
    throw new TeamsBrandingIconError((error as { status?: number })?.status === 413 ? 'too_large' : 'unsupported');
  }
  return bytes;
}

/** Stores a Teams-only copy, so a later change of the tenant logo does not reach Teams. */
async function storeIcon(tenant: string, userId: string, source: Buffer): Promise<string> {
  const bytes = await uprightTeamsBrandingImage(source);
  const mime = sniffTeamsBrandingImage(bytes)!;
  const extension = mime === 'image/svg+xml' ? 'svg' : mime.slice('image/'.length);
  const file = await StorageService.uploadFile(tenant, bytes, `teams-app-icon.${extension}`, {
    mime_type: mime,
    uploaded_by_id: userId,
    isImageAvatar: true,
    isEntityLogo: true,
    // It never gets a documents row, so it must not announce itself as a document.
    isDerivedArtifact: true,
    metadata: { context: 'teams_app_icon' },
  });
  return file.file_id;
}

async function removeIcon(tenant: string, fileId: string, userId: string): Promise<void> {
  try {
    await StorageService.deleteSystemArtifact(tenant, fileId, userId);
  } catch (error) {
    logger.warn('[TeamsBranding] Could not delete an unused Teams icon', { tenant, fileId, error });
  }
}

export async function getTeamsBrandingSettingsImpl(
  user: unknown,
  { tenant }: ActionContext
): Promise<TeamsBrandingSettingsResponse> {
  try {
    const denied = await denyReason(user, tenant);
    if (denied) return { success: false, error: denied };

    const { knex } = await createTenantKnex(tenant);
    return { success: true, settings: await loadSettings(knex, tenant) };
  } catch (error) {
    return failure(error, 'Failed to load Teams branding');
  }
}

/** Shows an image as Teams will get it, before anything is saved. */
export async function previewTeamsBrandingIconImpl(
  user: unknown,
  { tenant }: ActionContext,
  formData: FormData
): Promise<TeamsBrandingIconPreviewResponse> {
  try {
    const denied = await denyReason(user, tenant);
    if (denied) return { success: false, error: denied };

    const icons = await buildTeamsBrandingIcons(await readUploadedIcon(tenant, formData));
    return { success: true, ...previewsOf(icons) };
  } catch (error) {
    if (error instanceof TeamsBrandingIconError) return { success: false, iconError: error.reason };
    return failure(error, 'Failed to read the icon');
  }
}

/**
 * Form fields: `enabled`, and while it is on `appName`, `accentColor`,
 * `iconSource` (keep, tenant_logo, upload or default) and `icon` for an upload.
 * Turning branding off keeps what was saved. Tenant branding is only read.
 */
export async function saveTeamsBrandingSettingsImpl(
  user: unknown,
  { tenant }: ActionContext,
  formData: FormData
): Promise<TeamsBrandingSettingsResponse> {
  const userId = (user as any)?.user_id as string;
  let uploadedFileId: string | null = null;

  try {
    const denied = await denyReason(user, tenant);
    if (denied) return { success: false, error: denied };

    const { knex } = await createTenantKnex(tenant);
    const current = await readBrandingRow(knex, tenant);
    if (!current) return { success: false, error: NOT_CONFIGURED };

    const enabled = formData.get('enabled') === 'true';
    let values: { appName: string; accentColor: string } | null = null;
    let icon: SavedIcon | 'keep' = 'keep';

    if (enabled) {
      const checked = validateTeamsBrandingInput({
        appName: formData.get('appName'),
        accentColor: formData.get('accentColor'),
      });
      if (checked.ok === false) return { success: false, fieldErrors: checked.errors };
      values = checked.value;

      const iconSource = formData.get('iconSource');
      if (iconSource === 'default') {
        icon = DEFAULT_ICON;
      } else if (iconSource === 'tenant_logo' || iconSource === 'upload') {
        let bytes: Buffer;
        if (iconSource === 'upload') {
          bytes = await readUploadedIcon(tenant, formData);
        } else {
          const logo = await getEntityLogoFile('tenant', tenant, tenant);
          if (!logo) throw new TeamsBrandingIconError('missing');
          bytes = await readStoredImage(logo.fileId);
        }
        await buildTeamsBrandingIcons(bytes);

        const iconHash = hashTeamsBrandingImage(bytes);
        const saved = parseSavedTeamsBranding(current.branding);
        const reusable =
          saved?.iconFileId && saved.iconHash === iconHash && (await buildStoredIcons(saved.iconFileId, 'saved icon'));
        if (!reusable) uploadedFileId = await storeIcon(tenant, userId, bytes);
        icon = { iconOrigin: iconSource, iconFileId: uploadedFileId ?? saved!.iconFileId, iconHash };
      }
    }

    const replacedFileId = await withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, tenant);
      const row: TeamsBrandingRow | undefined = await db
        .table('teams_integrations')
        .select('branding_enabled', 'branding', 'branding_revision')
        .forUpdate()
        .first();
      if (!row) throw new Error(NOT_CONFIGURED);

      const saved = parseSavedTeamsBranding(row.branding);
      const chosen = icon === 'keep' ? saved ?? DEFAULT_ICON : icon;
      if (chosen.iconFileId && chosen.iconFileId !== uploadedFileId && chosen.iconFileId !== saved?.iconFileId) {
        throw new Error('The saved icon was replaced by another save');
      }

      const next: TeamsBrandingRow = {
        branding_enabled: enabled,
        branding: values
          ? {
              ...values,
              iconOrigin: chosen.iconOrigin,
              iconFileId: chosen.iconFileId,
              iconHash: chosen.iconHash,
            }
          : saved,
      };
      await db.table('teams_integrations').update({
        branding_enabled: enabled,
        branding: next.branding ? JSON.stringify(next.branding) : null,
        branding_revision: nextTeamsBrandingRevision(row, next),
        updated_by: userId ?? null,
        updated_at: new Date(),
      });

      return values && saved?.iconFileId !== chosen.iconFileId ? saved?.iconFileId ?? null : null;
    });

    uploadedFileId = null;
    if (replacedFileId) await removeIcon(tenant, replacedFileId, userId);

    return { success: true, settings: await loadSettings(knex, tenant) };
  } catch (error) {
    if (uploadedFileId) await removeIcon(tenant, uploadedFileId, userId);
    if (error instanceof TeamsBrandingIconError) return { success: false, fieldErrors: { icon: error.reason } };
    return failure(error, 'Failed to save Teams branding');
  }
}

/** The icons for the package being downloaded; null means the AlgaPSA icons. */
export async function getTeamsAppPackageIconsImpl(
  user: unknown,
  { tenant }: ActionContext
): Promise<TeamsBrandingIcons | null> {
  try {
    if (await denyReason(user, tenant)) return null;
    const { knex } = await createTenantKnex(tenant);
    const { iconFileId } = resolveEffectiveTeamsBranding(await readBrandingRow(knex, tenant));
    return iconFileId ? await buildStoredIcons(iconFileId, 'saved icon') : null;
  } catch (error) {
    logger.error('[TeamsBranding] Could not load the package icons', { tenant, error });
    return null;
  }
}

export const getTeamsAppPackageIcons = withAuth(async (user, { tenant }) =>
  getTeamsAppPackageIconsImpl(user, { tenant })
);
