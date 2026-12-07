import { configure } from 'vitest/config';

export default configure({
  test: {
    testPath: 'test',
    testEnvironment: 'node',
    testTimeout: 30000,
    testMatch: ['**/*.test.js'],
    testFramework: 'vitest',
  },
  coverage: {
    enabled: true,
    reporter: 'text',
    reportDir: 'coverage',
  },
});
