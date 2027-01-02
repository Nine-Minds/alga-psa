import { Knex } from 'knex';
import { readStoredHourlyRate } from '../lib/contractLineServiceConfigPolicy';
import { requireTenantId, tenantDb } from '@alga-psa/db';
import type { IContractLineServiceHourlyConfig, IUserTypeRate } from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';

export default class ContractLineServiceHourlyConfig {
  private knex: Knex | Knex.Transaction;
  private tenant?: string;

  constructor(knex: Knex | Knex.Transaction) {
    this.knex = knex;
  }

  private table(table: string, tenant: string): Knex.QueryBuilder {
    return tenantDb(this.knex, tenant).table(table);
  }

  /**
   * Get tenant context
   */
  private async getTenant(): Promise<string> {
    if (!this.tenant) {
      this.tenant = await requireTenantId(this.knex);
    }
    return this.tenant;
  }

  /**
   * Get an hourly configuration by config ID
   */
  async getByConfigId(configId: string): Promise<IContractLineServiceHourlyConfig | null> {
    const tenant = await this.getTenant();
    
    const config = await this.table('contract_line_service_hourly_configs', tenant) // Corrected table name (plural)
      .where({
        config_id: configId
      })
      .first();
    
    return config ? { ...config, hourly_rate: readStoredHourlyRate(config.hourly_rate, config.hourly_rate_explicit_zero) } : null;
  }

  /**
   * Create a new hourly configuration
   */
  async create(data: Omit<IContractLineServiceHourlyConfig, 'created_at' | 'updated_at' | 'tenant'>): Promise<boolean> {
    const tenant = await this.getTenant();
    
    const now = new Date();
    
    await this.table('contract_line_service_hourly_configs', tenant).insert({ // Corrected table name (plural)
      config_id: data.config_id,
      hourly_rate: data.hourly_rate,
      hourly_rate_explicit_zero: data.hourly_rate === 0,
      minimum_billable_time: data.minimum_billable_time,
      round_up_to_nearest: data.round_up_to_nearest,
      // Removed contract line-wide fields that are now in contract_lines table:
      // enable_overtime: data.enable_overtime,
      // overtime_rate: data.overtime_rate,
      // overtime_threshold: data.overtime_threshold,
      // enable_after_hours_rate: data.enable_after_hours_rate,
      // after_hours_multiplier: data.after_hours_multiplier,
      tenant,
      created_at: now,
      updated_at: now
    });
    
    return true;
  }

  /**
   * Update an existing hourly configuration
   */
  async update(configId: string, data: Partial<IContractLineServiceHourlyConfig>): Promise<boolean> {
    const tenant = await this.getTenant();
    
    const updateData = {
      ...data,
      ...(data.hourly_rate === undefined ? {} : { hourly_rate_explicit_zero: data.hourly_rate === 0 }),
      updated_at: new Date()
    };
    
    // Remove config_id from update data if present
    if ('config_id' in updateData) {
      delete updateData.config_id;
    }
    
    // Remove tenant from update data if present
    if ('tenant' in updateData) {
      delete updateData.tenant;
    }
    
    const result = await this.table('contract_line_service_hourly_configs', tenant) // Corrected table name (plural)
      .where({
        config_id: configId
      })
      .update(updateData);
    
    return result > 0;
  }

  /**
   * Delete an hourly configuration
   */
  async delete(configId: string): Promise<boolean> {
    const tenant = await this.getTenant();
    
    const result = await this.table('contract_line_service_hourly_configs', tenant) // Corrected table name (plural)
      .where({
        config_id: configId
      })
      .delete();
    
    return result > 0;
  }

  /**
   * Get user type rates for an hourly configuration
   */
  async getUserTypeRates(configId: string): Promise<IUserTypeRate[]> {
    const tenant = await this.getTenant();
    
    const rates = await this.table('user_type_rates', tenant)
      .where({
        config_id: configId
      })
      .select('*');
    
    return rates;
  }

  /**
   * Add a user type rate to an hourly configuration
   */
  async addUserTypeRate(data: Omit<IUserTypeRate, 'rate_id' | 'created_at' | 'updated_at' | 'tenant'>): Promise<string> {
    const tenant = await this.getTenant();
    
    const rateId = uuidv4();
    const now = new Date();
    
    await this.table('user_type_rates', tenant).insert({
      rate_id: rateId,
      config_id: data.config_id,
      user_type: data.user_type,
      rate: data.rate,
      tenant,
      created_at: now,
      updated_at: now
    });
    
    return rateId;
  }

  /**
   * Update a user type rate
   */
  async updateUserTypeRate(rateId: string, data: Partial<IUserTypeRate>): Promise<boolean> {
    const tenant = await this.getTenant();
    
    const updateData = {
      ...data,
      updated_at: new Date()
    };
    
    // Remove rate_id from update data if present
    if ('rate_id' in updateData) {
      delete updateData.rate_id;
    }
    
    // Remove tenant from update data if present
    if ('tenant' in updateData) {
      delete updateData.tenant;
    }
    
    const result = await this.table('user_type_rates', tenant)
      .where({
        rate_id: rateId
      })
      .update(updateData);
    
    return result > 0;
  }

  /**
   * Delete all user type rates for a specific hourly configuration ID
   */
  async deleteUserTypeRatesByConfigId(configId: string): Promise<number> {
    const tenant = await this.getTenant();

    const result = await this.table('user_type_rates', tenant)
      .where({
        config_id: configId
      })
      .delete();

    return result; // Return the number of deleted rows
  }

  /**
   * Add multiple user type rates to an hourly configuration
   */
  async addUserTypeRates(rates: Omit<IUserTypeRate, 'rate_id' | 'created_at' | 'updated_at' | 'tenant'>[]): Promise<string[]> {
    const tenant = await this.getTenant();

    if (!rates || rates.length === 0) {
      return [];
    }

    const now = new Date();
    const ratesToInsert = rates.map(rate => ({
      rate_id: uuidv4(), // Generate UUID for each rate
      config_id: rate.config_id,
      user_type: rate.user_type,
      rate: rate.rate,
      tenant, // Ensure tenant is set from the model instance
      created_at: now,
      updated_at: now
    }));

    const inserted = await this.table('user_type_rates', tenant)
      .insert(ratesToInsert)
      .returning('rate_id'); // Return the generated rate_ids

    // Ensure the returned value matches the expected string[] type
    return inserted.map(item => item.rate_id);
  }

  /**
   * Delete a user type rate
   */
  async deleteUserTypeRate(rateId: string): Promise<boolean> {
    const tenant = await this.getTenant();
    
    const result = await this.table('user_type_rates', tenant)
      .where({
        rate_id: rateId
      })
      .delete();
    
    return result > 0;
  }
}
