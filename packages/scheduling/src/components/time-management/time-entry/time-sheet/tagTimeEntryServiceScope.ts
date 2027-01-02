import type { TimeEntryServiceScopeFlags } from '../../../../lib/timeEntryServiceScope';
import type { Service } from './types';

export function tagTimeEntryServiceScope(services: Service[], scope?: TimeEntryServiceScopeFlags): Service[] {
  if (!scope || scope.coversAllLabor) return services;

  const inScope = new Set(scope.inScopeServiceIds);
  const coveredCount = services.filter((service) => inScope.has(service.id)).length;
  if (coveredCount === 0 || coveredCount === services.length) return services;

  return services.map((service) => ({ ...service, outOfScope: !inScope.has(service.id) }));
}
