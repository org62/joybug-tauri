import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { withActivityPeer, withPeerSession } from "../helpers/activity-peer";
import { installEventCapture, waitForCapturedEvent } from "../helpers/event-helpers";
import { IS_WINDOWS, fixtureExe } from "../helpers/launch-commands";
import { cleanupSession, createSession, invoke, sessionRun } from "../helpers/session-helpers";
import { expect, navigateTo, test, type Page } from "../helpers/test-fixtures";
import { configureMinimalStopSettings, waitForPaused } from "../helpers/wait-helpers";
import { sampleSessionActivity, type ActivitySnapshot } from "../../src/lib/sessionActivity";

const image = '[data-activity-kind="image_patches"]';
const symbols = '[data-activity-kind="symbols"]';

function delayedClock() {
  const job = { kind: "emulation", oldest_id: 1, count: 2, age_ms: 8_000, state: "queued" as const };
  const snapshot: ActivitySnapshot = { session_id: "s", run_id: 1, revision: 2, jobs: [job] };
  const first = sampleSessionActivity(null, snapshot, 10_000);
  // The phase change was captured 100 ms later but spent almost ten seconds in transit.
  const delayed = sampleSessionActivity(first, { ...snapshot, revision: 3,
    jobs: [{ ...job, age_ms: 8_100, state: "running" }] }, 20_000);
  expect(delayed.jobs[0].state).toBe("running");
  expect(delayed.jobs[0].startedAt).toBe(2_000);

  const successor = sampleSessionActivity(delayed, { ...snapshot, revision: 4,
    jobs: [{ ...job, oldest_id: 2, count: 1, age_ms: 5_000 }] }, 20_100);
  expect(successor.jobs[0].startedAt).toBe(15_100);
  // IDs and revisions start over with the next run, even for the same session.
  const restarted = sampleSessionActivity(delayed, { ...snapshot, run_id: 2, revision: 1,
    jobs: [{ ...job, age_ms: 10, count: 1 }] }, 20_200);
  expect(restarted.jobs[0].startedAt).toBe(20_190);
}

interface ActivityTestWindow extends Window {
  __activityReply?: { held: boolean; release(): void };
  __TAURI_INTERNALS__: { callbacks: Map<number, (value: unknown) => void> };
}

/** Gate the fixture's actual PDB/debuginfo download. Unrelated symbol lookups
 * get a local 404, never the public symbol server or the operator's cache. */
async function withLocalSymbols(use: (fixture: {
  target: string; peerArgs: string[]; env: NodeJS.ProcessEnv; requested(): boolean; finish(): void;
}) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "joybug-symbol-activity-"));
  const original = fixtureExe("echo_c");
  const target = path.join(dir, path.basename(original));
  const pending = new Set<http.ServerResponse>();
  let finished = false, requested = false;
  const server = http.createServer();
  try {
    fs.copyFileSync(original, target);
    const debugFile = IS_WINDOWS ? original.replace(/\.exe$/i, ".pdb") : original;
    const cache = path.join(dir, "cache");
    fs.mkdirSync(cache);
    const buildId = IS_WINDOWS ? "" : /Build ID:\s*([0-9a-f]+)/i.exec(execFileSync("readelf", ["-n", target], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }))?.[1];
    if (!IS_WINDOWS && !buildId) throw new Error("echo_c must have an ELF build id");
    if (!IS_WINDOWS) execFileSync("strip", ["--strip-all", target]);
    const match = (url: string) => IS_WINDOWS ? /\/echo_c\.pdb$/i.test(url) : url === `/buildid/${buildId}/debuginfo`;
    const bytes = fs.readFileSync(debugFile);
    const send = (res: http.ServerResponse) => { res.writeHead(200, { "Content-Length": bytes.length }); res.end(bytes); };
    server.on("request", (req, res) => {
      if (!match(req.url ?? "")) { res.writeHead(404).end(); return; }
      requested = true;
      if (finished) send(res);
      else { pending.add(res); res.on("close", () => pending.delete(res)); }
    });
    const ready = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await ready;
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await use({ target, peerArgs: ["--symbol-path", `srv*${cache}*${url}`],
      env: { DEBUGINFOD_URLS: url, DEBUGINFOD_CACHE_PATH: cache }, requested: () => requested,
      finish() { finished = true; for (const res of pending) send(res); pending.clear(); },
    });
  } finally {
    if (server.listening) {
      const closed = once(server, "close");
      server.close(); server.closeAllConnections(); await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function elapsed(page: Page) {
  const text = await page.locator(`${image} [data-activity-elapsed]`).innerText();
  expect(text).toMatch(/^\d+:\d{2}$/);
  const [minutes, seconds] = text.split(":").map(Number);
  return minutes * 60 + seconds;
}

/** Delay one actual get_session_activity reply from this mount, not the change
 * events. Tauri invokes its callback with a snapshot directly for commands,
 * and with an event envelope for subscriptions. Nothing is synthesized. */
async function holdScanSnapshot(page: Page, sessionId: string) {
  await page.evaluate(id => {
    const w = window as ActivityTestWindow;
    const callbacks = w.__TAURI_INTERNALS__.callbacks;
    const get = callbacks.get;
    const gate: NonNullable<ActivityTestWindow["__activityReply"]> = {
      held: false, release: () => { delete (callbacks as Partial<typeof callbacks>).get; },
    };
    w.__activityReply = gate;
    callbacks.get = function (key) {
      const callback = get.call(this, key);
      return callback && ((reply: unknown) => {
        if (!gate.held && reply && typeof reply === "object" && "session_id" in reply && reply.session_id === id &&
            "jobs" in reply && Array.isArray(reply.jobs) && reply.jobs.some(job => job?.kind === "image_patches")) {
          delete (callbacks as Partial<typeof callbacks>).get;
          gate.held = true; gate.release = () => callback(reply);
        } else callback(reply);
      });
    };
  }, sessionId);
}

async function releaseSnapshot(page: Page) {
  await page.evaluate(async () => {
    const w = window as ActivityTestWindow;
    w.__activityReply?.release(); delete w.__activityReply;
    // The callback resolves the real command promise; cross a render before
    // checking that an older running snapshot didn't revive a retired badge.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}

async function trackHeader({ tauriPage: page }: { tauriPage: Page }) {
  test.setTimeout(90_000);
  const viewport = await page.windowSize();
  await configureMinimalStopSettings(page, { telemetry_enabled: false, telemetry_record_to_file: false });
  // A second session with no process gives route isolation a distinct real ID.
  await navigateTo(page, "/debugger");
  const other = await createSession(page, "Idle activity scope");
  try {
    await withLocalSymbols(async files => {
      await withActivityPeer(files.peerArgs, files.env, async peer => {
        await withPeerSession(page, peer.address, `"${files.target}"`, async sessionId => {
          try {
            await waitForPaused(page, sessionId);
            await expect.poll(files.requested).toBe(true);
            await expect(page.locator(symbols)).toContainText("Loading symbols");
            await expect(page.locator('.dock-tab', { hasText: /^(Image Patches|Symbols)$/ })).toHaveCount(0);
            await installEventCapture(page, ["session-activity-changed"]);
            const readHeld = peer.holdNextScanRead();
            await invoke(page, "scan_image_patches", await sessionRun(page, sessionId));
            await expect.poll(readHeld, { timeout: 15_000 }).toBe(true);
            await expect(page.locator(image)).toContainText("Scanning image patches");
            const controls = page.getByTestId("session-controls");
            for (const width of [viewport.width, 760]) {
              if (width !== viewport.width) await page.setViewportSize({ ...viewport, width });
              await expect(async () => {
                const boxes = await Promise.all([controls, page.locator(symbols), page.locator(image)].map(locator => locator.boundingBox()));
                const [buttons, ...badges] = boxes;
                expect(buttons).toBeTruthy();
                const innerWidth = await page.evaluate(() => window.innerWidth);
                for (const box of boxes) {
                  expect(box!.width).toBeGreaterThan(0);
                  expect(box!.x).toBeGreaterThanOrEqual(0);
                  expect(box!.x + box!.width).toBeLessThanOrEqual(innerWidth + 1);
                }
                for (const b of badges) expect(b!.x + b!.width <= buttons!.x || b!.y >= buttons!.y + buttons!.height ||
                  b!.y + b!.height <= buttons!.y).toBe(true);
                if (width === 760) {
                  const status = await page.locator('[data-session-status="Paused"]').boundingBox();
                  expect(badges[1]!.y).toBeGreaterThanOrEqual(status!.y + status!.height);
                }
              }).toPass();
            }
            const initial = await elapsed(page);
            await expect.poll(() => elapsed(page)).toBeGreaterThan(initial);
            const beforeExit = await elapsed(page);
            await navigateTo(page, `/session/${other}`);
            await expect(page.locator('[data-session-status="Stopped"]')).toBeVisible();
            await expect(page.locator(`${image},${symbols}`)).toHaveCount(0);
            await navigateTo(page, `/session/${sessionId}`);
            await expect(page.locator(image)).toBeVisible();
            expect(await elapsed(page)).toBeGreaterThanOrEqual(beforeExit);

            // Mount once more, delay its current (active) snapshot, then let
            // the worker retire before delivering the older command response.
            await navigateTo(page, "/debugger");
            await expect(controls).toHaveCount(0);
            await holdScanSnapshot(page, sessionId);
            await navigateTo(page, `/session/${sessionId}`);
            await page.waitForFunction(() => (window as ActivityTestWindow).__activityReply?.held);
            const active = await invoke(page, "get_session_activity", { sessionId });
            peer.release(); files.finish();
            await waitForCapturedEvent(page, "session-activity-changed", event => event.session_id === sessionId &&
              event.revision > active.revision && !event.jobs.some((job: { kind: string }) => job.kind === "image_patches"));
            await releaseSnapshot(page);
            await expect(page.locator(image)).toHaveCount(0);
            await expect(page.locator(symbols)).toHaveCount(0);
            await expect(async () => {
              const statuses = await invoke(page, "get_session_symbol_status", { sessionId });
              const fixture = statuses.find((s: { module_path: string }) => path.basename(s.module_path).toLowerCase() === path.basename(files.target).toLowerCase());
              expect(fixture?.status).toBe("loaded"); expect(fixture?.line_info).toBe("ready");
            }).toPass({ timeout: 20_000 });
          } finally { peer.release(); files.finish(); await releaseSnapshot(page); }
        });
      });
    });
  } finally { await page.setViewportSize(viewport); await cleanupSession(page, other); }
}

test.describe("Session activity", () => {
  test("a delayed newer revision cannot rewind the clock until the oldest worker retires", delayedClock);
  test("tracks real symbol and image workers across route changes and rejects a late snapshot", trackHeader);
});
