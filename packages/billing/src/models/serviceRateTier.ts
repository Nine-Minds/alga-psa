import { requireTenantId, tenantDb } from '@alga-psa/db';
import type { IServiceRateTier, ICreateServiceRateTier, IUpdateServiceRateTier } from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { validateData } from '@alga-psa/core';
import { Knex } from 'knex';

// Use a constant for environment check
const IS_DEVELOPMENT = typeof window !== 'undefined' && 
  globalThis.window.location.hostname === 'localhost';

const log = {
  info: (message: string, ...args: unknown[]) => {
    if (IS_DEVELOPMENT) {
      globalThis.console.log(message, ...args);
    }
  },
  error: (message: string, ...args: unknown[]) => {
    globalThis.console.error(message, ...args);
  }
};

function tenantScopedTable<Row extends object = IServiceRateTier>(
  conn: Knex | Knex.Transaction,
  tenant: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>('service_rate_tiers');
}

// Schema for validating service rate tiers
export const serviceRateTierSchema = z.object({
  tier_id: z.string(),
  service_id: z.string(),
  min_quantity: z.number().int().positive(),
  max_quantity: z.number().int().positive().nullable(),
  rate: z.number().nonnegative(),
  tenant: z.string().min(1, 'Tenant is required'),
  created_at: z.string().optional(),
  updated_at: z.string().optional()
});

export const createServiceRateTierSchema = serviceRateTierSchema.omit({ 
  tier_id: true,
  tenant: true,
  created_at: true,
  updated_at: true
});

// PostgreSQL returns timestamps as Dates. Expose the same instants as ISO strings.
const databaseTimestamp = z.union([z.string(), z.date().transform((date) => date.toISOString())]).optional();
// RETURNING yields the numeric rate as a string. Selects cast it in SQL.
const databaseRate = z.union([z.number(), z.string().transform(Number)]).pipe(serviceRateTierSchema.shape.rate);
const serviceRateTierRowSchema = serviceRateTierSchema.extend({
  rate: databaseRate,
  created_at: databaseTimestamp,
  updated_at: databaseTimestamp,
});

// Plain names only in RETURNING, which Citus restricts to immutable expressions.
const returnedColumns = [
  'tier_id', 'service_id', 'min_quantity', 'max_quantity', 'rate',
  'tenant', 'created_at', 'updated_at',
];

function selectedColumns(conn: Knex | Knex.Transaction) {
  return returnedColumns.map((column) =>
    column === 'rate' ? conn.raw('CAST(rate AS FLOAT) as rate') : column
  );
}

const ServiceRateTier = {
  /**
   * Get all rate tiers for a specific service
   */
  getByServiceId: async (knexOrTrx: Knex | Knex.Transaction, serviceId: string): Promise<IServiceRateTier[]> => {
    const tenant = await requireTenantId(knexOrTrx);

    log.info(`[ServiceRateTier.getByServiceId] Fetching rate tiers for service: ${serviceId} in tenant: ${tenant}`);

    try {
      const tiers = await tenantScopedTable(knexOrTrx, tenant)
        .where({ 
          service_id: serviceId
        })
        .orderBy('min_quantity', 'asc')
        .select(...selectedColumns(knexOrTrx));
      
      log.info(`[ServiceRateTier.getByServiceId] Found ${tiers.length} rate tiers`);

      const validatedTiers = tiers.map((tier): IServiceRateTier =>
        validateData(serviceRateTierRowSchema, tier)
      );

      return validatedTiers;
    } catch (error) {
      log.error(`[ServiceRateTier.getByServiceId] Error fetching rate tiers for service ${serviceId}:`, error);
      throw error;
    }
  },

  /**
   * Get a specific rate tier by ID
   */
  getById: async (knexOrTrx: Knex | Knex.Transaction, tierId: string): Promise<IServiceRateTier | null> => {
    const tenant = await requireTenantId(knexOrTrx);

    log.info(`[ServiceRateTier.getById] Fetching rate tier with ID: ${tierId} for tenant: ${tenant}`);

    try {
      const [tier] = await tenantScopedTable(knexOrTrx, tenant)
        .where({
          tier_id: tierId
        })
        .select(...selectedColumns(knexOrTrx));

      if (!tier) {
        log.info(`[ServiceRateTier.getById] No rate tier found with ID: ${tierId} for tenant: ${tenant}`);
        return null;
      }

      log.info(`[ServiceRateTier.getById] Found rate tier for service: ${tier.service_id}`);
      return validateData(serviceRateTierRowSchema, tier);
    } catch (error) {
      log.error(`[ServiceRateTier.getById] Error fetching rate tier ${tierId}:`, error);
      throw error;
    }
  },

  /**
   * Create a new rate tier
   */
  create: async (knexOrTrx: Knex | Knex.Transaction, tierData: ICreateServiceRateTier): Promise<IServiceRateTier> => {
    const tenant = await requireTenantId(knexOrTrx);

    // Validate the input data
    validateData(createServiceRateTierSchema, tierData);
    
    // Check for overlapping tiers
    await ServiceRateTier.validateNoOverlappingTiers(
      knexOrTrx,
      tierData.service_id,
      tierData.min_quantity,
      tierData.max_quantity,
      null // No tier ID to exclude
    );
    
    const newTier = {
      tier_id: uuidv4(),
      tenant,
      ...tierData
    };

    log.info('[ServiceRateTier.create] Creating new rate tier:', newTier);

    try {
      const [createdTier] = await tenantScopedTable(knexOrTrx, tenant)
        .insert(newTier)
        .returning(returnedColumns);

      log.info('[ServiceRateTier.create] Successfully created rate tier:', createdTier);
      return validateData(serviceRateTierRowSchema, createdTier);
    } catch (error) {
      log.error('[ServiceRateTier.create] Database error:', error);
      throw error;
    }
  },

  /**
   * Update an existing rate tier
   */
  update: async (knexOrTrx: Knex | Knex.Transaction, tierId: string, tierData: IUpdateServiceRateTier): Promise<IServiceRateTier | null> => {
    const tenant = await requireTenantId(knexOrTrx);

    try {
      // Get the current tier to check service_id
      const currentTier = await ServiceRateTier.getById(knexOrTrx, tierId);
      if (!currentTier) {
        log.error(`[ServiceRateTier.update] Tier not found: ${tierId}`);
        return null;
      }
      
      // Check for overlapping tiers if min_quantity or max_quantity is being updated
      if (tierData.min_quantity !== undefined || tierData.max_quantity !== undefined) {
        await ServiceRateTier.validateNoOverlappingTiers(
          knexOrTrx,
          currentTier.service_id,
          tierData.min_quantity ?? currentTier.min_quantity,
          tierData.max_quantity ?? currentTier.max_quantity,
          tierId // Exclude this tier from the overlap check
        );
      }

      const [updatedTier] = await tenantScopedTable(knexOrTrx, tenant)
        .where({
          tier_id: tierId
        })
        .update({
          ...tierData,
          updated_at: new Date().toISOString()
        })
        .returning(returnedColumns);

      if (!updatedTier) {
        log.info(`[ServiceRateTier.update] No rate tier found with ID: ${tierId} for tenant: ${tenant}`);
        return null;
      }

      return validateData(serviceRateTierRowSchema, updatedTier);
    } catch (error) {
      log.error(`[ServiceRateTier.update] Error updating rate tier ${tierId}:`, error);
      throw error;
    }
  },

  /**
   * Delete a rate tier
   */
  delete: async (knexOrTrx: Knex | Knex.Transaction, tierId: string): Promise<boolean> => {
    const tenant = await requireTenantId(knexOrTrx);

    try {
      const deletedCount = await tenantScopedTable(knexOrTrx, tenant)
        .where({
          tier_id: tierId
        })
        .del();

      log.info(`[ServiceRateTier.delete] Deleted rate tier ${tierId} for tenant ${tenant}. Affected rows: ${deletedCount}`);
      return deletedCount > 0;
    } catch (error) {
      log.error(`[ServiceRateTier.delete] Error deleting rate tier ${tierId}:`, error);
      throw error;
    }
  },

  /**
   * Delete all rate tiers for a service
   */
  deleteByServiceId: async (knexOrTrx: Knex | Knex.Transaction, serviceId: string): Promise<number> => {
    const tenant = await requireTenantId(knexOrTrx);

    try {
      const deletedCount = await tenantScopedTable(knexOrTrx, tenant)
        .where({
          service_id: serviceId
        })
        .del();

      log.info(`[ServiceRateTier.deleteByServiceId] Deleted ${deletedCount} rate tiers for service ${serviceId} in tenant ${tenant}`);
      return deletedCount;
    } catch (error) {
      log.error(`[ServiceRateTier.deleteByServiceId] Error deleting rate tiers for service ${serviceId}:`, error);
      throw error;
    }
  },

  /**
   * Validate that there are no overlapping tiers for the same service
   */
  validateNoOverlappingTiers: async (
    knexOrTrx: Knex | Knex.Transaction,
    serviceId: string,
    minQuantity: number,
    maxQuantity: number | null,
    excludeTierId: string | null = null
  ): Promise<void> => {
    const tenant = await requireTenantId(knexOrTrx);

    try {
      // Build a query to find overlapping tiers
      const query = tenantScopedTable(knexOrTrx, tenant)
        .where({
          service_id: serviceId
        })
        .where(function() {
          // Case 1: New tier's min is within an existing tier's range
          this.where(function() {
            this.where('min_quantity', '<=', minQuantity)
              .where(function() {
                this.whereNull('max_quantity')
                  .orWhere('max_quantity', '>=', minQuantity);
              });
          })
          // Case 2: New tier's max is within an existing tier's range
          .orWhere(function() {
            if (maxQuantity !== null) {
              this.where('min_quantity', '<=', maxQuantity)
                .where(function() {
                  this.whereNull('max_quantity')
                    .orWhere('max_quantity', '>=', maxQuantity);
                });
            }
          })
          // Case 3: New tier completely contains an existing tier
          .orWhere(function() {
            this.where('min_quantity', '>=', minQuantity)
              .where(function() {
                if (maxQuantity !== null) {
                  this.where('min_quantity', '<=', maxQuantity);
                } else {
                  this.whereRaw('1=1'); // Always true if new tier has no max
                }
              });
          });
        });

      // Exclude the current tier if updating
      if (excludeTierId) {
        query.whereNot('tier_id', excludeTierId);
      }

      const overlappingTiers = await query;

      if (overlappingTiers.length > 0) {
        const error = new Error(`Overlapping tier ranges detected for service ${serviceId}`);
        log.error(`[ServiceRateTier.validateNoOverlappingTiers] ${error.message}`, overlappingTiers);
        throw error;
      }
    } catch (error) {
      log.error(`[ServiceRateTier.validateNoOverlappingTiers] Error validating tiers for service ${serviceId}:`, error);
      throw error;
    }
  }
};

export default ServiceRateTier;
