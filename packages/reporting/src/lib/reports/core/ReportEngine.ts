// Core ReportEngine for executing report definitions

import { createTenantKnex, getTenantTableScope, parseTableExpression, tenantDb, withTransaction } from '@alga-psa/db';
import { LOCALE_CONFIG } from '@alga-psa/core/i18n/config';
import {
  ReportDefinition, 
  ReportResult, 
  ReportParameters, 
  MetricDefinition,
  FormattingOptions,
  FormattedMetricValue,
  ReportExecutionError,
  ReportExecutionOptions,
  ReportClientScopeRefusedError
} from './types';
import { planQueryNarrowing, resolveReportClientScope, ClientScopeRefusedError, type QueryNarrowingPlan, type ReportClientScope } from '../clientScope';
import { QueryBuilder } from '../builders/QueryBuilder';
import { formatCurrencyWithSymbol } from '@alga-psa/core/formatters';

export class ReportEngine {
  
  /**
   * Execute a report definition and return results
   */
  static async execute(
    definition: ReportDefinition,
    parameters: ReportParameters = {},
    options: ReportExecutionOptions = {},
    tenantId?: string
  ): Promise<ReportResult> {
    const startTime = Date.now();
    
    try {
      // TODO: Add permission validation when implemented
      // await this.validateReportAccess(definition.id);
      
      // TODO: Add cache checking when implemented
      // if (!options.skipCache && definition.caching) {
      //   const cached = await ReportCache.get(definition, parameters);
      //   if (cached) {
      //     return cached;
      //   }
      // }
      
      // Get database connection with tenant context
      const { knex, tenant } = await createTenantKnex(tenantId);
      if (!tenant) {
        throw new ReportExecutionError(
          'Tenant context is required for report execution',
          definition.id
        );
      }
      
      // Add tenant and calculated parameters
      const enrichedParameters = this.enrichParameters(parameters, tenant);
      // Prefer the locale resolved by the caller (user -> client -> tenant
      // hierarchy). Fall back to the system default locale rather than a
      // hardcoded US English when no locale is supplied.
      const locale = options.locale ?? LOCALE_CONFIG.defaultLocale;
      
      // Execute report within transaction
      const result = await withTransaction(knex, async (trx) => {
        // Client scope first: a report that cannot be narrowed for a narrowed subject must not run at all.
        // A subject nothing narrows costs one cached probe and takes the unchanged path below.
        const narrowing = await this.planClientNarrowing(trx, tenant, definition, options);

        // Resolve the tenant's configured default currency once. Currency metrics whose
        // definition does not pin a specific currency are formatted in this currency
        // instead of a hardcoded 'USD'. Defensive: a lookup failure must not fail the report.
        let defaultCurrency = 'USD';
        try {
          const billingSettings = await tenantDb(trx, tenant).table('default_billing_settings')
            .select('default_currency_code')
            .first();
          if (billingSettings?.default_currency_code) {
            defaultCurrency = billingSettings.default_currency_code;
          }
        } catch (error) {
          console.error('Failed to resolve tenant default currency for report; using USD:', error);
        }

        const metrics: Record<string, any> = {};

        // Execute each metric calculation
        for (const metric of definition.metrics) {
          try {
            const value = await this.executeMetric(trx, metric, enrichedParameters, narrowing?.scope, narrowing?.plans.get(metric.id));
            metrics[metric.id] = this.formatMetricValue(value, metric.formatting, locale, defaultCurrency);
          } catch (error) {
            console.error(`Error executing metric ${metric.id}:`, error);
            // Continue with other metrics, setting this one to null
            metrics[metric.id] = null;
          }
        }
        
        const executionTime = Date.now() - startTime;
        
        return {
          reportId: definition.id,
          reportName: definition.name,
          executedAt: new Date().toISOString(),
          parameters: enrichedParameters,
          metrics,
          metadata: {
            version: definition.version,
            category: definition.category,
            executionTime,
            cacheHit: false,
            rowCount: undefined // Could be calculated if needed
          }
        } as ReportResult;
      });
      
      // TODO: Cache the result when caching is implemented
      // if (definition.caching) {
      //   await ReportCache.set(definition, parameters, result);
      // }
      
      return result;
      
    } catch (error) {
      if (error instanceof ReportClientScopeRefusedError) {
        // A refusal is an answer, not a failure: keep it typed for the action boundary.
        throw error;
      }
      const executionTime = Date.now() - startTime;
      console.error(`Report execution failed for ${definition.id} after ${executionTime}ms:`, error);
      
      throw new ReportExecutionError(
        `Failed to execute report ${definition.id}: ${error instanceof Error ? error.message : 'Unknown error'}`,
        definition.id,
        undefined,
        error instanceof Error ? error : undefined
      );
    }
  }
  
  /**
   * Resolve the subject's client scope and plan every metric's narrowing up front.
   * Returns null when nothing narrows the subject. Throws `ReportClientScopeRefusedError` when any metric cannot be narrowed.
   */
  private static async planClientNarrowing(
    trx: any,
    tenant: string,
    definition: ReportDefinition,
    options: ReportExecutionOptions
  ): Promise<{ scope: ReportClientScope; plans: Map<string, QueryNarrowingPlan> } | null> {
    if (!options.scopeSubject) return null;
    const plans = new Map<string, QueryNarrowingPlan>();
    let scope: ReportClientScope;
    try {
      scope = await resolveReportClientScope(trx, { tenant, user: options.scopeSubject, dataResources: definition.dataResources });
    } catch (error) {
      if (error instanceof ClientScopeRefusedError) {
        throw new ReportClientScopeRefusedError({ ...error.refusal, reportId: definition.id });
      }
      throw error;
    }

    for (const metric of definition.metrics) {
      const query = metric.query;
      const tableNames = query.table === 'raw_sql'
        ? [...(query.fields?.join(' ').matchAll(/\{\{tenant_table:(\w+)/g) ?? [])].map((match) => match[1])
        : [query.table, ...(query.joins ?? []).map((join) => join.table)].map((table) => parseTableExpression(table).tableName);
      const missing = tableNames.find((table) =>
        !Object.hasOwn(definition.dataResources ?? {}, table) || !getTenantTableScope(table),
      );
      if (!definition.dataResources || missing) {
        throw new ReportClientScopeRefusedError({
          code: 'undeclared_table',
          table: missing ?? query.table,
          reportId: definition.id,
          metricId: metric.id,
          reason: 'The report must declare the resources read by every metric',
        });
      }
      if (!scope.narrowed) continue;
      const plan = planQueryNarrowing(query);
      if (plan.ok === false) {
        throw new ReportClientScopeRefusedError({ ...plan.refusal, reportId: definition.id, metricId: metric.id });
      }
      const ownedJoins = (query.joins ?? [])
        .filter((join) => join.type === 'left')
        .map((join) => parseTableExpression(join.table))
        .filter(({ tableName }) => definition.dataResources[tableName].length > 0);
      plans.set(metric.id, {
        anchors: [...plan.value.anchors, ...ownedJoins.map(({ tableName, rootAlias }) => ({
          table: tableName, alias: rootAlias, nullable: true,
        }))],
      });
      // Compile every predicate up front so a refused metric prevents all data queries.
      try {
        scope.narrowAnchors(trx.queryBuilder(), plans.get(metric.id)!.anchors);
      } catch (error) {
        if (error instanceof ClientScopeRefusedError) {
          throw new ReportClientScopeRefusedError({ ...error.refusal, reportId: definition.id, metricId: metric.id });
        }
        throw error;
      }
    }
    if (!scope.narrowed) return null;
    return { scope, plans };
  }

  /**
   * Execute a single metric calculation
   */
  private static async executeMetric(
    trx: any,
    metric: MetricDefinition,
    parameters: ReportParameters,
    clientScope?: ReportClientScope,
    plan?: QueryNarrowingPlan
  ): Promise<any> {
    
    try {
      // Validate query definition
      QueryBuilder.validateQueryDefinition(metric.query);
      
      // Build and execute the query
      const query = QueryBuilder.build(trx, metric.query, parameters);
      // Narrowed subjects only: the predicate joins the WHERE before any aggregation runs.
      if (clientScope && plan) clientScope.narrowAnchors(query, plan.anchors);
      const rawResult = await query;
      // raw_sql queries resolve to the pg driver's Result object rather than a rows array
      const result = Array.isArray(rawResult) ? rawResult : ((rawResult as { rows?: any[] })?.rows ?? []);
      
      // Handle different result types
      if (metric.query.aggregation) {
        // For aggregation queries, return the aggregated value
        return result[0]?.[metric.query.aggregation] || 0;
      } else if (result && result.length > 0) {
        // For non-aggregation queries, return the result array or first result
        return metric.query.limit === 1 ? result[0] : result;
      } else {
        // No results
        return metric.query.aggregation ? 0 : [];
      }
      
    } catch (error) {
      throw new ReportExecutionError(
        `Failed to execute metric ${metric.id}: ${error instanceof Error ? error.message : 'Unknown error'}`,
        undefined,
        metric.id,
        error instanceof Error ? error : undefined
      );
    }
  }
  
  /**
   * Format a metric value according to its formatting options
   */
  private static formatMetricValue(value: any, formatting: FormattingOptions | undefined, locale: string, defaultCurrency: string = 'USD'): any {
    if (!formatting || value === null || value === undefined) {
      return value;
    }

    try {
      switch (formatting.type) {
        case 'currency':
          return {
            raw: value,
            formatted: this.formatCurrency(value, formatting, locale, defaultCurrency),
            type: 'currency'
          } as FormattedMetricValue;
        
        case 'number':
          return {
            raw: value,
            formatted: this.formatNumber(value, formatting, locale),
            type: 'number'
          } as FormattedMetricValue;
        
        case 'percentage':
          return {
            raw: value,
            formatted: this.formatPercentage(value, formatting, locale),
            type: 'percentage'
          } as FormattedMetricValue;
        
        case 'duration':
          return {
            raw: value,
            formatted: this.formatDuration(value, formatting),
            type: 'duration'
          } as FormattedMetricValue;
        
        case 'date':
          return {
            raw: value,
            formatted: this.formatDate(value, formatting, locale),
            type: 'date'
          } as FormattedMetricValue;
        
        default:
          return value;
      }
    } catch (error) {
      console.error(`Error formatting value ${value} with options:`, formatting, error);
      return value; // Return raw value if formatting fails
    }
  }
  
  /**
   * Format a value as currency
   */
  private static formatCurrency(value: number, formatting: FormattingOptions, locale: string, defaultCurrency: string = 'USD'): string {
    const amount = formatting.divisor ? value / formatting.divisor : value;
    // A metric definition may pin a specific currency (formatting.currency); otherwise
    // use the tenant's configured default currency (default_billing_settings, resolved in
    // execute()), falling back to 'USD' only when neither is available.
    return formatCurrencyWithSymbol(amount, locale, formatting.currency || defaultCurrency || 'USD', {
      minimumFractionDigits: formatting.decimals ?? 2,
      maximumFractionDigits: formatting.decimals ?? 2
    });
  }
  
  /**
   * Format a value as a number
   */
  private static formatNumber(value: number, formatting: FormattingOptions, locale: string): string {
    return new Intl.NumberFormat(locale, {
      minimumFractionDigits: formatting.decimals || 0,
      maximumFractionDigits: formatting.decimals || 0
    }).format(value);
  }
  
  /**
   * Format a value as a percentage
   */
  private static formatPercentage(value: number, formatting: FormattingOptions, locale: string): string {
    return new Intl.NumberFormat(locale, {
      style: 'percent',
      minimumFractionDigits: formatting.decimals || 1,
      maximumFractionDigits: formatting.decimals || 1
    }).format(value);
  }
  
  /**
   * Format a duration value
   */
  private static formatDuration(minutes: number, formatting: FormattingOptions): string {
    if (formatting.unit === 'hours') {
      const hours = minutes / 60;
      return `${hours.toFixed(formatting.decimals || 1)} hours`;
    } else if (formatting.unit === 'days') {
      const days = minutes / (60 * 24);
      return `${days.toFixed(formatting.decimals || 1)} days`;
    }
    return `${minutes} minutes`;
  }
  
  /**
   * Format a date value
   */
  private static formatDate(value: string | Date, formatting: FormattingOptions, locale: string): string {
    const date = typeof value === 'string' ? new Date(value) : value;
    
    if (formatting.dateFormat) {
      // For now, use toLocaleString with basic options
      // Could be enhanced with a proper date formatting library
      return date.toLocaleString(locale);
    }
    
    return date.toLocaleDateString(locale);
  }
  
  /**
   * Enrich parameters with tenant and calculated values
   */
  private static enrichParameters(parameters: ReportParameters, tenant: string): ReportParameters {
    return {
      ...parameters,
      tenant,
      start_of_month: this.getStartOfMonth(),
      end_of_month: this.getEndOfMonth(),
      start_of_year: this.getStartOfYear(),
      end_of_year: this.getEndOfYear(),
      current_date: new Date().toISOString()
    };
  }
  
  /**
   * Get start of current month
   */
  private static getStartOfMonth(): string {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  }
  
  /**
   * Get end of current month (start of next month)
   */
  private static getEndOfMonth(): string {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString();
  }
  
  /**
   * Get start of current year
   */
  private static getStartOfYear(): string {
    const now = new Date();
    return new Date(now.getFullYear(), 0, 1).toISOString();
  }
  
  /**
   * Get end of current year (start of next year)
   */
  private static getEndOfYear(): string {
    const now = new Date();
    return new Date(now.getFullYear() + 1, 0, 1).toISOString();
  }
}
