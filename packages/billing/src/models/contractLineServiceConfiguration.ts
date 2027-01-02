import { Knex } from 'knex';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/auth/getCurrentUser';
import type {
  ContractLineServiceConfigurationMutableValues,
  IContractLineServiceConfiguration,
} from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';
import { registerUpdatableColumns } from './allowlistedUpdate';

const configurationUpdateValues = registerUpdatableColumns<IContractLineServiceConfiguration>()([
  'custom_rate',
  'quantity',
]);

export default class ContractLineServiceConfiguration {
  private knex: Knex;
  private tenant: string;

  constructor(knex?: Knex, tenant?: string) {
    this.knex = knex as Knex;
    this.tenant = tenant as string;
  }

  private table(table: string): Knex.QueryBuilder {
    return tenantDb(this.knex, this.tenant).table(table);
  }

  /**
   * Initialize knex connection if not provided in constructor
   */
  private async initKnex() {
    if (!this.knex) {
      const currentUser = await getCurrentUser();
      if (!currentUser) {
        throw new Error('User not authenticated');
      }
      const { knex, tenant } = await createTenantKnex(currentUser.tenant);
      if (!tenant) {
        throw new Error("tenant context not found");
      }
      this.knex = knex;
      this.tenant = tenant;
    }
  }

  /**
   * Get a contract line service configuration by ID
   */
  async getById(configId: string): Promise<IContractLineServiceConfiguration | null> {
    await this.initKnex();
    
    const config = await this.table('contract_line_service_configuration')
      .where({
        config_id: configId
      })
      .first();
    
    return config || null;
  }

  /**
   * Get all configurations for a contract line
   */
  async getByContractLineId(contractLineId: string): Promise<IContractLineServiceConfiguration[]> {
    await this.initKnex();

    const configs = await this.table('contract_line_service_configuration')
      .where({
        contract_line_id: contractLineId
      })
      .select('*');

    return configs;
  }

  /**
   * Get configuration for a specific service within a contract line
   */
  async getByContractLineIdAndServiceId(contractLineId: string, serviceId: string): Promise<IContractLineServiceConfiguration | null> {
    await this.initKnex();

    const config = await this.table('contract_line_service_configuration')
      .where({
        contract_line_id: contractLineId,
        service_id: serviceId
      })
      .first();

    return config || null;
  }

  /**
   * Create a new contract line service configuration
   */
  async create(data: Omit<IContractLineServiceConfiguration, 'config_id' | 'created_at' | 'updated_at'>): Promise<string> {
    await this.initKnex();
    
    const configId = uuidv4();
    const now = new Date();
    
    await this.table('contract_line_service_configuration').insert({
      config_id: configId,
      contract_line_id: data.contract_line_id,
      service_id: data.service_id,
      configuration_type: data.configuration_type,
      ...(data.usage_pool_only ? { usage_pool_only: true } : {}),
      custom_rate: data.custom_rate,
      quantity: data.quantity,
      tenant: this.tenant,
      created_at: now,
      updated_at: now
    });
    
    return configId;
  }

  /**
   * Update an existing contract line service configuration
   */
  async update(configId: string, data: ContractLineServiceConfigurationMutableValues): Promise<boolean> {
    await this.initKnex();
    
    const updateData = {
      ...configurationUpdateValues(data),
      updated_at: new Date()
    };
    
    const result = await this.table('contract_line_service_configuration')
      .where({
        config_id: configId
      })
      .update(updateData);
    
    return result > 0;
  }

  /** Called by explicit Usage creation after writing the authored pricing in the same transaction. */
  async promotePoolOnlyUsage(configId: string): Promise<void> {
    await this.initKnex();
    await this.table('contract_line_service_configuration')
      .where({ config_id: configId, configuration_type: 'Usage', usage_pool_only: true })
      .update({ usage_pool_only: false, updated_at: new Date() });
  }

  /** Dedicated identity mutation for the authorized rebind service operation. */
  async rebindIdentity(configId: string, contractLineId: string, serviceId: string): Promise<boolean> {
    await this.initKnex();
    const result = await this.table('contract_line_service_configuration')
      .where({ config_id: configId })
      .update({ contract_line_id: contractLineId, service_id: serviceId, updated_at: new Date() });
    return result > 0;
  }

  /**
   * Delete a contract line service configuration
   */
  async delete(configId: string): Promise<boolean> {
    await this.initKnex();
    
    // Refuse to erase issued-invoice provenance. The previous implementation
    // silently set invoice_charge_details.config_id = NULL and then deleted the
    // configuration, which broke the link between a persisted charge and the
    // item that produced it. Items with billing history are stopped by
    // scheduling a zero quantity, not by deletion.
    return await this.knex.transaction(async (trx) => {
      const billedDetail = await tenantDb(trx, this.tenant).table('invoice_charge_details')
        .where({
          config_id: configId
        })
        .first('item_detail_id');
      if (billedDetail) {
        throw new Error(
          'This item appears on an issued invoice. Removing it would erase billing history; stop it by scheduling a zero quantity instead.',
        );
      }

      // Then delete the configuration
      const result = await tenantDb(trx, this.tenant).table('contract_line_service_configuration')
        .where({
          config_id: configId
        })
        .delete();
      
      return result > 0;
    });
  }
}
