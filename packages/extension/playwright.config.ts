import { defineConfig } from "@playwright/test";
import { existsSync } from "node:fs";

// Credentials for the live suite: point DN_ENV_FILE at a dotenv file (never
// printed). Without it the credentialed tests skip with a reason.
if (process.env.DN_ENV_FILE && existsSync(process.env.DN_ENV_FILE)) process.loadEnvFile(process.env.DN_ENV_FILE);

export default defineConfig({
  testDir: "../../test/extension",
  testMatch: /.*\.e2e\.ts$/,
  workers: 1,
  fullyParallel: false,
  timeout: 10 * 60_000,
  expect: { timeout: 30_000 },
  reporter: [["list"]],
  // No traces / videos / failure screenshots: pages may hold secrets.
  use: { trace: "off", video: "off", screenshot: "off" },
});
