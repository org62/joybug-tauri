import { test, expect, navigateTo } from "../helpers/test-fixtures";
import { createAndStartSession, cleanupSession, closeWindow, fixtureExe, invoke, rowAddress } from "../helpers/session-helpers";
import { withActivityPeer, withPeerSession } from "../helpers/activity-peer";
import { clearCapturedEvents, getCapturedEvents, installEventCapture, waitForCapturedEvent } from "../helpers/event-helpers";
import { parseTenetTrace } from "../../src/lib/tenetParser";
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
import { ASM_PANEL, ASM_ROW, PC_ROW, SELECTED_ROW, hexPanelFor } from "../helpers/selectors";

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

  test("filtering a live trace preserves step identities, clipboard output and navigation without rerunning", async ({ tauriPage: page }) => {
    await configureMinimalStopSettings(page);
    const sessionId = await createAndStartSession(page, "Emu Filter", `"${fixtureExe("watch_c")}"`);
    try {
      await waitForPaused(page, sessionId);
      await waitForModuleSymbols(page, sessionId, "watch_c");
      const loop = await waitForSymbolVa(page, sessionId, "watch_c", "access_loop");
      const target = BigInt(await waitForSymbolVa(page, sessionId, "watch_c", "g_watch_target"));
      await setArmedBreakpoint(page, sessionId, loop);
      await continueSession(page, sessionId);
      await expect.poll(() => getPcAddress(page, sessionId)).toBe(Number(BigInt(loop)));
      const pc = await stepAndWaitForNewPc(page, sessionId, "step_in_debug_session");
      const pause = await invoke(page, "get_debug_session", { sessionId });

      // Mount with both probes enabled so a manual toggle cannot race the pause's automatic run.
      await navigateTo(page, "/debugger");
      await expect(page.locator(ASM_PANEL)).toHaveCount(0);
      await page.evaluate(() => {
        localStorage.setItem("assembly-quick-emulation-toggles", JSON.stringify({ syscall: true, instructions: true }));
        localStorage.setItem("assembly-quick-emulation-max-instructions", "200");
      });
      await installEventCapture(page, ["emulation-result", "session-activity-changed"]);
      await navigateTo(page, `/session/${sessionId}`);
      const trace = await waitForCapturedEvent(page, "emulation-result", event =>
        event.session_id === sessionId && event.pause_id === pause.pause_id && event.mode === "InstructionTrace", 30_000);

      // Use the actual accesses, not displayed positions or compiler-specific instruction offsets.
      const steps = parseTenetTrace(trace.trace_text);
      const panel = page.locator(ASM_PANEL);
      const filter = panel.getByLabel("Filter trace");
      const rows = page.locator(TRACE_LISTING_ROW);
      const step = (index: number) => rows.filter({ has: page.locator(`:scope > :first-child:text-is("${index}")`) });
      const summary = panel.getByTestId("emu-row-syscall");
      await expect(summary).not.toContainText("...");
      await expect(step(0)).toBeVisible();
      await expect(page.locator('[data-activity-kind="emulation"]')).toHaveCount(0);
      await clearCapturedEvents(page, "session-activity-changed");

      // Native ARM64 traces carry PCs and register deltas but no memory operands.
      if (pause.current_event.context.arch === "Arm64") {
        const nextPc = steps[1].registers.pc;
        await filter.fill(`  ${nextPc.toUpperCase()}  `);
        await expect(step(0)).toHaveCount(0);
        await step(1).locator(":scope > :nth-child(2) button").press("Enter");
        await expect(page.locator(SELECTED_ROW)).toHaveAttribute("data-address", rowAddress(BigInt(nextPc)));
        await filter.clear();
        await expect(step(0)).toBeVisible();
        expect(await getPcAddress(page, sessionId)).toBe(pc);
        return;
      }
      const writes = steps.flatMap((s, i) => s.memoryWrites.length ? [i] : []);
      const write = steps.findIndex(s => s.memoryWrites.some(m => BigInt(m.address) === target));
      const read = steps.findIndex(s => s.memoryReads.some(m => BigInt(m.address) === target));
      expect(write).toBeGreaterThan(0);
      expect(read).toBeGreaterThan(write);
      expect(writes).not.toContain(read);
      const writePc = BigInt(steps[write].registers.rip);
      expect(writePc).not.toBe(BigInt(loop));
      expect(writePc).not.toBe(BigInt(pc));

      const vaQuery = `  ${rowAddress(target).toUpperCase()}  `;
      await filter.fill(vaQuery);
      await expect(step(write)).toContainText(new RegExp(`W ${rowAddress(target)} `, "i"));
      await expect(step(read)).toContainText(new RegExp(`R ${rowAddress(target)} `, "i"));
      await expect(step(0)).toHaveCount(0);
      const location = step(write).locator(":scope > :nth-child(2) button");
      await expect(location).toContainText(/access_loop\+0x/i);
      await location.press("Enter");
      await expect(page.locator(SELECTED_ROW)).toHaveAttribute("data-address", rowAddress(writePc));
      expect(await getPcAddress(page, sessionId)).toBe(pc);

      // The listing now has a selection, but Space in the filter must not start assembly.
      await filter.fill("W");
      await page.keyboard.press("Space");
      expect(await filter.inputValue()).toBe("W ");
      await expect(panel.getByPlaceholder("e.g. nop, mov eax, 1")).toHaveCount(0);
      await page.keyboard.type("0x");
      await expect(filter).toHaveValue("W 0x");
      await expect(step(write)).toBeVisible();
      await expect(step(read)).toHaveCount(0);
      await expect(panel.getByText(`${writes.length} / ${steps.length}`, { exact: true })).toBeVisible();

      await panel.getByTestId("emu-copy-log").click();
      await expect(page.getByText("Copied emulation log", { exact: true })).toBeVisible();
      await filter.clear();
      await filter.press("Control+v");
      await expect(filter).toHaveValue(/^Next Syscall: /);
      const copied = await filter.inputValue();
      expect(copied).toContain("Emulation: syscall ");
      // Pasting into a single-line input removes line breaks. The original indices
      // still precede the location column, including repeated writes at one PC.
      const copiedIndices = Array.from(copied.matchAll(/(\d+)  \S*!access_loop\+0x/gi), m => Number(m[1]));
      expect(copiedIndices).toEqual(writes);

      await filter.fill("no such trace step");
      await expect(panel.getByText("No matching trace steps")).toBeVisible();
      await expect(rows).toHaveCount(0);
      await filter.fill(vaQuery);
      await step(write).hover();
      await expect(page.getByText(`Registers at step #${write}:`)).toBeVisible();
      await expect(page.getByText(`Memory at step #${write}:`)).toBeVisible();
      // Clear without moving the pointer: even a different step's details must not linger.
      await filter.clear();
      await expect(page.getByText(/^(Registers|Memory) at step #/)).toHaveCount(0);
      await expect(step(0)).toBeVisible();
      await expect(step(write)).toBeVisible();

      await filter.fill(vaQuery);
      await step(read).hover();
      const popup = page.getByTestId("emulation-trace-popup");
      await expect(popup).toContainText(`Memory at step #${read}:`);
      await expect(popup.getByTitle(new RegExp(`^Open memory at ${rowAddress(target)}$`, "i"))).toBeVisible();
      await popup.getByTitle(/^Jump to /).first().click();
      await expect(popup).toHaveCount(0);
      await expect(page.locator(SELECTED_ROW)).toHaveAttribute("data-address", rowAddress(BigInt(steps[read].registers.rip)));
      await location.press("Space");
      await expect(page.locator(SELECTED_ROW)).toHaveAttribute("data-address", rowAddress(writePc));
      await expect(panel.getByPlaceholder("e.g. nop, mov eax, 1")).toHaveCount(0);
      const activity = await getCapturedEvents(page, "session-activity-changed");
      expect(activity.some(event => event.session_id === sessionId &&
        event.jobs.some((job: { kind: string }) => job.kind === "emulation"))).toBe(false);

      await closeWindow(page, "Memory");
      const access = step(write).locator(":scope > :nth-child(4)");
      await access.getByTitle(new RegExp(`^Open memory at ${rowAddress(target)}$`, "i")).click();
      const memory = page.locator(hexPanelFor("memory"));
      await expect(memory).toBeVisible({ timeout: 10_000 });
      await expect(memory).toContainText(new RegExp(`Cursor: 0x0*${target.toString(16)}\\b`, "i"));
      const after = await invoke(page, "get_debug_session", { sessionId });
      expect([after.status, after.run_id, after.pause_id]).toEqual(["Paused", pause.run_id, pause.pause_id]);
      expect(await getPcAddress(page, sessionId)).toBe(pc);
    } finally {
      await cleanupSession(page, sessionId);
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
      const filter = panel.getByLabel("Filter trace");

      // All probes start off: no summary rows, no listing.
      await expect(filter).toHaveCount(0);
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
      const first = page.locator(TRACE_LISTING_ROW).first();
      const noMatches = panel.getByText("No matching trace steps");
      await panel.getByRole("button", { name: "Per instruction" }).click();
      const blocks = panel.getByRole("button", { name: "Basic blocks" });
      await expect(blocks).toBeVisible();
      await expect(first).toBeVisible({ timeout: 30_000 });
      const blockPc = (await first.locator(":scope > :nth-child(2) button").getAttribute("title"))!.slice("Jump to ".length);
      await filter.fill("no such block");
      await expect(noMatches).toBeVisible();
      await expect(first).toHaveCount(0);
      await filter.fill(blockPc);
      await expect(first.locator(":scope > :first-child")).toHaveText("0");

      await filter.fill("no such arrival");
      await blocks.click();
      const calls = panel.getByRole("button", { name: "Calls" });
      await expect(calls).toBeVisible();
      await expect(filter).toHaveValue("no such arrival");
      await expect(noMatches).toBeVisible({ timeout: 30_000 });
      await filter.clear();
      await expect(first).toBeVisible({ timeout: 30_000 });
      const arrivalIndex = await first.locator(":scope > :first-child").innerText();
      const badge = first.getByText(/^(call|ret) →$/);
      await expect(badge).toBeVisible();
      const arrival = await badge.innerText();
      // Only the *arrival* has this badge; filtering the input instructions
      // instead would discard the destination or tag the wrong next step.
      await filter.fill(arrival);
      await expect(first.locator(":scope > :first-child")).toHaveText(arrivalIndex);
      await expect(badge).toHaveText(arrival);
      await calls.click();
      await expect(panel.getByRole("button", { name: "Per instruction" })).toBeVisible();
      await expect(filter).toHaveValue(arrival);
      await filter.clear();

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
      await expect(filter).toHaveCount(0);
      await expect(page.locator(TRACE_LISTING_ROW)).toHaveCount(0);
      await expect(moduleRow).toBeVisible();

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });
});
