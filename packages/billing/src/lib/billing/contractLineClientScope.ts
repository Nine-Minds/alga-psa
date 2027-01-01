/**
 * Re-export of the shared contract client-scope gate. The implementation lives
 * in `shared/billingClients/contractClientScope.ts`, beside the client-calendar
 * read it guards, so the clients package gates that read with the same check.
 */
export {
  assertContractClientScope,
  assertContractConfigurationClientScope,
  assertContractLineClientScope,
} from '@alga-psa/shared/billingClients/contractClientScope';
