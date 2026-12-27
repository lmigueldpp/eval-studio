import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 2 : 0,
  use: {
    baseURL: 'http://127.0.0.1:3100',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    viewport: { width: 1440, height: 900 },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command:
      "rm -f /tmp/eval-studio-e2e.db /tmp/eval-studio-e2e.db-wal /tmp/eval-studio-e2e.db-shm && NODE_OPTIONS='' EVAL_STUDIO_DB_PATH=/tmp/eval-studio-e2e.db npx next start -H 127.0.0.1 -p 3100",
    url: 'http://127.0.0.1:3100',
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
