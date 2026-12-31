/**
 * Shared Client Model - Core business logic for client operations
 * This model contains the essential client business logic extracted from
 * server actions and used by both server actions and workflow actions.
 */

import { paymentTermAssignmentSchema, storedPaymentTermSchema } from '../billingClients/paymentTermRules';
import { assertPaymentTermAssignment } from '../billingClients/paymentTermValidation';
import { assertClientPatchKeepsSeatArrangement } from '@alga-psa/core/config/deletion';
import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { 
  IClient, 
  CreateClientInput, 
  UpdateClientInput, 
  ClientCreationOptions 
} from '../interfaces/client.interfaces';
import { ValidationResult } from '../interfaces/validation.interfaces';
import { initializeClientDefaultTax } from '../billingClients/defaultTaxRate';
import {
  createClientWithDefaults,
  type CreateClientWithDefaultsData,
} from './clientCreation';

// =============================================================================
// VALIDATION SCHEMAS
// =============================================================================

// Core client form validation schema extracted from server actions
export const clientFormSchema = z.object({
  client_name: z.string().min(1, 'Client name is required'),
  client_type: z.enum(['company', 'individual']).optional(),
  url: z.union([z.string().url(), z.literal(''), z.null()]).optional(),
  phone_no: z.string().optional(),
  email: z.union([z.string().email(), z.literal(''), z.null()]).optional(),
  address: z.string().optional(),
  address_2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  zip: z.string().optional(),
  country: z.string().optional(),
  notes: z.string().optional(),
  payment_terms: paymentTermAssignmentSchema,
  // Calendar date the relationship began; null keeps the created_at fallback.
  client_since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'client_since must be a YYYY-MM-DD date').optional().nullable(),
  properties: z.record(z.string(), z.any()).optional(),
  parent_client_id: z.string().guid().optional().nullable(),
  contract_line_id: z.string().guid().optional().nullable()
});

// Complete client schema for validation
export const clientSchema = z.object({
  client_id: z.string().guid(),
  client_name: z.string(),
  client_type: z.enum(['company', 'individual']).nullable(),
  tenant: z.string().guid(),
  url: z.string().nullable(),
  phone_no: z.string().nullable(),
  email: z.string().nullable(),
  address: z.string().nullable(),
  address_2: z.string().nullable(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  zip: z.string().nullable(),
  country: z.string().nullable(),
  notes: z.string().nullable(),
  is_inactive: z.boolean().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  properties: z.record(z.string(), z.any()).nullable(),
  parent_client_id: z.string().guid().nullable(),
  contract_line_id: z.string().guid().nullable(),
  is_default: z.boolean().nullable(),
  // Additional allowlisted account columns written by the questionnaire answer
  // mapping engine. Optional/nullable so existing callers are unaffected; Zod
  // would otherwise strip these keys before the UPDATE.
  tax_id_number: z.string().nullable().optional(),
  payment_terms: storedPaymentTermSchema,
  billing_cycle: z.string().nullable().optional(),
  credit_limit: z.number().nullable().optional(),
  preferred_payment_method: z.string().nullable().optional(),
  auto_invoice: z.boolean().nullable().optional(),
  invoice_delivery_method: z.string().nullable().optional(),
  is_tax_exempt: z.boolean().nullable().optional(),
  tax_exemption_certificate: z.string().nullable().optional(),
  timezone: z.string().nullable().optional(),
  billing_email: z.string().nullable().optional()
});

// Client update schema
export const clientUpdateSchema = clientSchema.partial().omit({
  client_id: true,
  tenant: true,
  created_at: true
});

// =============================================================================
// Re-export interfaces for backward compatibility
// =============================================================================

export type { 
  IClient, 
  CreateClientInput, 
  UpdateClientInput, 
  ClientCreationOptions 
} from '../interfaces/client.interfaces';
export type { ValidationResult } from '../interfaces/validation.interfaces';

// =============================================================================
// VALIDATION HELPER FUNCTIONS
// =============================================================================

/**
 * Validates form data using the provided schema
 */
export function validateData<T>(schema: z.ZodSchema<T>, data: unknown): T {
  try {
    return schema.parse(data);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const errorMessages = error.issues.map(err => `${err.path.join('.')}: ${err.message}`).join(', ');
      throw new Error(`Validation failed: ${errorMessages}`);
    }
    throw error;
  }
}

/**
 * Cleans empty string values to null for nullable fields
 */
export function cleanNullableFields(data: Record<string, any>): Record<string, any> {
  const cleaned = { ...data };
  const nullableFields = [
    'url', 'phone_no', 'email', 'address', 'address_2', 
    'city', 'state', 'zip', 'country', 'notes', 'client_since',
    'parent_client_id', 'contract_line_id'
  ];
  
  for (const field of nullableFields) {
    if (cleaned[field] === '') {
      cleaned[field] = null;
    }
  }
  
  return cleaned;
}

// =============================================================================
// CORE CLIENT MODEL
// =============================================================================

export class ClientModel {
  /**
   * Validates client creation input
   */
  static validateCreateClientInput(input: CreateClientInput): ValidationResult {
    try {
      // Basic required field validation
      if (!input.client_name || input.client_name.trim() === '') {
        return { valid: false, errors: ['Client name is required'] };
      }

      // Clean nullable fields
      const cleanedInput = cleanNullableFields(input);
      
      // Validate with schema
      const validatedData = validateData(clientFormSchema, cleanedInput);
      
      return { valid: true, data: validatedData };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Validation failed']
      };
    }
  }

  /**
   * Validates client update input
   */
  static validateUpdateClientInput(input: UpdateClientInput): ValidationResult {
    try {
      // Clean nullable fields
      const cleanedInput = cleanNullableFields(input);
      
      // Validate with schema
      const validatedData = validateData(clientUpdateSchema, cleanedInput);
      
      return { valid: true, data: validatedData };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Validation failed']
      };
    }
  }

  // Email domain extraction removed for security

  /**
   * Create default tax settings for a client.
   *
   * Delegates to the shared, transactional initializer so this path resolves
   * the tenant's configured default (or the deterministic legacy fallback),
   * writes one client-wide `is_default` association, and never fabricates a
   * zero-rate or rounds a rate-global component.
   */
  static async createDefaultTaxSettings(
    clientId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<void> {
    await initializeClientDefaultTax(trx, tenant, clientId);
  }

  // Email suffix functionality removed for security

  /**
   * Create a new client with complete validation
   * Core logic extracted from server/src/lib/actions/client-actions/clientActions.ts
   */
  static async createClient(
    input: CreateClientInput,
    tenant: string,
    trx: Knex.Transaction,
    options: ClientCreationOptions = {}
  ): Promise<IClient> {
    // Validate input
    const validation = this.validateCreateClientInput(input);
    if (!validation.valid) {
      throw new Error(`Client validation failed: ${validation.errors?.join('; ')}`);
    }

    const clientData = { ...validation.data };

    // Prepare data for insertion (only include fields that exist in clients
    // table; `email` is not one of them — billing_email is). The shared seam
    // owns the website/url sync, the tenant default currency and the
    // billing-profile/contract/tax prerequisites.
    const insertData: CreateClientWithDefaultsData = {
      client_id: uuidv4(),
      client_name: clientData.client_name,
      client_type: clientData.client_type || 'company',
      url: clientData.url || null,
      notes: clientData.notes || null,
      payment_terms: clientData.payment_terms,
      client_since: clientData.client_since || null,
      is_inactive: false,
      // jsonb: node-postgres serializes the object, so do not pre-stringify it.
      properties: clientData.properties ?? null,
    };

    if (clientData.email) {
      insertData.billing_email = clientData.email;
    }

    // Email suffix functionality removed for security - no automatic domain registration
    return createClientWithDefaults(trx, tenant, insertData, {
      skipTaxSettings: options.skipTaxSettings,
    });
  }

  /**
   * Update an existing client
   */
  static async updateClient(
    clientId: string,
    input: UpdateClientInput,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<void> {
    // Validate input
    const validation = this.validateUpdateClientInput(input);
    if (!validation.valid) {
      throw new Error(`Client validation failed: ${validation.errors?.join('; ')}`);
    }

    const now = new Date();
    const updateData = { ...validation.data };

    if (updateData.payment_terms !== undefined) {
      const current = await tenantDb(trx, tenant).table('clients').where({ client_id: clientId }).first('payment_terms');
      await assertPaymentTermAssignment(trx, tenant, updateData.payment_terms, current?.payment_terms);
    }

    // Sync website fields
    if (updateData.properties?.website && !updateData.url) {
      updateData.url = updateData.properties.website;
    }
    if (updateData.url && (!updateData.properties || !updateData.properties.website)) {
      if (!updateData.properties) {
        updateData.properties = {};
      }
      updateData.properties.website = updateData.url;
    }

    // Prepare data for update
    const dbData: any = {
      ...updateData,
      updated_at: now.toISOString()
    };

    // Convert properties to JSON if present
    if (dbData.properties) {
      dbData.properties = JSON.stringify(dbData.properties);
    }

    // LEVERAGE: pattern client-inactive-write — every clients.is_inactive write asks the seat arrangement guard in its transaction
    await assertClientPatchKeepsSeatArrangement(trx, tenant, clientId, dbData);

    // Update client
    await tenantDb(trx, tenant).table('clients')
      .where({ client_id: clientId })
      .update(dbData);

    // Email suffix functionality removed for security
  }

  /**
   * Get a client by ID
   */
  static async getClientById(
    clientId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<any> {
    const client = await tenantDb(trx, tenant).table('clients')
      .where({ client_id: clientId })
      .first();
    
    // jsonb arrives parsed; only a text value needs parsing.
    if (client && typeof client.properties === 'string') {
      client.properties = JSON.parse(client.properties);
    }
    
    return client;
  }

  /**
   * Check if client exists
   */
  static async clientExists(
    clientId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<boolean> {
    const result = await tenantDb(trx, tenant).table('clients')
      .where({ client_id: clientId })
      .count('* as count')
      .first();
    
    return parseInt(String(result?.count || 0), 10) > 0;
  }

  /**
   * Get all clients for a tenant
   */
  static async getClientsByTenant(
    tenant: string,
    trx: Knex.Transaction,
    options: { includeInactive?: boolean } = {}
  ): Promise<any[]> {
    let query = tenantDb(trx, tenant).table('clients');
    
    if (!options.includeInactive) {
      query = query.where(function() {
        this.where('is_inactive', false).orWhereNull('is_inactive');
      });
    }
    
    const clients = await query.orderBy('client_name', 'asc');
    
    // Parse properties JSON for each client
    return clients.map(client => {
      if (typeof client.properties === 'string') {
        client.properties = JSON.parse(client.properties);
      }
      return client;
    });
  }
}
