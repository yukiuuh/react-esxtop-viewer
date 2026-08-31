import { defineConfig } from "@playwright/test";

const port = 4173;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./tests",
  outputDir: "./artifacts/playwright",
  fullyParallel: false,
  forbidOnly: Boolean(process.env["CI"]),
  retries: process.env["CI"] ? 1 : 0,
  workers: 1,
  timeout: 10 * 60 * 1000,
  expect: {
    timeout: 30 * 1000,
  },
  reporter: [["list"]],
  use: {
    acceptDownloads: true,
    baseURL,
    headless: true,
    launchOptions: {
      args: ["--enable-precise-memory-info"],
    },
    trace: "retain-on-failure",
  },
  webServer: {
    command: `corepack yarn build && corepack yarn preview --host 0.0.0.0 --port ${port} --strictPort`,
    env: {
      ...process.env,
      VITE_ESXTOP_PERF: "1",
    },
    reuseExistingServer: false,
    timeout: 2 * 60 * 1000,
    url: baseURL,
  },
});
