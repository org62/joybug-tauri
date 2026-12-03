// WebdriverIO configuration: the E2E suite against the app's real webview on
// every OS, through tauri-driver (WebKitWebDriver on Linux, msedgedriver /
// WebView2 on Windows). One app process for the whole run; Mocha; the Playwright-
// shaped `test`/`expect`/`Page` of e2e/helpers.
//
//   npm run test:e2e                      # whole suite (xvfb-run -a … on a headless host)
//   npx wdio run e2e/wdio.conf.ts --spec e2e/tests/stepping.spec.ts
//   JOYBUG_E2E_RELEASE=1 npm run test:e2e # the built binary (CI)

import path from "path";
import { page } from "./helpers/pw";
import { fileURLToPath } from "url";
import { APP_ENV, TAURI_BINARY, finishRun, prepareRun, waitForAppMount } from "./helpers/app";
import { IS_WINDOWS } from "./helpers/launch-commands";
import { QuietTauriWorkerService, TauriLaunchService } from "./helpers/tauri-service";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// The app's environment, inherited by tauri-driver → native driver → app.
// Set at module level: this file is evaluated in the launcher and in every
// worker, and the service spawns the driver from the worker.
Object.assign(process.env, APP_ENV);

/**
 * Specs that are Windows-only by nature (PE reader/viewer, WOW64, drag-drop of
 * system PEs, PDB persistence, the ntdll-types spec). Everything else runs on
 * both OSes; a spec that is Linux-only by nature (`signals`, `linux-platform`)
 * skips itself on Windows.
 */
const WINDOWS_ONLY_SPECS = [
  "drag-drop.spec.ts",
  "overlapping-instructions.spec.ts",
  "pe-anchor-labels.spec.ts",
  "pe-reader.spec.ts",
  "pe-static-analysis.spec.ts",
  "pe-viewer-session.spec.ts",
  "wow64.spec.ts",
];

const TAURI_SERVICE_OPTIONS = {
  // The cargo-installed tauri-driver in front of the OS's WebDriver; on
  // Windows the matching msedgedriver is downloaded automatically.
  driverProvider: "external" as const,
  autoInstallTauriDriver: false,
  autoDownloadEdgeDriver: true,
  tauriDriverPort: 4444,
  startTimeout: 60_000,
  // The app's environment, through the driver (see also the process.env
  // assignment above, for the worker itself).
  env: APP_ENV,
};

// Each new driver session has a new native window, including one created
// mid-spec by reloadSession(). Give layout-dependent tests the same geometry
// before returning control to them. Xvfb must be larger (e.g. 1920x1080).
async function initializeWindow(): Promise<void> {
  await waitForAppMount(page);
  await page.setViewportSize({ width: 1600, height: 1000 });
}

export const config: WebdriverIO.Config = {
  runner: "local",
  // One group: every spec file runs in the same worker against the same app.
  // Relaunching the app (and reloading the frontend) per file cost ~2s × 52
  // files; the per-test resets in helpers/lifecycle.ts are what isolates tests.
  // `--spec` on the command line ungroups: each named file gets its own app.
  specs: [["./tests/**/*.spec.ts"]],
  exclude: IS_WINDOWS ? [] : WINDOWS_ONLY_SPECS.map((f) => `./tests/${f}`),
  // One app at a time: the debug sessions it runs are host processes.
  maxInstances: 1,
  capabilities: [
    {
      browserName: "tauri",
      maxInstances: 1,
      "tauri:options": {
        application: TAURI_BINARY,
        // EdgeDriver creates a different temporary WebView2 profile per session
        // unless its launch capability pins the folder (an inherited env var
        // alone does not). A desktop restart must reopen the same localStorage.
        ...(IS_WINDOWS && { webviewOptions: { userDataFolder: APP_ENV.WEBVIEW2_USER_DATA_FOLDER } }),
      },
    } as WebdriverIO.Capabilities,
  ],
  services: [
    // The Tauri service minus its per-command plugin probing (see tauri-service.ts).
    [TauriLaunchService as unknown as string, TAURI_SERVICE_OPTIONS],
    [QuietTauriWorkerService as unknown as string, TAURI_SERVICE_OPTIONS],
  ],
  logLevel: "warn",
  outputDir: path.join(HERE, "results/logs"),
  // Element waits: the suite polls fast (backend answers in <50ms).
  waitforTimeout: 5_000,
  waitforInterval: 50,
  connectionRetryTimeout: 180_000,
  connectionRetryCount: 1,
  // Zero tolerance for flaky tests: a retry would only hide one.
  specFileRetries: 0,
  framework: "mocha",
  mochaOpts: {
    ui: "bdd",
    timeout: 60_000,
    retries: 0,
  },
  reporters: [
    "spec",
    ["junit", { outputDir: path.join(HERE, "results/junit"), outputFileFormat: (o: { cid: string }) => `results-${o.cid}.xml` }],
  ],

  onPrepare: async () => {
    await prepareRun();
  },
  before: initializeWindow,
  onReload: initializeWindow,
  onComplete: async () => {
    finishRun();
  },
};
