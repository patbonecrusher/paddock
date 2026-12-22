import { defineConfig, devices } from "@playwright/test";
import { PORT } from "./tests/ui/port.ts";

// The terminals are drawn with WebGL in the app. Here that means software
// rendering, several times slower, for tests that look at where things are and
// not at pixels: so it is off, and the terminals use the fallback the app has
// for when WebGL is missing. PADDOCK_UI_TEST_WEBGL=1 turns it back on.
const WEBGL = !!process.env.PADDOCK_UI_TEST_WEBGL;

const vite = "npx vite --config tests/ui/vite.config.ts";

export default defineConfig({
  testDir: "tests/ui",
  testMatch: "*.spec.ts",
  outputDir: "tests/ui/results",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // The hosted runners are small, and nothing else runs on them meanwhile.
  workers: process.env.CI ? "100%" : undefined,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    // Never a window on screen: these run beside whatever else is open.
    headless: true,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1200, height: 800 },
        launchOptions: { args: WEBGL ? [] : ["--disable-webgl", "--disable-webgl2"] },
      },
    },
  ],
  webServer: {
    command: `${vite} build && ${vite} preview`,
    url: `http://127.0.0.1:${PORT}/index.html`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
