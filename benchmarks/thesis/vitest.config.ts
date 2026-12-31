import base from '../../vitest.config.js';
import { defineConfig } from 'vitest/config';
export default defineConfig({ ...base, test: { ...base.test, include: ['benchmarks/thesis/**/*.test.ts'] } });
