import type { Page } from '@playwright/test';
import { tenantDb } from '@alga-psa/db';
import knex, { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { encode } from '@auth/core/jwt';
import { getSessionCookieName } from '@alga-psa/auth/session';

// Database configuration
export function getTestDbConfig() {
  return {
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      database: process.env.DB_NAME_SERVER || process.env.DB_NAME || 'ticket_response_state_test',
      user: process.env.DB_USER_SERVER || process.env.DB_USER || 'app_user',
      password: process.env.DB_PASSWORD_SERVER || process.env.DB_PASSWORD || 'postpass123',
    },
    pool: { min: 0, max: 5 },
  };
}

export function createTestDbConnection(): Knex {
  const config = getTestDbConfig();
  console.log('Database config:', {
    host: config.connection.host,
    port: config.connection.port,
    database: config.connection.database,
    user: config.connection.user,
    password: `[${config.connection.password?.length || 0} chars]`,
  });
  return knex(config);
}

function tenantTable(db: Knex, tenantId: string, table: string) {
  return tenantDb(db, tenantId).table(table);
}

// Environment setup
export function applyTestEnvDefaults(): void {
  // Ensure auth cookie naming matches the dev server config.
  // If NODE_ENV is 'production', cookies become '__Secure-*' and cannot be set on http://localhost.
  process.env.NODE_ENV = 'development';
  process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET || 'test-nextauth-secret';
  process.env.NEXTAUTH_URL = process.env.NEXTAUTH_URL || 'http://localhost:3000';
  process.env.E2E_AUTH_BYPASS = process.env.E2E_AUTH_BYPASS || 'true';
}

export function getBaseUrl(): string {
  return process.env.BASE_URL || process.env.NEXTAUTH_URL || 'http://localhost:3000';
}

// Tenant data types
export interface TenantTestData {
  tenant: {
    tenantId: string;
    tenantName: string;
  };
  adminUser: {
    userId: string;
    email: string;
  };
  client?: {
    clientId: string;
    clientName: string;
  };
}

// Create a test tenant with admin user
export async function createTestTenant(
  db: Knex,
  options: { companyName?: string; tenantId?: string } = {}
): Promise<TenantTestData> {
  const tenantId = options.tenantId || uuidv4();
  const userId = uuidv4();
  const clientId = uuidv4();
  const companyName = options.companyName || `Test Company ${uuidv4().slice(0, 6)}`;

  // Create tenant
  await tenantTable(db, tenantId, 'tenants').insert({
    tenant: tenantId,
    client_name: companyName,
    email: `admin-${tenantId.slice(0, 8)}@test.com`,
  });

  // Create user
  await tenantTable(db, tenantId, 'users').insert({
    user_id: userId,
    tenant: tenantId,
    username: `admin-${tenantId.slice(0, 8)}`,
    email: `admin-${tenantId.slice(0, 8)}@test.com`,
    first_name: 'Test',
    last_name: 'Admin',
    user_type: 'internal',
    is_inactive: false,
    hashed_password: 'not-a-real-hash',
  });

  // Create admin role with full permissions
  const roleId = uuidv4();
  await tenantTable(db, tenantId, 'roles').insert({
    role_id: roleId,
    tenant: tenantId,
    role_name: 'Test Admin',
    description: 'Full admin role for testing',
    msp: true,
    client: false,
  });

  // Create permissions for ticket operations
  const ticketPermissions = ['read', 'create', 'update', 'delete'];
  const permissionIds: string[] = [];

  for (const action of ticketPermissions) {
    const permissionId = uuidv4();
    permissionIds.push(permissionId);
    await tenantTable(db, tenantId, 'permissions').insert({
      permission_id: permissionId,
      tenant: tenantId,
      resource: 'ticket',
      action,
      msp: true,
      client: false,
    });
  }

  // Also add client and user permissions that might be needed
  const additionalResources = [
    { resource: 'client', actions: ['read'] },
    { resource: 'user', actions: ['read'] },
  ];

  for (const { resource, actions } of additionalResources) {
    for (const action of actions) {
      const permissionId = uuidv4();
      permissionIds.push(permissionId);
      await tenantTable(db, tenantId, 'permissions').insert({
        permission_id: permissionId,
        tenant: tenantId,
        resource,
        action,
        msp: true,
        client: false,
      });
    }
  }

  // Assign permissions to role
  for (const permissionId of permissionIds) {
    await tenantTable(db, tenantId, 'role_permissions').insert({
      tenant: tenantId,
      role_id: roleId,
      permission_id: permissionId,
    });
  }

  // Assign role to user
  await tenantTable(db, tenantId, 'user_roles').insert({
    tenant: tenantId,
    user_id: userId,
    role_id: roleId,
  });

  // Create client
  await tenantTable(db, tenantId, 'clients').insert({
    client_id: clientId,
    tenant: tenantId,
    client_name: companyName,
    created_at: new Date(),
    updated_at: new Date(),
  });

  // Create tenant settings
  await tenantTable(db, tenantId, 'tenant_settings').insert({
    tenant: tenantId,
    onboarding_completed: true,
    onboarding_completed_at: new Date(),
  }).onConflict('tenant').ignore();

  // Create email settings (skip if not needed - table has different schema now)
  // The tenant_email_settings table now uses 'tenant' (uuid) column

  // Link tenant to client
  await tenantTable(db, tenantId, 'tenant_companies').insert({
    tenant: tenantId,
    client_id: clientId,
    is_default: true,
  }).onConflict(['tenant', 'client_id']).ignore();

  return {
    tenant: {
      tenantId,
      tenantName: companyName,
    },
    adminUser: {
      userId,
      email: `admin-${tenantId.slice(0, 8)}@test.com`,
    },
    client: {
      clientId,
      clientName: companyName,
    },
  };
}

// Set up authenticated session for Playwright
export async function setupAuthSession(
  page: Page,
  tenantData: TenantTestData,
  baseUrl: string,
  db: Knex,
): Promise<void> {
  const secret = process.env.NEXTAUTH_SECRET || 'test-nextauth-secret';
  // Align with app runtime cookie naming (includes dev port suffix).
  const cookieName = getSessionCookieName();
  const maxAge = 60 * 60 * 24; // 24 hours
  const now = Math.floor(Date.now() / 1000);
  const sessionId = uuidv4();
  const expiresAt = new Date((now + maxAge) * 1000);

  await tenantTable(db, tenantData.tenant.tenantId, 'sessions').insert({
    tenant: tenantData.tenant.tenantId,
    session_id: sessionId,
    user_id: tenantData.adminUser.userId,
    token: '',
    login_method: 'credentials',
    last_activity_at: new Date(),
    expires_at: expiresAt,
    created_at: new Date(),
    updated_at: new Date(),
  });

  const payload = {
    sub: tenantData.adminUser.userId,
    id: tenantData.adminUser.userId,
    email: tenantData.adminUser.email,
    tenant: tenantData.tenant.tenantId,
    user_type: 'internal',
    name: 'Test Admin',
    proToken: 'playwright-mock-token',
    session_id: sessionId,
    login_method: 'credentials',
    iat: now,
    exp: now + maxAge,
  };

  // Use NextAuth's encode function with the same salt as the cookie name
  const token = await encode({
    token: payload,
    secret,
    maxAge,
    salt: cookieName,
  });

  // Add session cookie
  const parsedBaseUrl = new URL(baseUrl);
  parsedBaseUrl.pathname = '/';
  parsedBaseUrl.search = '';
  parsedBaseUrl.hash = '';
  const cookieUrl = parsedBaseUrl.toString();
  const context = page.context();
  const cookie = { name: cookieName, value: token, url: cookieUrl };

  try {
    await context.addCookies([cookie]);
  } catch (error) {
    console.error('[Test Auth] Failed to set cookies', {
      baseUrl,
      cookieUrl,
      cookieName,
      tokenLength: typeof token === 'string' ? token.length : null,
      cookieShape: {
        hasName: Boolean((cookie as any).name),
        hasValue: Boolean((cookie as any).value),
        hasUrl: Boolean((cookie as any).url),
        domain: (cookie as any).domain,
        path: (cookie as any).path,
        expires: (cookie as any).expires,
        httpOnly: (cookie as any).httpOnly,
        secure: (cookie as any).secure,
        sameSite: (cookie as any).sameSite,
      },
    });
    throw error;
  }

  console.log('[Test Auth] Session cookie set');
}

/**
 * Grants extra MSP permissions to the tenant's "Test Admin" role (createTestTenant only seeds
 * ticket, client and user permissions). Idempotent.
 */
export async function grantTestAdminPermissions(
  db: Knex,
  tenantId: string,
  grants: Array<{ resource: string; action: string }>,
): Promise<void> {
  const role = await tenantTable(db, tenantId, 'roles').where({ role_name: 'Test Admin' }).first(['role_id']);
  if (!role?.role_id) throw new Error('Test Admin role not found for tenant');
  for (const { resource, action } of grants) {
    const existing = await tenantTable(db, tenantId, 'permissions')
      .where({ resource, action, msp: true, client: false })
      .first(['permission_id']);
    const permissionId = existing?.permission_id ?? uuidv4();
    if (!existing) {
      await tenantTable(db, tenantId, 'permissions').insert({
        permission_id: permissionId, tenant: tenantId, resource, action, msp: true, client: false,
      });
    }
    await tenantTable(db, tenantId, 'role_permissions')
      .insert({ tenant: tenantId, role_id: role.role_id, permission_id: permissionId })
      .onConflict(['tenant', 'role_id', 'permission_id'])
      .ignore();
  }
}

// Combined helper to create tenant and set up auth
export async function createTenantAndLogin(
  db: Knex,
  page: Page,
  options: {
    companyName?: string;
    baseUrl?: string;
    tenantId?: string;
  } = {}
): Promise<TenantTestData> {
  const tenantData = await createTestTenant(db, {
    companyName: options.companyName,
    tenantId: options.tenantId,
  });
  await setupAuthSession(page, tenantData, options.baseUrl || getBaseUrl(), db);
  return tenantData;
}

// Set up authenticated session for client user
export async function setupClientAuthSession(
  page: Page,
  userId: string,
  email: string,
  tenantId: string,
  baseUrl: string,
  db?: Knex
): Promise<void> {
  const secret = process.env.NEXTAUTH_SECRET || 'test-nextauth-secret';
  // Align with app runtime cookie naming (includes dev port suffix).
  const cookieName = getSessionCookieName();
  const maxAge = 60 * 60 * 24; // 24 hours
  const now = Math.floor(Date.now() / 1000);
  const sessionId = uuidv4();

  // The session-revocation gate (packages/auth getSession) rejects JWTs that
  // carry no durable session identifier, so create the tracked session row
  // and stamp the JWT with it exactly like the internal setupAuthSession does.
  if (db) {
    await tenantTable(db, tenantId, 'sessions').insert({
      tenant: tenantId,
      session_id: sessionId,
      user_id: userId,
      token: '',
      login_method: 'credentials',
      last_activity_at: new Date(),
      expires_at: new Date((now + maxAge) * 1000),
      created_at: new Date(),
      updated_at: new Date(),
    });
  }

  const payload = {
    sub: userId,
    id: userId,
    email: email,
    tenant: tenantId,
    user_type: 'client',
    name: 'Test Client',
    proToken: 'playwright-mock-token',
    session_id: sessionId,
    login_method: 'credentials',
    iat: now,
    exp: now + maxAge,
  };

  // Use NextAuth's encode function with the same salt as the cookie name
  const token = await encode({
    token: payload,
    secret,
    maxAge,
    salt: cookieName,
  });

  // Add session cookie
  const parsedBaseUrl = new URL(baseUrl);
  parsedBaseUrl.pathname = '/';
  parsedBaseUrl.search = '';
  parsedBaseUrl.hash = '';
  const cookieUrl = parsedBaseUrl.toString();
  const context = page.context();
  const cookie = { name: cookieName, value: token, url: cookieUrl };

  try {
    await context.addCookies([cookie]);
  } catch (error) {
    console.error('[Test Auth] Failed to set client cookies', {
      baseUrl,
      cookieUrl,
      cookieName,
      tokenLength: typeof token === 'string' ? token.length : null,
      cookieShape: {
        hasName: Boolean((cookie as any).name),
        hasValue: Boolean((cookie as any).value),
        hasUrl: Boolean((cookie as any).url),
        domain: (cookie as any).domain,
        path: (cookie as any).path,
        expires: (cookie as any).expires,
        httpOnly: (cookie as any).httpOnly,
        secure: (cookie as any).secure,
        sameSite: (cookie as any).sameSite,
      },
    });
    throw error;
  }

  console.log('[Test Auth] Client session cookie set');
}

// Create client user with proper permissions
export async function createClientUser(
  db: Knex,
  tenantId: string,
  clientId: string
): Promise<{ userId: string; email: string; contactId: string }> {
  const userId = uuidv4();
  const contactId = uuidv4();
  const email = `client-${tenantId.slice(0, 8)}@test.com`;

  // Create contact first (user_id is in users table, not contacts)
  await tenantTable(db, tenantId, 'contacts').insert({
    contact_name_id: contactId,
    tenant: tenantId,
    full_name: 'Test Client Contact',
    email,
    created_at: new Date(),
    updated_at: new Date(),
    is_inactive: false,
    client_id: clientId,
  });

  // Create user with contact_id referencing the contact
  await tenantTable(db, tenantId, 'users').insert({
    user_id: userId,
    tenant: tenantId,
    username: `client-${tenantId.slice(0, 8)}`,
    email,
    first_name: 'Test',
    last_name: 'Client',
    user_type: 'client',
    is_inactive: false,
    hashed_password: 'not-a-real-hash',
    contact_id: contactId,
  });

  // Create client role with appropriate permissions
  const roleId = uuidv4();
  await tenantTable(db, tenantId, 'roles').insert({
    role_id: roleId,
    tenant: tenantId,
    role_name: 'Client User',
    description: 'Client role for testing',
    msp: false,
    client: true,
  });

  // Create ticket read permission for clients
  const permissionId = uuidv4();
  await tenantTable(db, tenantId, 'permissions').insert({
    permission_id: permissionId,
    tenant: tenantId,
    resource: 'ticket',
    action: 'read',
    msp: false,
    client: true,
  });

  // Assign permission to role
  await tenantTable(db, tenantId, 'role_permissions').insert({
    tenant: tenantId,
    role_id: roleId,
    permission_id: permissionId,
  });

  // Assign role to user
  await tenantTable(db, tenantId, 'user_roles').insert({
    tenant: tenantId,
    user_id: userId,
    role_id: roleId,
  });

  return { userId, email, contactId };
}
