export { listConnectors } from './framework';
export type { AmpConnector, AmpConnectorDescriptor } from './framework';
export { AmpConnectorValidationError } from './validationError';

export { connectwisePsaCsvConnector, connectwisePsaCsvDescriptor } from './connectwise/index';
export { mspManagerODataConnector, mspManagerODataDescriptor } from './mspmanager/index';
export { MspManagerMissingFeedsError } from './mspmanager/read';
export {
  snipeItConnector,
  snipeItDescriptor,
  SnipeItMissingFeedsError,
  SnipeItPullError,
  SNIPEIT_PULL_FEEDS,
  SNIPEIT_DEFAULT_PAGE_SIZE,
  normalizeSnipeItApiBaseUrl,
  pullSnipeItFeeds,
  produceSnipeItAmpFromDataset,
  pullAndProduceSnipeItAmp,
} from './snipeit/index';
export type {
  SnipeItActivityRow,
  SnipeItCategory,
  SnipeItCompany,
  SnipeItFeedDataset,
  SnipeItFeedName,
  SnipeItHardware,
  SnipeItLocation,
  SnipeItManufacturer,
  SnipeItModel,
  SnipeItProduceOptions,
  SnipeItPullFeedSummary,
  SnipeItPullOptions,
  SnipeItPullResult,
  SnipeItStatusLabel,
  SnipeItSupplier,
  SnipeItUser,
} from './snipeit/index';

export { convertSpreadsheets, convertSpreadsheetsToAmp } from './csv/index';
export { writeAlgaExport } from './algaExport';
export type {
  CsvConvertConfig,
  CsvConvertFileEntry,
  CsvConversionResult,
  CsvConversionDiagnostic,
} from './csv/index';
