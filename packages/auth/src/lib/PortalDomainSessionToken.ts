import { randomBytes, createHash } from 'crypto';
import { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { claimSingleUse } from '@alga-psa/db/atomicConsume';
import { getAdminConnection } from '@alga-psa/db/admin';

import type { PortalSessionTokenPayload } from './session';
import type { PortalDomainRecord } from './PortalDomainModel';

const TABLE_NAME = 'portal_domain_session_otts';
const PORTAL_DOMAINS_TABLE = 'portal_domains';
const PORTAL_DOMAIN_OTT_PRUNE_TENANT = '__portal_domain_ott_prune__';
const PORTAL_DOMAIN_OTT_PRUNE_REASON = 'portal domain session OTT prune scans expired records across tenants';
const DEFAULT_TTL_SECONDS = 90;
const ISSUE_EVENT = 'portal_domain.ott_issued';
const CONSUME_EVENT = 'portal_domain.ott_consumed';
const FAILURE_EVENT = 'portal_domain.ott_failed';

type ConnectionFactory = () => Promise<Knex>;

let connectionFactory: ConnectionFactory = async () => getAdminConnection();

export function __setPortalDomainOttConnectionFactoryForTests(factory: ConnectionFactory | null): void {
  connectionFactory = factory ?? (async () => getAdminConnection());
}

interface PortalDomainSessionOttRow {
  id: string;
  tenant: string;
  portal_domain_id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
  consumed_at: Date | null;
  metadata: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface PortalDomainSessionOttMetadata {
  targetDomain: string;
  returnPath?: string;
  issuedBy?: string;
  issuedFromHost?: string;
  issuedAt?: string;
  userSnapshot: PortalSessionTokenPayload;
  [key: string]: unknown;
}

export interface PortalDomainSessionOtt {
  id: string;
  tenant: string;
  portalDomainId: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  consumedAt: Date | null;
  metadata: PortalDomainSessionOttMetadata;
  createdAt: Date;
  updatedAt: Date;
}

export interface IssuePortalDomainOttParams {
  tenant: string;
  portalDomainId: string;
  userId: string;
  targetDomain: string;
  userSnapshot: PortalSessionTokenPayload;
  requestedBy?: string;
  issuedFromHost: string;
  returnPath?: string;
  expiresInSeconds?: number;
}

export interface IssuePortalDomainOttResult {
  token: string;
  record: PortalDomainSessionOtt;
}

export interface ConsumePortalDomainOttParams {
  tenant: string;
  portalDomainId: string;
  token: string;
}

export type ConsumePortalDomainOttResult = PortalDomainSessionOtt | null;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function mapMetadata(raw: unknown, fallback: PortalDomainSessionOttMetadata): PortalDomainSessionOttMetadata {
  if (!raw || typeof raw !== 'object') {
    return fallback;
  }

  const candidate = raw as Record<string, unknown>;
  const targetDomain = typeof candidate.targetDomain === 'string' ? candidate.targetDomain : fallback.targetDomain;
  const returnPath = typeof candidate.returnPath === 'string' ? candidate.returnPath : fallback.returnPath;
  const issuedBy = typeof candidate.issuedBy === 'string' ? candidate.issuedBy : fallback.issuedBy;
  const issuedFromHost = typeof candidate.issuedFromHost === 'string' ? candidate.issuedFromHost : fallback.issuedFromHost;
  const issuedAt = typeof candidate.issuedAt === 'string' ? candidate.issuedAt : fallback.issuedAt;
  const userSnapshot = candidate.userSnapshot && typeof candidate.userSnapshot === 'object'
    ? candidate.userSnapshot as PortalSessionTokenPayload
    : fallback.userSnapshot;

  return {
    ...candidate,
    targetDomain,
    returnPath,
    issuedBy,
    issuedFromHost,
    issuedAt,
    userSnapshot,
  };
}

function mapRow(row: PortalDomainSessionOttRow): PortalDomainSessionOtt {
  const fallbackMetadata: PortalDomainSessionOttMetadata = {
    targetDomain: '',
    userSnapshot: {
      id: row.user_id,
    },
  };

  return {
    id: row.id,
    tenant: row.tenant,
    portalDomainId: row.portal_domain_id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    expiresAt: new Date(row.expires_at),
    consumedAt: row.consumed_at ? new Date(row.consumed_at) : null,
    metadata: mapMetadata(row.metadata, fallbackMetadata),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

async function getConnection(): Promise<Knex> {
  return connectionFactory();
}

async function loadPortalDomain(knex: Knex, tenant: string, portalDomainId: string): Promise<PortalDomainRecord | null> {
  const record = await tenantDb(knex, tenant).table<PortalDomainRecord>(PORTAL_DOMAINS_TABLE)
    .where({ id: portalDomainId })
    .first() as PortalDomainRecord | undefined;

  return record ?? null;
}

export async function issuePortalDomainOtt(params: IssuePortalDomainOttParams): Promise<IssuePortalDomainOttResult> {
  const {
    tenant,
    portalDomainId,
    userId,
    targetDomain,
    userSnapshot,
    requestedBy,
    issuedFromHost,
    returnPath,
    expiresInSeconds,
  } = params;

  if (!tenant || !portalDomainId || !userId) {
    throw new Error('Missing required fields to issue portal domain OTT.');
  }

  const knex = await getConnection();
  const domain = await loadPortalDomain(knex, tenant, portalDomainId);

  if (!domain) {
    logger.warn('Attempted to issue portal domain OTT for missing record', {
      tenant,
      portalDomainId,
    });
    throw new Error('Portal domain not found.');
  }

  if (domain.status !== 'active') {
    logger.warn('Attempted to issue OTT for inactive portal domain', {
      tenant,
      portalDomainId,
      status: domain.status,
    });
    throw new Error('Portal domain is not active.');
  }

  if (domain.domain !== targetDomain) {
    logger.warn('Target domain mismatch during OTT issuance', {
      tenant,
      portalDomainId,
      expected: domain.domain,
      provided: targetDomain,
    });
    throw new Error('Portal domain hostname mismatch.');
  }

  const token = generateToken();
  const tokenHash = hashToken(token);
  const ttlSeconds = Math.max(5, expiresInSeconds ?? DEFAULT_TTL_SECONDS);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

  const metadata: PortalDomainSessionOttMetadata = {
    targetDomain,
    returnPath,
    issuedBy: requestedBy ?? userId,
    issuedFromHost,
    issuedAt: new Date().toISOString(),
    userSnapshot,
  };

  const [row] = await tenantDb(knex, tenant).table<PortalDomainSessionOttRow>(TABLE_NAME)
    .insert({
      tenant,
      portal_domain_id: portalDomainId,
      user_id: userId,
      token_hash: tokenHash,
      expires_at: expiresAt,
      metadata,
    })
    .returning('*');

  const record = mapRow(row);

  logger.info(ISSUE_EVENT, {
    tenant,
    portal_domain_id: portalDomainId,
    user_id: userId,
    expires_at: record.expiresAt.toISOString(),
    issued_from_host: issuedFromHost,
    requested_by: requestedBy ?? userId,
  });

  return { token, record };
}

export async function consumePortalDomainOtt(params: ConsumePortalDomainOttParams): Promise<ConsumePortalDomainOttResult> {
  const { tenant, portalDomainId, token } = params;

  if (!token) {
    throw new Error('Token is required to consume portal domain OTT.');
  }

  const tokenHash = hashToken(token);
  const knex = await getConnection();
  const now = new Date();

  // One conditional UPDATE ... RETURNING (mechanism C): the token is spent only if it is unconsumed and
  // unexpired at the moment of the write, so concurrent redeemers cannot both succeed.
  const claimed = await claimSingleUse<PortalDomainSessionOttRow>(
    tenantDb(knex, tenant).table<PortalDomainSessionOttRow>(TABLE_NAME)
      .where({ token_hash: tokenHash, portal_domain_id: portalDomainId }),
    { now, set: { updated_at: now } }
  );

  if (!claimed) {
    // Diagnostics only: the claim above is the authority, this read just names why it lost.
    const row = await tenantDb(knex, tenant).table<PortalDomainSessionOttRow>(TABLE_NAME)
      .where({ token_hash: tokenHash, portal_domain_id: portalDomainId })
      .first() as PortalDomainSessionOttRow | undefined;
    logger.info(FAILURE_EVENT, {
      reason: !row ? 'not_found' : row.consumed_at ? 'already_consumed' : 'expired',
      tenant,
      portal_domain_id: portalDomainId,
      user_id: row?.user_id,
    });
    return null;
  }

  const record = mapRow(claimed);

  logger.info(CONSUME_EVENT, {
    tenant,
    portal_domain_id: portalDomainId,
    user_id: claimed.user_id,
    consumed_at: record.consumedAt?.toISOString(),
  });

  return record;
}

export interface PruneOttOptions {
  tenant?: string;
  before?: Date;
  dryRun?: boolean;
}

export async function pruneExpiredPortalDomainOtts(options: PruneOttOptions = {}): Promise<number> {
  const knex = await getConnection();
  const cutoff = options.before ?? new Date();
  const createOttQuery = (): Knex.QueryBuilder<PortalDomainSessionOttRow, any> => (
    options.tenant
      ? tenantDb(knex, options.tenant).table<PortalDomainSessionOttRow>(TABLE_NAME)
      : tenantDb(knex, PORTAL_DOMAIN_OTT_PRUNE_TENANT)
        .unscoped<PortalDomainSessionOttRow>(TABLE_NAME, PORTAL_DOMAIN_OTT_PRUNE_REASON)
  ) as Knex.QueryBuilder<PortalDomainSessionOttRow, any>;

  const expiredQuery = createOttQuery().where('expires_at', '<', cutoff);

  const consumedQuery = createOttQuery()
    .whereNotNull('consumed_at')
    .andWhere('consumed_at', '<', cutoff);

  if (options.dryRun) {
    const expiredIds = await expiredQuery.clone().pluck('id');
    const consumedIds = await consumedQuery.clone().pluck('id');
    const uniqueIds = new Set<string>();
    expiredIds.forEach((id) => {
      if (typeof id === 'string') uniqueIds.add(id);
    });
    consumedIds.forEach((id) => {
      if (typeof id === 'string') uniqueIds.add(id);
    });
    return uniqueIds.size;
  }

  const expiredDeleted = await expiredQuery.del();
  const consumedDeleted = await consumedQuery.del();

  const expiredNumber = typeof expiredDeleted === 'number' ? expiredDeleted : 0;
  const consumedNumber = typeof consumedDeleted === 'number' ? consumedDeleted : 0;

  return expiredNumber + consumedNumber;
}

export function __resetPortalDomainOttTestState(): void {
  connectionFactory = async () => getAdminConnection();
}
