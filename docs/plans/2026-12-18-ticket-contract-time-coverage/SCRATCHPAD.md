# Implementation notes

- The ticket Time & billing tile used `contractName` for both the Contract row and the coverage label. The rollup now supplies `hasTimeCoverage` independently of the display name.
- `shared/billingClients/hourBlockService.ts` checks effective hourly assignments, positive current bucket balances (including fixed-line buckets), and available hour blocks. It does not allocate or restore time.
- [Draft #4883](https://github.com/Nine-Minds/alga-psa/pull/4883) contains the implementation. The targeted Bento authorization and tile suites passed (16 tests). The DB-backed regression is present but was not run locally; manual light/dark verification is not recorded.
