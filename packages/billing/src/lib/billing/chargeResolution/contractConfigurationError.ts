/** An actionable configuration failure shared by invoice generation and simulation. */
export class ContractConfigurationError extends Error {}

export function unsupportedServiceConfigurationMessage(
  lineName: string,
  serviceName: string,
  configurationType: string | null,
): string {
  return `Service "${serviceName}" on contract line "${lineName}" has unsupported configuration type ${configurationType ? `"${configurationType}"` : "(missing)"}. ` +
    "Open the contract line to repair the service configuration. If the stored settings are ambiguous, correct the service's billing setup explicitly before retrying.";
}


export function missingHourlyRateMessage(lineName: string, serviceName: string, currencyCode: string): string {
  return `Service "${serviceName}" on contract line "${lineName}" has no ${currencyCode} hourly rate. Add a catalog or service rate before retrying.`;
}
