import { defineConfig } from 'vitest/config';
import path from 'node:path';

const r = (p: string) => path.resolve(__dirname, p);

export default defineConfig({
  resolve: {
    alias: {
      '@harness/protocol': r('packages/protocol/src/index.ts'),
      '@harness/kernel': r('packages/kernel/src/index.ts'),
      '@harness/provider': r('packages/provider/src/index.ts'),
      '@harness/sandbox': r('packages/sandbox/src/index.ts'),
      '@harness/bootstrap': r('packages/bootstrap/src/index.ts'),
      '@harness/dag': r('packages/dag/src/index.ts'),
      '@harness/wiki': r('packages/wiki/src/index.ts'),
      '@harness/eval': r('packages/eval/src/index.ts'),
      '@harness/sync': r('packages/sync/src/index.ts'),
      '@harness/runtime': r('packages/runtime/src/index.ts'),
      '@harness/code-intel': r('packages/code-intel/src/index.ts'),
      '@harness/agents': r('packages/agents/src/index.ts'),
      '@harness/a2a': r('packages/a2a/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: [
      'packages/*/tests/**/*.test.ts',
      'apps/*/tests/**/*.test.ts',
    ],
    testTimeout: 30000,
  },
});
