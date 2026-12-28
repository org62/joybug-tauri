import { test, expect } from "../helpers/test-fixtures";
import {
  createAndStartSession,
  cleanupSession,
  closeWindow,
  invoke,
  goToWindow,
  sessionRun,
} from "../helpers/session-helpers";
import {
  waitForPaused,
  waitForDisassemblyLoaded,
  configureMinimalStopSettings,
  restoreDefaultSettings,
  enableImagePatchLens,
  getPcAddress,
} from "../helpers/wait-helpers";
import {
  installEventCapture,
  disassembleFunction,
  FN_DISASM_EVENT,
} from "../helpers/event-helpers";
import { ASM_PANEL, ASM_ROW } from "../helpers/selectors";

test.describe("Image patch detection", () => {
  test("in-memory code differing from the on-disk image is flagged, hoverable, and restorable", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "Image Patch");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page);
      await installEventCapture(page, [FN_DISASM_EVENT]);
      await enableImagePatchLens(page);

      const rip = (await getPcAddress(page, sessionId))!;
      const ripHex = `0X${rip.toString(16).toUpperCase()}`;

      // Disassemble the current function and pick the instruction right after
      // RIP: adjacent to the PC (so it's rendered in the virtualized window) but
      // not the PC row itself (whose yellow highlight would outrank "patched").
      const insts = await disassembleFunction(page, sessionId, rip);
      const ripIdx = insts.findIndex((i) => i.address.toUpperCase() === ripHex);
      expect(ripIdx).toBeGreaterThanOrEqual(0);
      const targetIdx = ripIdx + 1 < insts.length ? ripIdx + 1 : ripIdx - 1;
      const target = insts[targetIdx];
      expect(target).toBeTruthy();
      // None of these disk-backed code instructions should read as patched yet.
      expect(target.is_patched ?? false).toBe(false);

      const targetAddrNum = parseInt(target.address, 16);
      const targetAddrHex = target.address; // "0x..." as the frontend uses it
      const originalMnemonic = target.mnemonic;
      const origFirstByte = parseInt(target.bytes.split(" ")[0], 16);
      // Flip the first byte so the in-memory bytes diverge from the image.
      const modifiedByte = origFirstByte ^ 0xff;

      // Raw memory write (no UI patch record) — exercises the image-diff path,
      // not the tracked-patch path.
      await invoke(page, "request_memory_write", {
        ...await sessionRun(page, sessionId),
        address: targetAddrNum,
        data: [modifiedByte],
      });

      // Re-disassemble; the target instruction must now be flagged with the
      // original bytes + disassembly attached.
      await expect(async () => {
        const fresh = await disassembleFunction(page, sessionId, rip);
        const t = fresh.find((i) => i.address.toUpperCase() === targetAddrHex.toUpperCase());
        expect(t?.is_patched).toBe(true);
        expect(t?.original_disasm).toBeTruthy();
        expect(t?.original_bytes).toBeTruthy();
      }).toPass({ timeout: 10_000 });

      // The raw write has no tracked patch event. Refresh the view explicitly;
      // test probes above return independent responses and cannot replace it.
      await page.locator(`${ASM_PANEL} button[title="Refresh"]`).click();
      const patchedRow = page.locator(`${ASM_ROW}[data-address="${targetAddrHex}"][data-patched]`);
      // Assert the resting tint separately: a branch-target hover takes
      // precedence over it without removing the patch or its context menu.
      await expect(patchedRow).toHaveAttribute("data-highlight", "patched", { timeout: 10_000 });

      // Hover shows the original instruction in a tooltip. Scope the locator to
      // the patch tooltip by its heading: operands render via TruncatedSymbol,
      // which mounts its own copy tooltip, so a bare getByRole("tooltip") is
      // ambiguous whenever the row's centre-point hover lands on an operand.
      // A refreshed listing may move under a stationary pointer. Re-approach
      // until Radix receives pointer movement on the patched row.
      const tooltip = page.getByRole("tooltip").filter({ hasText: "Original (on disk)" });
      await expect(async () => {
        await page.mouse.move(0, 0);
        await patchedRow.hover();
        await expect(tooltip).toBeVisible({ timeout: 1_500 });
      }).toPass({ timeout: 15_000, intervals: [50, 100] });
      await expect(tooltip).toContainText(originalMnemonic, { timeout: 5_000 });

      // Restore via the context menu → "Restore Original Bytes".
      await patchedRow.click({ button: "right" });
      const restoreItem = page.getByRole("menuitem", { name: "Restore Original Bytes" });
      await expect(restoreItem).toBeVisible({ timeout: 3_000 });
      await restoreItem.click();

      // The auto-refresh (patches-updated → re-request) should clear the flag.
      await expect(async () => {
        const fresh = await disassembleFunction(page, sessionId, rip);
        const t = fresh.find((i) => i.address.toUpperCase() === targetAddrHex.toUpperCase());
        expect(t?.is_patched ?? false).toBe(false);
        expect(t?.mnemonic).toBe(originalMnemonic);
      }).toPass({ timeout: 10_000 });

      await expect(patchedRow).toHaveCount(0, { timeout: 5_000 });

      await cleanupSession(page, sessionId);
    } finally {
      // No compare-image restore needed: the tauriPage fixture clears
      // localStorage (preserving only theme) after every test, so the toggled
      // setting can't leak into later specs.
      await restoreDefaultSettings(page);
    }
  });

  test("Image Patches window lists, filters, and restores image diffs", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "Image Patch Window");
      await waitForPaused(page, sessionId);
      await waitForDisassemblyLoaded(page);
      await installEventCapture(page, [FN_DISASM_EVENT]);

      // Same setup as above: flip one byte of a non-PC instruction so the
      // in-memory code diverges from the on-disk image.
      const rip = (await getPcAddress(page, sessionId))!;
      const ripHex = `0X${rip.toString(16).toUpperCase()}`;
      const insts = await disassembleFunction(page, sessionId, rip);
      const ripIdx = insts.findIndex((i) => i.address.toUpperCase() === ripHex);
      expect(ripIdx).toBeGreaterThanOrEqual(0);
      const target = insts[ripIdx + 1 < insts.length ? ripIdx + 1 : ripIdx - 1];
      const targetAddrNum = parseInt(target.address, 16);
      const origFirstByte = parseInt(target.bytes.split(" ")[0], 16);
      await invoke(page, "request_memory_write", {
        ...await sessionRun(page, sessionId),
        address: targetAddrNum,
        data: [origFirstByte ^ 0xff],
      });

      // A persisted dock layout may already have scanned before the write.
      await goToWindow(page, "Image Patches");
      const rescan = page.getByTitle("Rescan all modules");
      await expect(rescan).toBeEnabled({ timeout: 20_000 });
      await rescan.click();

      const row = page.locator('[data-testid="image-patch-row"]', { hasText: target.address });
      await expect(row).toHaveCount(1, { timeout: 15_000 });
      // The diff renders both sides: the original disassembly and both byte runs.
      await expect(row).toContainText(target.mnemonic);
      await expect(row).toContainText(target.bytes.split(" ")[0]);

      // Quick filter: a non-matching term hides the row and shows the empty state...
      const filter = page.getByPlaceholder("Filter by address or symbol");
      await filter.fill("zzzzzzzz");
      await expect(row).toHaveCount(0, { timeout: 5_000 });
      await expect(page.getByText("No matches")).toBeVisible({ timeout: 5_000 });
      // ...and an address fragment (case-insensitive) brings it back.
      await filter.fill(target.address.slice(-6).toLowerCase());
      await expect(row).toHaveCount(1, { timeout: 5_000 });
      await filter.fill("");

      // Restore from the row; patches-updated triggers a re-scan that clears it.
      await row.hover();
      await row.getByRole("button", { name: "Restore original bytes" }).click();
      await expect(
        page.locator('[data-testid="image-patch-row"]', { hasText: target.address }),
      ).toHaveCount(0, { timeout: 10_000 });
      await closeWindow(page, "Image Patches");

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });
});
