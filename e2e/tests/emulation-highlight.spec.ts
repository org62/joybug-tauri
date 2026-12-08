import { test, expect, navigateTo } from "../helpers/test-fixtures";
import { createAndStartSession, cleanupSession, fixtureExe, invoke } from "../helpers/session-helpers";
import { withActivityPeer, withPeerSession } from "../helpers/activity-peer";
import { getCapturedEvents, installEventCapture, waitForCapturedEvent } from "../helpers/event-helpers";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import {
  waitForPaused,
  waitForDisassemblyLoaded,
  configureMinimalStopSettings,
  restoreDefaultSettings,
  continueSession, getPcAddress, setArmedBreakpoint, stepAndWaitForNewPc, waitForModuleSymbols, waitForSymbolVa,
} from "../helpers/wait-helpers";
import { ASM_PANEL, ASM_ROW, PC_ROW } from "../helpers/selectors";

const EXECUTED_ROW = `${ASM_ROW}[data-highlight="executed"]`;
const GHOST_PC_ROW = `${ASM_ROW}[data-highlight="ghost-pc"]`;
const ROW_TRACE = `${ASM_PANEL} [data-testid="asm-row-trace"]`;
const TRACE_LISTING_ROW = `${ASM_PANEL} [data-testid="emulation-trace-row"]`;

test.describe("Emulation", () => {
  test("keyboard Stop drains this pause's probes without resuming the process or disabling the next trace", async ({ tauriPage: page }) => {
    await configureMinimalStopSettings(page, { telemetry_enabled: false, telemetry_record_to_file: false });
    await withActivityPeer(["--offline"], { DEBUGINFOD_URLS: "" }, async peer => {
      await withPeerSession(page, peer.address, `"${fixtureExe("echo_c")}" --emulation-loop`, async sessionId => {
        await waitForPaused(page, sessionId);
        await waitForModuleSymbols(page, sessionId, "echo_c");
        const loop = await waitForSymbolVa(page, sessionId, "echo_c", "emulation_loop");
        await setArmedBreakpoint(page, sessionId, loop);
        await continueSession(page, sessionId);
        await expect.poll(() => getPcAddress(page, sessionId)).toBe(Number(BigInt(loop)));
        await stepAndWaitForNewPc(page, sessionId, "step_in_debug_session");
        const pause = await invoke(page, "get_debug_session", { sessionId });

        await navigateTo(page, "/debugger");
        await expect(page.locator(ASM_PANEL)).toHaveCount(0);
        await page.evaluate(() => {
          localStorage.setItem("assembly-quick-emulation-toggles", JSON.stringify({ syscall: true }));
          localStorage.setItem("assembly-quick-emulation-max-instructions", "200");
        });
        await installEventCapture(page, ["emulation-result", "emulation-error", "emulation-cancelled", "session-activity-changed"]);
        // Gate the reply before forwarding execution, then wait for native
        // entry separately. Stop must complete its own ticket exchange while
        // the execution lane is still unable to deliver its terminal reply.
        const execution = peer.holdNextExecution();
        const badge = page.locator('[data-activity-kind="emulation"]');
        const stop = page.getByRole("button", { name: "Stop emulation", exact: true });
        try {
          await navigateTo(page, `/session/${sessionId}`);
          await expect.poll(execution.nativeStarted, { timeout: 15_000 }).toBe(true);
          // Queue a second, independently enabled probe behind that exact run.
          await page.getByTestId("emu-toggle-instructions").click();
          await expect(badge).toContainText("Emulating (2)");
          await waitForCapturedEvent(page, "session-activity-changed", event => event.session_id === sessionId &&
            event.jobs.some((job: { kind: string; count: number; state: string }) =>
              job.kind === "emulation" && job.count === 2 && job.state === "running"));
          await stop.focus();
          await page.keyboard.press("Shift+Tab");
          await expect(stop).not.toBeFocused();
          await page.keyboard.press("Tab");
          await expect(stop).toBeFocused();
          await page.keyboard.press("Enter");
          await expect.poll(execution.controlAcknowledged, { timeout: 10_000 }).toBe(true);
          await expect(async () => {
            const cancelled = (await getCapturedEvents(page, "emulation-cancelled")).filter(event =>
              event.session_id === sessionId && event.run_id === pause.run_id && event.pause_id === pause.pause_id);
            const ids = new Set(cancelled.map(event => event.request_id));
            expect(ids.size).toBe(2);
            for (const probe of ["syscall", "trace"]) {
              expect([...ids].some(id => typeof id === "string" && id.startsWith(`quick-${probe}-`))).toBe(true);
            }
          }).toPass();
          await expect(badge).toContainText("Stopping emulation");
          await expect(stop).toBeDisabled();
          const stopping = await invoke(page, "get_session_activity", { sessionId });
          expect(stopping.jobs.find((job: { kind: string }) => job.kind === "emulation")?.state).toBe("stopping");
        } finally { peer.release(); }
        await expect(badge).toHaveCount(0);
        await expect(page.locator('[data-sonner-toast][data-type="error"]').filter({ hasText: /emulat/i })).toHaveCount(0);
        const drained = await invoke(page, "get_session_activity", { sessionId });
        expect(drained.jobs.some((job: { kind: string }) => job.kind === "emulation")).toBe(false);
        const stopped = await invoke(page, "get_debug_session", { sessionId });
        expect([stopped.status, stopped.run_id, stopped.pause_id, stopped.emulation_stopped])
          .toEqual(["Paused", pause.run_id, pause.pause_id, true]);
        await navigateTo(page, "/debugger");
        await expect(page.locator(ASM_PANEL)).toHaveCount(0);
        await navigateTo(page, `/session/${sessionId}`);
        await waitForDisassemblyLoaded(page, ASM_PANEL);
        await expect(page.getByTestId("emu-toggle-instructions")).toHaveAttribute("aria-pressed", "true");
        await expect(page.getByTestId("emu-toggle-syscall")).toHaveAttribute("aria-pressed", "true");
        expect(await page.evaluate(() => localStorage.getItem("assembly-quick-emulation-max-instructions"))).toBe("200");
        await expect(page.locator(TRACE_LISTING_ROW)).toHaveCount(0);
        await expect(badge).toHaveCount(0);

        await stepAndWaitForNewPc(page, sessionId, "step_in_debug_session");
        await expect(page.locator(TRACE_LISTING_ROW).first()).toBeVisible({ timeout: 30_000 });
        const fresh = await invoke(page, "get_debug_session", { sessionId });
        expect(fresh.run_id).toBe(pause.run_id);
        expect(fresh.pause_id).not.toBe(pause.pause_id);
        const replies = (await getCapturedEvents(page, "emulation-result")).filter(r => r.session_id === sessionId);
        expect(replies.some(r => r.pause_id === fresh.pause_id)).toBe(true);
        expect(replies.some(r => r.pause_id === pause.pause_id)).toBe(false);
        expect((await getCapturedEvents(page, "emulation-error")).filter(r => r.session_id === sessionId)).toEqual([]);
      });
    });
  });

  test("lightning trace annotates the disassembly on every pause", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);
    // The fixture disables lightning for every other spec; this one tests it.
    await page.evaluate(() => localStorage.removeItem("assembly-lightning-disabled"));

    try {
      const sessionId = await createAndStartSession(page, "Emu Lightning");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page, ASM_PANEL);

      // The lightning run fires by itself (no footer interaction): executed
      // rows get the coverage tint and per-row annotations.
      await expect(page.locator(EXECUTED_ROW).first()).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(ROW_TRACE).first()).toHaveText(/\S/, { timeout: 10_000 });

      // The PC row keeps its PC highlight — the executed wash must never win
      // over it. (The trace may or may not include the PC address itself: at
      // an initial breakpoint the emulator starts from the thread's RIP,
      // which is already past the int3.)
      await expect(page.locator(PC_ROW)).toHaveCount(1);

      // Where the run stopped is marked as a ghost PC. It may sit beyond the
      // loaded window, so accept 0 or 1 — but never more than one.
      expect(await page.locator(GHOST_PC_ROW).count()).toBeLessThanOrEqual(1);

      // The "…" menu switches lightning off (annotations vanish at once) and
      // back on (a fresh run re-annotates).
      const panel = page.locator(ASM_PANEL);
      await panel.getByTestId("asm-more-menu").click();
      await page.getByTestId("asm-lightning-toggle").click();
      await expect(page.locator(EXECUTED_ROW)).toHaveCount(0);
      await expect(page.locator(ROW_TRACE)).toHaveCount(0);

      await panel.getByTestId("asm-more-menu").click();
      await page.getByTestId("asm-lightning-toggle").click();
      await expect(page.locator(EXECUTED_ROW).first()).toBeVisible({ timeout: 30_000 });

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("quick emulation probes toggle independently", async ({ tauriPage: page }) => {
    await configureMinimalStopSettings(page);
    // Nothing asserted here depends on trace length, so keep each probe's
    // emulation short rather than running the 10,000-instruction default.
    await page.evaluate(() =>
      localStorage.setItem("assembly-quick-emulation-max-instructions", "200"),
    );

    try {
      const sessionId = await createAndStartSession(page, "Emu Toggles");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page, ASM_PANEL);

      const panel = page.locator(ASM_PANEL);
      const syscallToggle = panel.getByTestId("emu-toggle-syscall");
      const moduleToggle = panel.getByTestId("emu-toggle-module");
      const instructionsToggle = panel.getByTestId("emu-toggle-instructions");
      const syscallRow = panel.getByTestId("emu-row-syscall");
      const moduleRow = panel.getByTestId("emu-row-module");

      // All probes start off: no summary rows, no listing.
      await expect(syscallRow).toHaveCount(0);
      await expect(moduleRow).toHaveCount(0);
      await expect(page.locator(TRACE_LISTING_ROW)).toHaveCount(0);
      // Nothing to copy or save yet.
      await expect(panel.getByTestId("emu-copy-log")).toBeDisabled();
      await expect(panel.getByTestId("emu-save-log")).toBeDisabled();

      // Syscall alone.
      await syscallToggle.click();
      await expect(syscallToggle).toHaveAttribute("aria-pressed", "true");
      await expect(syscallRow).toBeVisible();
      await expect(syscallRow).not.toContainText("...", { timeout: 30_000 });
      await expect(moduleRow).toHaveCount(0);
      await expect(panel.getByTestId("emu-copy-log")).toBeEnabled();
      await expect(panel.getByTestId("emu-save-log")).toBeEnabled();

      // The save button's native dialog can't be driven; the write behind it can.
      const logFile = path.join(os.tmpdir(), `joybug-e2e-emu-log-${crypto.randomUUID()}.txt`);
      try {
        await invoke(page, "save_text_file", { path: logFile, contents: "Next Syscall: x\n  0  a  nop" });
        expect(fs.readFileSync(logFile, "utf8")).toBe("Next Syscall: x\n  0  a  nop");
      } finally {
        fs.rmSync(logFile, { force: true });
      }

      // Instructions adds the table (header + rows) without touching the others.
      await instructionsToggle.click();
      await expect(page.locator(TRACE_LISTING_ROW).first()).toBeVisible({ timeout: 30_000 });
      for (const col of ["index", "address", "asm", "values"]) {
        await expect(panel.getByTestId(`emu-col-${col}`)).toBeVisible();
      }
      await expect(syscallRow).toBeVisible();
      await expect(moduleRow).toHaveCount(0);

      // Sub-mode cycles Per instruction → Basic blocks → Calls; Calls is a
      // view over the instruction trace, listing call/ret destinations.
      const modeButton = panel.getByRole("button", { name: "Per instruction" });
      await modeButton.click();
      await expect(panel.getByRole("button", { name: "Basic blocks" })).toBeVisible();
      await panel.getByRole("button", { name: "Basic blocks" }).click();
      await expect(panel.getByRole("button", { name: "Calls" })).toBeVisible();
      await expect(page.locator(TRACE_LISTING_ROW).first()).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(TRACE_LISTING_ROW).first()).toContainText(/call|ret/);
      await panel.getByRole("button", { name: "Calls" }).click();
      await expect(panel.getByRole("button", { name: "Per instruction" })).toBeVisible();

      // Module adds its row.
      await moduleToggle.click();
      await expect(moduleRow).toBeVisible();
      await expect(moduleRow).not.toContainText("...", { timeout: 30_000 });

      // Turning syscall off removes only its row.
      await syscallToggle.click();
      await expect(syscallToggle).toHaveAttribute("aria-pressed", "false");
      await expect(syscallRow).toHaveCount(0);
      await expect(moduleRow).toBeVisible();
      await expect(page.locator(TRACE_LISTING_ROW).first()).toBeVisible();

      // Turning instructions off removes the listing; module stays.
      await instructionsToggle.click();
      await expect(page.locator(TRACE_LISTING_ROW)).toHaveCount(0);
      await expect(moduleRow).toBeVisible();

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });
});
