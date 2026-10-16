import { defineConfig } from 'vitest/config';

/**
 * Tests run against TEST_DATABASE_URL (a separate database; it is wiped between tests).
 * Example: TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/cimes_test
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/globalSetup.ts'],
    setupFiles: ['tests/setupEnv.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
