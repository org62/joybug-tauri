import type { Page } from "../helpers/test-fixtures";
import { test, expect, navigateTo, APP_ORIGIN } from "../helpers/test-fixtures";
import {
  createAndStartSession,
  cleanupSession,
  goToWindow,
  runPaletteCommand,
  invoke,
  rowAddress,
} from "../helpers/session-helpers";
import {
  waitForPaused,
  waitForDisassemblyLoaded,
  configureMinimalStopSettings,
  restoreDefaultSettings,
  stepAndWaitForNewPc,
  getPcAddress,
} from "../helpers/wait-helpers";
import { ASM_PANEL, ASM_ROW, PC_ROW, SELECTED_ROW } from "../helpers/selectors";
import { IS_WINDOWS } from "../helpers/launch-commands";
import { dockTab } from "../helpers/graph-viewport";

// Unified back/forward navigation history: one app-wide chronological stack
// covering page changes, dock tab switches and disassembly address
// navigation. Back always undoes the most recent user navigation action,
// whichever kind it was.

/** Start from an empty trail (the fixture resets it too, but reaching the
 *  session page — /debugger → /session/:id — is itself history). */
async function resetNavHistory(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event("joybug:reset-nav-history")));
}

/** History records where the listing opened, not where the CPU will resume. */
async function expectInitialLocation(page: Page, sessionId: string): Promise<bigint> {
  const pc = await getPcAddress(page, sessionId);
  if (pc === null) throw new Error("Expected a paused PC");
  await expect(page.locator(`${PC_ROW}[data-address="${rowAddress(pc)}"]`)).toBeVisible({ timeout: 10_000 });
  const { stop_address } = await invoke(page, "get_debug_session", { sessionId });
  if (stop_address == null) return BigInt(pc);
  await expect(page.locator(`${ASM_ROW}[data-address="${rowAddress(BigInt(stop_address))}"]`)).toBeVisible();
  return BigInt(stop_address);
}

function expectSelectedAddress(page: Page, address: bigint) {
  return expect(page.locator(`${SELECTED_ROW}[data-address="${rowAddress(address)}"]`)).toBeVisible({ timeout: 10_000 });
}

/** Synthetic mouse back button (XButton1) press. */
async function pressMouseBack(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.body.dispatchEvent(
      new MouseEvent("mousedown", { button: 3, bubbles: true }),
    );
  });
}

/** Navigate the disassembly view via its goto box. */
async function gotoAddress(page: Page, expression: string): Promise<void> {
  const input = page.locator(`${ASM_PANEL} input`).first();
  await input.fill(expression);
  await input.press("Enter");
}

function backButton(page: Page) {
  return page.locator(`${ASM_PANEL} button[title^="Go back"]`);
}

function forwardButton(page: Page) {
  return page.locator(`${ASM_PANEL} button[title^="Go forward"]`);
}

test.describe("Unified navigation history", () => {
  test("back/forward walks disassembly address history", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "NavHist Disasm");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      await resetNavHistory(page);

      // The initial PC-follow load is not a user navigation — history empty.
      await expect(backButton(page)).toBeDisabled();
      await expect(forwardButton(page)).toBeDisabled();

      // Back with empty history must be a harmless no-op (not get stuck or
      // navigate the page away).
      await page.keyboard.press("Alt+ArrowLeft");
      await waitForDisassemblyLoaded(page, ASM_PANEL);

      const original = await expectInitialLocation(page, sessionId);

      // Navigate somewhere else within the module (different function).
      const jumped = original + 0x2000n;
      await gotoAddress(page, rowAddress(jumped));
      await expectSelectedAddress(page, jumped);
      await expect(backButton(page)).toBeEnabled();

      // Back restores the departed address.
      await backButton(page).click();
      await expectSelectedAddress(page, original);
      await expect(backButton(page)).toBeDisabled();
      await expect(forwardButton(page)).toBeEnabled();

      // Forward re-applies the undone navigation.
      await forwardButton(page).click();
      await expectSelectedAddress(page, jumped);
      await expect(forwardButton(page)).toBeDisabled();
      await expect(backButton(page)).toBeEnabled();

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("back returns to the previously active window after a tab switch", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "NavHist Tabs");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      await resetNavHistory(page);

      // Switch away from Disassembly (Source shares its panel).
      await goToWindow(page, "Source");
      await expect(page.locator(ASM_PANEL)).toBeHidden();

      // Back → Disassembly is active again.
      await page.keyboard.press("Alt+ArrowLeft");
      await expect(page.locator(ASM_PANEL)).toBeVisible();

      // Forward → Source is active again.
      await page.keyboard.press("Alt+ArrowRight");
      await expect(page.locator(ASM_PANEL)).toBeHidden();

      // Mouse back button (XButton1) walks the same unified history.
      await pressMouseBack(page);
      await expect(page.locator(ASM_PANEL)).toBeVisible();

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("stepping records history: back retraces the step trail", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "NavHist Steps");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      await resetNavHistory(page);

      // Fresh session: initial PC load is not a user action — history empty.
      await expect(backButton(page)).toBeDisabled();

      // Step-in 4 times; each PC move should append one history entry.
      const STEPS = 4;
      for (let i = 0; i < STEPS; i++) {
        await stepAndWaitForNewPc(page, sessionId, "step_in_debug_session");
      }

      // The step trail is in history: exactly STEPS back presses available.
      await expect(backButton(page)).toBeEnabled();
      let backs = 0;
      for (let i = 0; i < STEPS + 3; i++) {
        if (await backButton(page).isDisabled()) break;
        await backButton(page).click();
        backs++;
      }
      expect(backs).toBe(STEPS);
      await expect(forwardButton(page)).toBeEnabled();

      // Exhausted history: another mouse-back must be a no-op — never a
      // fall-through to native page navigation that leaves the session.
      await pressMouseBack(page);
      await expect(page).toHaveURL(new RegExp(`/session/${sessionId}`));
      await expect(page.locator(ASM_PANEL)).toBeVisible();

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("a palette address opened before Stop cannot switch the current tab", async ({ tauriPage: page }) => {
    await configureMinimalStopSettings(page);
    let sessionId: string | undefined;
    try {
      sessionId = await createAndStartSession(page, "NavHist Retired Palette");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      await goToWindow(page, "Source");
      await expect(dockTab(page, "Source")).toHaveClass(/dock-tab-active/);

      await runPaletteCommand(page, "Go to Address (Disassembly)");
      const input = page.getByPlaceholder("Enter address or symbol (e.g. 0x00007FF...)");
      await input.fill("(Shape* 0x1000)->flags");
      await invoke(page, "stop_debug_session", { sessionId });
      await expect(page.locator('[data-session-status="Stopped"]')).toBeVisible();

      await input.press("Enter");
      await expect(input).toBeHidden();
      await expect(dockTab(page, "Source")).toHaveClass(/dock-tab-active/);
      await expect(page.locator(ASM_PANEL)).toBeHidden();
    } finally {
      if (sessionId) await cleanupSession(page, sessionId);
      await restoreDefaultSettings(page);
    }
  });

  test("cross-window jump into disassembly backs out to the source window, then to the prior address", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "NavHist Jump");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      await resetNavHistory(page);
      const original = await expectInitialLocation(page, sessionId);
      const jumped = original + 0x2000n;

      // Leave Disassembly for Source (records the departed disasm location).
      await goToWindow(page, "Source");
      await expect(page.locator(ASM_PANEL)).toBeHidden();

      // Jump from there into Disassembly at a different address via the
      // command palette's "Go to Address (Disassembly)".
      await runPaletteCommand(page, "Go to Address (Disassembly)");
      const addrInput = page.getByPlaceholder(
        "Enter address or symbol (e.g. 0x00007FF...)",
      );
      await addrInput.waitFor({ state: "visible" });
      await addrInput.fill(rowAddress(jumped));
      await addrInput.press("Enter");

      await expect(page.locator(ASM_PANEL)).toBeVisible();
      await expectSelectedAddress(page, jumped);

      // Back #1: undo the jump — return to the Source window, NOT to a
      // previous disassembly address (the original bug).
      await page.keyboard.press("Alt+ArrowLeft");
      await expect(page.locator(ASM_PANEL)).toBeHidden();

      // Back #2: undo the earlier tab switch — Disassembly at its original address.
      await page.keyboard.press("Alt+ArrowLeft");
      await expect(page.locator(ASM_PANEL)).toBeVisible();
      await expectSelectedAddress(page, original);

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("back crosses pages: session disassembly → previous page → forward again", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "NavHist Pages");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page, ASM_PANEL);

      // Visit Logs, then come back to the session — both are history.
      await navigateTo(page, "/logs");
      await expect(page.getByRole("heading", { name: "Application Logs" })).toBeVisible();
      await resetNavHistory(page);
      await navigateTo(page, `/session/${sessionId}`);
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      const original = await expectInitialLocation(page, sessionId);

      const jumped = original + 0x2000n;
      await gotoAddress(page, rowAddress(jumped));
      await expectSelectedAddress(page, jumped);

      // Back #1: undo the goto (most recent action) — still on the session page.
      await page.keyboard.press("Alt+ArrowLeft");
      await expectSelectedAddress(page, original);
      await expect(page).toHaveURL(new RegExp(`/session/${sessionId}`));

      // Back #2: the page change before it — Logs, not older disassembly history.
      await page.keyboard.press("Alt+ArrowLeft");
      await expect(page).toHaveURL(/\/logs$/);
      await expect(page.getByRole("heading", { name: "Application Logs" })).toBeVisible();

      // Back #3: history exhausted — stays put.
      await pressMouseBack(page);
      await expect(page).toHaveURL(/\/logs$/);

      // Forward: back into the session, disassembly at the pre-goto address,
      // then forward again re-applies the goto.
      await page.keyboard.press("Alt+ArrowRight");
      await expect(page).toHaveURL(new RegExp(`/session/${sessionId}`));
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      await expectSelectedAddress(page, original);
      await page.keyboard.press("Alt+ArrowRight");
      await expectSelectedAddress(page, jumped);

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("page navigation never grows the browser history, so a native back has nothing to traverse", async ({
    tauriPage: page,
  }) => {
    // A real X-button press also triggers the browser's own history traversal
    // (WebView2, WebKitGTK), which cannot be prevented from the DOM and used to
    // race the app's restore: its popstate landed after the restore had pushed
    // the target page and yanked the user back to where they pressed. main.tsx
    // turns every router push into a replace, so the shipped app has exactly
    // one entry and the traversal is a no-op. The harness's own page loads are
    // entries too (Playwright starts at about:blank), so a trusted press can't
    // be exercised here; assert the invariant instead: the entry count is the
    // same after a page change and after the restore.
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "NavHist Entries");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      await resetNavHistory(page);
      const original = await expectInitialLocation(page, sessionId);
      const entries = () => page.evaluate(() => window.history.length);
      const atStart = await entries();

      await runPaletteCommand(page, "Settings");
      // The departure is recorded by App's location effect, after the page
      // has rendered — press only once Settings is on screen.
      await expect(page.getByPlaceholder("Search settings...")).toBeVisible();
      expect(await entries()).toBe(atStart);

      await pressMouseBack(page);
      await expect(page).toHaveURL(new RegExp(`/session/${sessionId}`));
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      await expectSelectedAddress(page, original);
      expect(await entries()).toBe(atStart);

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("PE reader: back leaves the page; a fresh history is a no-op", async ({
    tauriPage: page,
  }) => {
    test.skip(!IS_WINDOWS, "opens a system PE file");
    const NTDLL = "C:\\Windows\\System32\\ntdll.dll";

    // No history at all: back must not navigate anywhere (nor get stuck).
    await navigateTo(page, "/pe");
    await expect(page.getByText("No file open").first()).toBeVisible();
    await resetNavHistory(page);
    await pressMouseBack(page);
    await page.keyboard.press("Alt+ArrowLeft");
    await expect(page).toHaveURL(`${APP_ORIGIN}/pe`);

    // Logs → PE (deep link, which the reader rewrites to /pe — a REPLACE that
    // must not count as a move) → back returns to Logs.
    await navigateTo(page, "/logs");
    await expect(page.getByRole("heading", { name: "Application Logs" })).toBeVisible();
    await navigateTo(page, "/pe?path=" + encodeURIComponent(NTDLL));
    await expect(page.getByText("DOS Header", { exact: true }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(`${APP_ORIGIN}/pe`);

    await pressMouseBack(page);
    await expect(page).toHaveURL(/\/logs$/);
    await expect(page.getByRole("heading", { name: "Application Logs" })).toBeVisible();

    // Forward returns to the reader with the file still open.
    await page.keyboard.press("Alt+ArrowRight");
    await expect(page).toHaveURL(`${APP_ORIGIN}/pe`);
    await expect(page.getByText("DOS Header", { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  });
});
