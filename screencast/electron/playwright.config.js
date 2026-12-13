const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: 'tests/e2e',
  workers: 1, // one app at a time: it holds a single-instance lock and records the screen
  timeout: 60_000,
  reporter: 'list',
  projects: [
    { name: 'e2e', testIgnore: /sync\.spec\.js/ },
    { name: 'sync', testMatch: /sync\.spec\.js/ }, // slower A/V check, run on its own
  ],
});
