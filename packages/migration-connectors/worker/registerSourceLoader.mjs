/**
 * `--import` target that installs the extensionless resolve hook in whichever
 * thread it is passed to.
 *
 * A worker thread does not inherit its parent's module customization hooks, so
 * the conversion thread is started with `execArgv: ['--import', <this file>]`
 * and registers them for itself before its entry module imports a connector.
 */
import { register } from 'node:module';

register('./extensionlessResolve.mjs', import.meta.url);
