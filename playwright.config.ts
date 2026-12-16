import { defineConfig } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isolated } from "./tests/isolation";
if (existsSync(".env.local")) process.loadEnvFile(".env.local");
const url = isolated(process.env.TEST_DATABASE_URL!);
if (new URL(url).port !== process.env.RESOLVE_DB_PORT)
  throw Error("Expected Docker PostgreSQL");
const fixture = (process.env.BROWSER_FIXTURE ??= randomUUID());
const origin = "http://127.0.0.1:3189";
const live = process.env.RESOLVE_LIVE === "1";
if (live && !process.env.GOOGLE_GENERATIVE_AI_API_KEY)
  throw Error("Live tests require a Gemini key");
export default defineConfig({
  testDir: "tests",
  testMatch: "**/*.spec.ts",
  workers: 1,
  timeout: 75000,
  use: {
    baseURL: origin,
    channel: process.env.CHROME_CHANNEL,
    viewport: { width: 1440, height: 960 },
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "npm run start -- -H 127.0.0.1 -p 3189",
    url: origin,
    env: {
      DATABASE_URL: url,
      APP_ORIGIN: origin,
      DEMO_FIXTURE: fixture,
      SESSION_SECRET: randomUUID(),
      GOOGLE_GENERATIVE_AI_API_KEY: live
        ? process.env.GOOGLE_GENERATIVE_AI_API_KEY!
        : "",
      MODEL_REQUESTS_PER_MINUTE: "12",
    },
  },
});
