import { defineConfig, devices } from '@playwright/test'

const port = Number(process.env.E2E_TOPIC_TABS_PORT ?? 14250)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid topic tab fixture port')
const origin = `http://127.0.0.1:${port}`
export default defineConfig({
  testDir: 'e2e', testMatch: 'topic-tabs.fixture.ts', workers: 1,
  timeout: 60_000, expect: { timeout: 15_000 },
  use: { baseURL: origin, serviceWorkers: 'block' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    ...(process.env.PW_ALL_BROWSERS === '1' ? [
      { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
      { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    ] : []),
  ],
  webServer: {
    command: `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${port} --strictPort`,
    url: origin, reuseExistingServer: false,
    env: { VITE_EXPERIMENTAL_GROUP_TOPICS: 'true', CHAT_SERVER_URL: 'http://127.0.0.1:1' },
  },
})
