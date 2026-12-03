import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { test, expect, navigateTo } from "../helpers/test-fixtures";
import { cleanupSession, invoke } from "../helpers/session-helpers";
import { spawnTarget, isAlive, killQuietly } from "../helpers/process-helpers";
import { fixtureExe } from "../helpers/launch-commands";
import {
  waitForPaused,
  waitForStopped,
  configureMinimalStopSettings,
  restoreDefaultSettings,
} from "../helpers/wait-helpers";

/** Read the session id out of the current /session/:id URL. */
function sessionIdFromUrl(url: string): string {
  const match = url.match(/\/session\/([^/?#]+)/);
  if (!match) throw new Error(`Expected a /session/:id URL, got: ${url}`);
  return match[1];
}

test.describe("Attach / Detach", () => {
  test("attach via dialog reaches Paused; Detach leaves the target running", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);
    const target = spawnTarget();
    const pid = target.pid!;
    let sessionId: string | undefined;

    try {
      expect(pid).toBeGreaterThan(0);

      await navigateTo(page, "/debugger");

      // Open the attach dialog and wait for the process list to populate.
      await page.getByRole("button", { name: /Attach to Process/i }).click();

      // Narrow the list to our target PID, then click its row.
      await page.getByPlaceholder("Filter by name or PID").fill(String(pid));
      const row = page.locator("button", {
        hasText: new RegExp(`PID ${pid}$`),
      });
      await expect(row).toBeVisible({ timeout: 20_000 });
      await row.click();

      // Clicking creates + starts the attach session and navigates to it.
      await page.waitForURL(/\/session\//, { timeout: 15_000 });
      sessionId = sessionIdFromUrl(await page.url());

      // Attaching injects a breakpoint into the target, so it should pause.
      await waitForPaused(page, sessionId);

      // The backend should record this as an attach session on the right PID.
      const attachPid = await page.evaluate(async (id: string) => {
        const s = await (window as any).__TAURI_INTERNALS__.invoke(
          "get_debug_session",
          { sessionId: id },
        );
        return s?.attach_pid;
      }, sessionId);
      expect(attachPid).toBe(pid);

      // Detach via the Stop split-button dropdown and confirm the session ends.
      await page.getByRole("button", { name: "Stop options" }).click();
      const detachItem = page.getByRole("menuitem", { name: /Detach/ });
      await expect(detachItem).toBeEnabled();
      await detachItem.click();
      await waitForStopped(page, sessionId);

      // The whole point of detach: the target keeps running afterwards.
      expect(isAlive(pid)).toBe(true);
    } finally {
      if (sessionId) await cleanupSession(page, sessionId);
      killQuietly(pid);
      await restoreDefaultSettings(page);
    }
  });

  test("list_processes includes a freshly spawned process", async ({
    tauriPage: page,
  }) => {
    const target = spawnTarget();
    const pid = target.pid!;

    try {
      expect(pid).toBeGreaterThan(0);

      const found = await page.evaluate(async (targetPid: number) => {
        const procs = await (window as any).__TAURI_INTERNALS__.invoke(
          "list_processes",
          { serverUrl: null },
        );
        return procs.some((p: any) => p.pid === targetPid);
      }, pid);

      expect(found).toBe(true);
    } finally {
      killQuietly(pid);
    }
  });

  test("attach via backend and detach through the session channel", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);
    const target = spawnTarget();
    const pid = target.pid!;
    let sessionId: string | undefined;

    try {
      expect(pid).toBeGreaterThan(0);

      // Create + start an attach session directly through the backend.
      sessionId = await page.evaluate(async (targetPid: number) => {
        const invoke = (window as any).__TAURI_INTERNALS__.invoke;
        const id = await invoke("create_debug_session", {
          name: `Attach Backend ${targetPid}`,
          serverUrl: "",
          launchCommand: `attach-target-${targetPid}`,
          workingDirectory: null,
          isLocalRun: true,
          attachPid: targetPid,
        });
        await invoke("start_debug_session", { sessionId: id });
        return id;
      }, pid);

      await navigateTo(page, `/session/${sessionId}`);
      await waitForPaused(page, sessionId);

      await page.evaluate(async (id: string) => {
        await (window as any).__TAURI_INTERNALS__.invoke(
          "detach_debug_session",
          { sessionId: id },
        );
      }, sessionId!);

      await waitForStopped(page, sessionId);
      expect(isAlive(pid)).toBe(true);
    } finally {
      if (sessionId) await cleanupSession(page, sessionId);
      killQuietly(pid);
      await restoreDefaultSettings(page);
    }
  });

  test("re-attach resolves a restarted process by name automatically", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);
    // Re-attach deliberately matches by basename, not path. Give both of our
    // instances a private name so another sleeper (or system ping) cannot match.
    // Keep it within Linux's 15-byte process-name limit.
    const sleeper = fixtureExe("sleeper_c");
    const dir = mkdtempSync(path.join(path.dirname(sleeper), "jb-at-"));
    const image = path.basename(dir) + path.extname(sleeper);
    const executable = path.join(dir, image);
    const owned: ChildProcess[] = [];
    const launch = async () => {
      const child = spawn(executable, [], { stdio: "ignore", windowsHide: true });
      await once(child, "spawn");
      owned.push(child);
      return child;
    };
    let sessionId: string | undefined;

    try {
      copyFileSync(sleeper, executable);
      const targetA = await launch();
      const pidA = targetA.pid!;
      const record = {
        name: `Reattach ${pidA}`,
        serverUrl: "",
        launchCommand: image,
        workingDirectory: null,
        isLocalRun: true,
        linuxGuest: null,
      };
      // Attach to the first instance.
      sessionId = await invoke(page, "create_debug_session", { ...record, attachPid: pidA });
      await invoke(page, "start_debug_session", { sessionId });

      await navigateTo(page, `/session/${sessionId}`);
      await waitForPaused(page, sessionId);

      // Detach — the first instance keeps running.
      await page.evaluate(async (id: string) => {
        await (window as any).__TAURI_INTERNALS__.invoke(
          "detach_debug_session",
          { sessionId: id },
        );
      }, sessionId!);
      await waitForStopped(page, sessionId);

      const exited = once(targetA, "exit");
      targetA.kill();
      await exited;

      // A recycled live PID takes priority over the image name. Pin the
      // stopped record to an unassignable PID so no unrelated process could
      // ever be selected, even if the OS immediately reuses A's PID.
      await invoke(page, "update_debug_session", { ...record, sessionId, attachPid: 0xffff_ffff });

      const targetB = await launch();
      const pidB = targetB.pid!;
      expect(pidB).not.toBe(pidA);

      // Re-attach from the session list. The stored PID is dead, but there's a
      // single process with the target's image name, so it should attach to
      // the new instance automatically.
      await navigateTo(page, "/debugger");
      await page.getByTitle("Re-attach").click();
      await page.waitForURL(/\/session\//, { timeout: 15_000 });
      await waitForPaused(page, sessionId);

      const attachPid = await page.evaluate(async (id: string) => {
        const s = await (window as any).__TAURI_INTERNALS__.invoke(
          "get_debug_session",
          { sessionId: id },
        );
        return s?.attach_pid;
      }, sessionId!);
      expect(attachPid).toBe(pidB);
    } finally {
      try {
        if (sessionId) await cleanupSession(page, sessionId);
      } finally {
        await Promise.all(owned.map(async (child) => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const exited = once(child, "exit");
          child.kill();
          await exited;
        }));
        rmSync(dir, { recursive: true, force: true });
        await restoreDefaultSettings(page);
      }
    }
  });
});
