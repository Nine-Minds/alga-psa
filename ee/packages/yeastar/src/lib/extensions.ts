import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { createYeastarPbxClient, yeastarListData, type CreateYeastarPbxClientOptions } from './pbx/client';
import { mergeYeastarExtensions, type YeastarPbxExtension } from './extensionMap';
import {
  getYeastarProviderState,
  updateYeastarConfig,
  type YeastarProviderState,
} from './providerState';

const EXTENSION_PAGE_SIZE = 100;
/** Guard against a PBX that keeps answering full pages; 100 pages is 10k extensions. */
const EXTENSION_PAGE_LIMIT = 100;

async function listYeastarExtensions(
  client: Awaited<ReturnType<typeof createYeastarPbxClient>>,
): Promise<YeastarPbxExtension[]> {
  const all: YeastarPbxExtension[] = [];
  for (let page = 1; page <= EXTENSION_PAGE_LIMIT; page += 1) {
    const payload = await client.get('/extension/list', { page, page_size: EXTENSION_PAGE_SIZE });
    const rows = yeastarListData<YeastarPbxExtension>(payload);
    all.push(...rows);
    if (rows.length < EXTENSION_PAGE_SIZE) break;
  }
  return all;
}

/**
 * `extension/list` matched to internal users by email. Manual overrides the
 * admin set on the card survive the sync; an unmapped extension still
 * journals calls, it just gets no incoming-call card.
 */
export async function syncYeastarExtensions(
  tenantId: string,
  options: CreateYeastarPbxClientOptions = {},
): Promise<YeastarProviderState> {
  const client = await createYeastarPbxClient(tenantId, options);
  const pbxExtensions = await listYeastarExtensions(client);

  const { knex } = await createTenantKnex(tenantId);
  const users: Array<{ user_id: string; email: string | null }> = await tenantDb(knex, tenantId)
    .table('users')
    .where({ user_type: 'internal' })
    .select('user_id', 'email');
  const userIdByEmail = new Map<string, string>();
  for (const user of users) {
    if (user.email) userIdByEmail.set(user.email.trim().toLowerCase(), user.user_id);
  }

  if (pbxExtensions.length === 0) {
    logger.warn('[Yeastar] Extension sync returned no extensions', { tenantId });
  }

  await updateYeastarConfig(
    tenantId,
    (config) => ({
      ...config,
      extensions: mergeYeastarExtensions(config.extensions, pbxExtensions, userIdByEmail),
      extensionsSyncedAt: new Date().toISOString(),
    }),
    knex,
  );
  return getYeastarProviderState(tenantId);
}

export async function setYeastarExtensionUser(
  tenantId: string,
  input: { extension: string; userId: string | null },
): Promise<YeastarProviderState> {
  const extension = (input.extension ?? '').trim();
  await updateYeastarConfig(tenantId, (config) => {
    const index = config.extensions.findIndex((row) => row.extension === extension);
    if (index === -1) {
      throw new Error(`Extension ${extension || '(blank)'} is not in the synced list.`);
    }
    const extensions = config.extensions.slice();
    extensions[index] = {
      ...extensions[index],
      userId: input.userId,
      mappedBy: input.userId ? 'manual' : null,
    };
    return { ...config, extensions };
  });
  return getYeastarProviderState(tenantId);
}
