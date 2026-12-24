/**
 * Browser tests, run with `npm run test:browser`. Kept out of `npm test`,
 * because they need a browser and take real time to play alerts.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/browser/**/*.browser.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
