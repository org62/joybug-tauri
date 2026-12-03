import { browser } from "@wdio/globals";
import { test, expect, navigateTo } from "../helpers/test-fixtures";
import {
  createAndStartSession,
  createSession,
  cleanupSession,
  findSessionById,
  invoke,
} from "../helpers/session-helpers";
import {
  waitForPaused,
  waitForStopped,
  waitForPauseOn,
  configureMinimalStopSettings,
  restoreDefaultSettings,
  continueSession,
} from "../helpers/wait-helpers";
import { echoCmd, exitEnvCmd, SYSTEM_DIR } from "../helpers/launch-commands";

test.describe("Session Lifecycle", () => {
  test("shows empty state when no sessions exist", async ({
    tauriPage: page,
  }) => {
    await navigateTo(page, "/debugger");
    await expect(page.getByText("No processes yet")).toBeVisible({
      timeout: 5_000,
    });
  });

  test("a removed session route shows its empty state without an IPC error", async ({ tauriPage: page }) => {
    await navigateTo(page, "/session/removed-session");
    await expect(page.getByRole("heading", { name: "Session Not Found" })).toBeVisible();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Failed to load session:" })).toHaveCount(0);
    await page.getByRole("button", { name: "Back to Debugger" }).click();
    await page.waitForURL(/\/debugger$/);
  });

  test("create session via dialog shows card with Stopped badge", async ({
    tauriPage: page,
  }) => {
    await navigateTo(page, "/debugger");

    const sessionId = await createSession(page, "Lifecycle Test");

    // Session card should show with Stopped badge
    await expect(page.locator(`[data-session-id="${sessionId}"]`)).toBeVisible();
    await expect(page.getByText("Stopped", { exact: true })).toBeVisible();

    // Cleanup
    await cleanupSession(page, sessionId);
  });

  test("create & start session navigates to session page and reaches Paused", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "Start Test");

      // Should be on the session page
      await expect(page).toHaveURL(new RegExp(`/session/${sessionId}`));

      // Wait for InitialBreakpoint → Paused
      await waitForPaused(page, sessionId);

      // Cleanup
      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("F5 from InitialBreakpoint completes session", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "Complete Test");
      await waitForPaused(page, sessionId);

      // Continue — the echo target should run and exit
      await continueSession(page, sessionId);
      await waitForStopped(page, sessionId);

      // Cleanup
      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("create session with working directory persists it to backend", async ({
    tauriPage: page,
  }) => {
    await navigateTo(page, "/debugger");

    await page.getByRole("button", { name: /Create Process/i }).first().click();
    await page.getByLabel("Launch Command").fill(echoCmd("WorkingDir Test"));
    // Working directory lives inside its own collapsed fold; target the input by
    // id (its aria-label matches the fold button's).
    await page.getByRole("button", { name: "Working directory" }).click();
    await page.locator("#workingDirectory").fill(SYSTEM_DIR);
    await page
      .getByRole("button", { name: "Create Session", exact: true })
      .click();

    // The backend should have stored the working directory we entered. (Naming
    // was removed from the dialog, so identify the session by that value.)
    let session: any;
    await expect(async () => {
      const sessions = await invoke(page, "get_debug_sessions");
      session = sessions.find((s: any) => s.working_directory === SYSTEM_DIR);
      expect(session).toBeTruthy();
    }).toPass({ timeout: 5_000 });

    expect(session?.working_directory).toBe(SYSTEM_DIR);
    // No env vars entered → backend stores "inherit" (null), not an empty list.
    expect(session?.environment).toBeNull();

    // Cleanup
    await cleanupSession(page, session.id);
  });

  test("create session with environment variables persists them to backend", async ({
    tauriPage: page,
  }) => {
    await navigateTo(page, "/debugger");

    // Blank lines and # comments are skipped; the value keeps everything
    // after the first "=".
    const sessionId = await createSession(page, "EnvVars Test", {
      environment: "FOO=bar\n# comment\n\nBAZ=a=b",
    });

    const session = await findSessionById(page, sessionId);
    expect(session?.environment).toEqual([
      ["FOO", "bar"],
      ["BAZ", "a=b"],
    ]);

    await cleanupSession(page, sessionId);
  });

  test("browser restart preserves every guest launch record and its own MRU history", async ({ tauriPage: page }) => {
    await navigateTo(page, "/");
    // No guest is probed or started. Four records share the same target and
    // command; distinguish cwd only, environment only, and exact duplicates.
    const saved = [
      ["a", "/srv/Case", "ONE"], ["a", "/srv/Other", "ONE"],
      ["a", "/srv/Case", "TWO"], ["a", "/srv/Case", "ONE"], ["b", "/srv/Case", "ONE"],
    ].map(([digit, cwd, value], i) => ({
      id: `previous-run-${i}`, name: "worker", launch_command: "./bin/hello",
      server_url: "", working_directory: cwd, environment: [["CASE", value]],
      is_local_run: false, created_at: "2024-01-01T00:00:00Z", last_used_at: `2024-01-0${i + 2}T00:00:00Z`,
      linux_guest: { kind: "docker", context: "missing-test-context", container_id: digit.repeat(64), container_name: "worker" },
    }));
    await page.evaluate((rows) => localStorage.setItem("joybug-debug-sessions", JSON.stringify(rows)), saved);
    const restoredIds = async (previousIds: string[]) => {
      await navigateTo(page, "/debugger");
      const cards = page.locator("[data-session-id]");
      await expect(cards).toHaveCount(saved.length);
      await expect(cards.first()).toContainText("bbbbbbbbbbbb");
      let rows: typeof saved = [];
      await expect(async () => {
        rows = await page.evaluate(() => JSON.parse(localStorage.getItem("joybug-debug-sessions") || "[]"));
        expect(rows.length).toBe(saved.length);
        for (const original of saved) {
          const row = rows.find(s => s.last_used_at === original.last_used_at);
          expect(row).toBeTruthy();
          expect(previousIds).not.toContain(row!.id);
          expect(row!.working_directory).toBe(original.working_directory);
          expect(row!.environment).toEqual(original.environment);
          expect(row!.linux_guest).toEqual(original.linux_guest);
        }
      }).toPass();
      return rows.map(row => row.id);
    };
    const firstRun = await restoredIds(saved.map(row => row.id));
    await browser.reloadSession();
    await restoredIds(firstRun);
  });

  test("editing a stopped guest record reloads only the selected target's breakpoints", async ({ tauriPage: page }) => {
    // Save definitions, without starting a process or contacting a provider.
    const guest = (digit: string) => ({
      kind: "docker", context: "test-records", container_id: digit.repeat(64), container_name: "worker",
    });
    const record = {
      name: "Record isolation", launchCommand: "./bin/hello", workingDirectory: "/work/Case",
      environment: [["CASE", "Keep=This"]], serverUrl: "", isLocalRun: false,
    };
    const create = (digit: string) =>
      invoke(page, "create_debug_session", { ...record, linuxGuest: guest(digit) });
    const first = await create("a");
    const second = await create("b");
    try {
      expect(first).not.toBe(second);
      const add = (id: string, moduleName: string) => invoke(page, "add_module_breakpoint", {
        sessionId: id, moduleName, target: { kind: "symbol", name: "compute" },
      });
      await add(first, "Case.so");
      await add(second, "case.so");
      const edit = (digit: string) => invoke(page, "update_debug_session", {
        ...record, sessionId: first, linuxGuest: { ...guest(digit), container_name: "renamed" },
      });
      for (const [digit, moduleName] of [["b", "case.so"], ["a", "Case.so"]]) {
        await edit(digit);
        const saved = await findSessionById(page, first);
        expect(saved.linux_guest).toEqual({ ...guest(digit), container_name: "renamed" });
        expect(saved.working_directory).toBe(record.workingDirectory);
        expect(saved.environment).toEqual(record.environment);
        expect(saved.breakpoints.map((row: { module_name: string }) => row.module_name)).toEqual([moduleName]);
      }
    } finally {
      await cleanupSession(page, first);
      await cleanupSession(page, second);
    }
  });

  test("environment variables reach the launched process", async ({
    tauriPage: page,
  }) => {
    // The shell exits with $JOYBUG_E2E_EXIT, which only exists if our block
    // was applied — and the shell is only found at all because the rest of the
    // environment (PATH/SystemRoot) is still inherited, so this also proves
    // the merge is additive. The exit code is read off the ProcessExited break.
    await configureMinimalStopSettings(page, { stop_on_process_exit: true });

    let sessionId: string | undefined;
    try {
      sessionId = await createAndStartSession(
        page,
        "EnvVars Launch",
        exitEnvCmd("JOYBUG_E2E_EXIT"),
        { environment: "JOYBUG_E2E_EXIT=42" },
      );

      await waitForPaused(page, sessionId);
      await continueSession(page, sessionId);
      const exited = await waitForPauseOn(page, sessionId, "ProcessExited");

      // 42 = 0x2A; without the variable the shell would exit 0.
      expect(exited.details).toContain("0x2A");

      await continueSession(page, sessionId);
      await waitForStopped(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
      if (sessionId) await cleanupSession(page, sessionId);
    }
  });

  test("delete session removes card from list", async ({
    tauriPage: page,
  }) => {
    await navigateTo(page, "/debugger");

    const sessionId = await createSession(page, "Delete Test");
    const card = page.locator(`[data-session-id="${sessionId}"]`);
    await expect(card).toBeVisible();

    // Delete via backend invoke
    await page.evaluate(async (id: string) => {
      await (window as any).__TAURI_INTERNALS__.invoke(
        "delete_debug_session",
        { sessionId: id },
      );
    }, sessionId);

    // Session card should disappear
    await expect(card).not.toBeVisible({ timeout: 5_000 });
  });
});
