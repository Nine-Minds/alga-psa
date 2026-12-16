import {mergeConfig} from 'vitest/config'; import base from './vitest.config'; export default mergeConfig(base,{test:{include:['tests/round1ReviewDispatch.probe.test.tsx']}});
