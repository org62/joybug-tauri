import { test, expect, navigateTo } from "../helpers/test-fixtures";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAndStartSession, fixtureExe, invoke } from "../helpers/session-helpers";
import { IS_WINDOWS, IMAGE_HEADER_GROUP } from "../helpers/launch-commands";
import { activeFile, closeActiveFile, dropFiles, leaf, openPe, pick } from "../helpers/pe-helpers";
import { ASM_PANEL, ASM_ROW, HEX_ADDRESS, SELECTED_ROW, hexPanelFor } from "../helpers/selectors";
import { assemblyViewport, expectAssemblyContext, expectAssemblyWheel, refreshUnderPointer } from "../helpers/assembly-viewport";
import { configureMinimalStopSettings, waitForPaused } from "../helpers/wait-helpers";
import type { Page } from "../helpers/test-fixtures";

async function gotoVa(page: Page, va: string) {
  const input = page.locator(`${ASM_PANEL} input`).first();
  await input.fill(va);
  await input.press("Enter");
}

/**
 * The offline image viewer on the suite's own fixture: a PE on Windows, an
 * ELF on Linux, through the same page and the same commands. The structure
 * tree, the file's sections and a disassembly of the entry point come out of
 * the file alone — no process, no debugger.
 */
test.describe("Static image viewer", () => {
  test("opens the echo fixture and shows its headers, sections and entry code", async ({
    tauriPage: page,
  }) => {
    const file = fixtureExe("echo_c");
    // Probe the backend first, then close the probe before opening the file
    // through the UI: a second pe_open must not replace a workspace buffer.
    // Compare the backend's decoded entry point with the UI listing below.
    const summary = await invoke(page, "pe_open", { path: file, base: null, pdbPath: null });
    const base = BigInt(summary.base);
    const entry = base + BigInt(summary.info.nt_headers.OptionalHeader.AddressOfEntryPoint);
    try {
      const names = summary.info.sections.map((s: { Name: number[] }) =>
        String.fromCharCode(...s.Name.filter((b: number) => b !== 0)),
      );
      expect(names).toContain(".text");
      expect(entry > base).toBe(true);
      const insns = await invoke(page, "pe_disassemble", { path: file, kind: "forward", va: `0x${entry.toString(16)}`, count: 8 });
      expect(insns.length).toBeGreaterThan(3);
      expect(insns.every((i: { mnemonic: string }) => i.mnemonic.length > 0)).toBe(true);
    } finally {
      await invoke(page, "pe_close", { path: file });
    }
    await openPe(page, file);
    await expect(page.getByText("Sections", { exact: false }).first()).toBeVisible();
    await expect(page.getByTestId("pe-arch-badge")).toBeVisible();
    await expect(page.getByTestId("pe-arch-badge")).toContainText(IS_WINDOWS ? /PE32/ : /ELF/);
    if (!IS_WINDOWS) {
      await page.getByRole("button", { name: "Symbol actions", exact: true }).click();
      await expect(page.getByRole("menuitem", { name: "Load PDB from file…", exact: true })).toHaveCount(0);
      await expect(page.getByRole("menuitem", { name: "Find symbols automatically", exact: true })).toBeEnabled();
      await page.keyboard.press("Escape");
    }

    await page.getByText("Disassembly", { exact: true }).first().click();
    await expect(async () => {
      expect((await assemblyViewport(page))?.rows.some((row) => row.address === entry)).toBe(true);
    }).toPass({ timeout: 10_000, intervals: [50, 100] });

    // Symbols: the fixture's own (PDB next to it on Windows, the ELF's table
    // on Linux) resolve `main`.
    await expect(async () => {
      const hits = await invoke(page, "pe_search_symbols", { path: file, pattern: "main", limit: 20 });
      expect(hits.some((h: { name: string }) => h.name === "main")).toBe(true);
    }).toPass({ timeout: 20_000, intervals: [50, 100, 250] });
  });

  test("interior VA and its predecessor stay visible after Refresh; wheel prepends on disk", async ({ tauriPage: page }) => {
    const file = fixtureExe("hello_c");
    await openPe(page, file);
    await pick(page, "pe-addr-mode", "VA");
    await page.getByText("Disassembly", { exact: true }).first().click();

    const symbols: { name: string; va: string }[] = await invoke(page, "pe_search_symbols", {
      path: file, pattern: "hello_c_marker", limit: 20,
    });
    const marker = symbols.find((s) => s.name === "hello_c_marker");
    expect(marker).toBeTruthy();
    const sample: { address: string }[] = await invoke(page, "pe_disassemble", {
      path: file, kind: "forward", va: marker!.va, count: 4,
    });
    expect(sample.length).toBe(4);
    const address = BigInt(sample[2].address);
    const context = { highlight: "selected", predecessor: BigInt(sample[1].address) } as const;
    await gotoVa(page, sample[2].address);
    await expectAssemblyContext(page, address, context);
    await refreshUnderPointer(page);
    await expectAssemblyContext(page, address, context);
    await expectAssemblyWheel(page, -1);
  });

  test("PE unwind alignment preserves a literal overlapping goto", async ({ tauriPage: page }) => {
    test.skip(!IS_WINDOWS, "Requires the MASM overlap fixture");
    const file = fixtureExe("overlap_asm");
    await openPe(page, file);
    await pick(page, "pe-addr-mode", "VA");
    await page.getByText("Disassembly", { exact: true }).first().click();
    const symbols: { name: string; va: string }[] = await invoke(page, "pe_search_symbols", {
      path: file, pattern: "overlap_fn", limit: 20,
    });
    const fn = symbols.find((s) => s.name === "overlap_fn");
    expect(fn).toBeTruthy();
    const address = BigInt(fn!.va);
    const hidden = `0x${(address + 3n).toString(16)}`;
    await gotoVa(page, hidden);
    const selected = page.locator(SELECTED_ROW);
    await expect(selected).toHaveAttribute("data-address", new RegExp(`^${hidden}$`, "i"));
    await expect(selected).toContainText("rdtsc");

    await gotoVa(page, fn!.va);
    await expect(selected).toHaveAttribute("data-address", new RegExp(`^${fn!.va}$`, "i"));
    const mov = `0x${(address + 1n).toString(16)}`;
    await expect(page.locator(`${ASM_ROW}[data-address="${mov}" i]`)).toContainText("movabs");
  });
});

const POLL = { timeout: 15_000, intervals: [50, 100] };
const dockTab = (page: Page, name: string) => page.locator(".dock-tab", { hasText: new RegExp(`^${name}$`) });
const hexPane = (page: Page) => page.locator(hexPanelFor("pe-hex"));
const pending = (page: Page) => hexPane(page).getByText("1 pending", { exact: true });
const byteCell = (page: Page, offset: number) => hexPane(page)
  .locator(`${HEX_ADDRESS}[data-address="${offset & ~15}"][data-unit-from="0"] + div span.cursor-pointer`).nth(offset & 15);
const workspaceSwitcher = (page: Page) => page.locator("header").getByRole("button", { name: "Switch session or file", exact: true });
const documentItem = (page: Page, file: string) => page.getByRole("menuitemradio", { name: file, exact: true });
const dirtyDialog = (page: Page, file: string) =>
  page.getByRole("dialog", { name: `Save changes to ${path.basename(file)}?`, exact: true });
const toolbarSave = (page: Page) => page.getByRole("main").getByRole("button", { name: "Save", exact: true });

function scratchImages() {
  const root = mkdtempSync(path.join(tmpdir(), "joybug-image-workspace-"));
  const copy = (directory: string, fixture: string, imageName = `same${IS_WINDOWS ? ".exe" : ""}`) => {
    mkdirSync(path.join(root, directory), { recursive: true });
    const result = path.join(root, directory, imageName);
    copyFileSync(fixture, result);
    return result;
  };
  return { copy, remove: () => rmSync(root, { recursive: true, force: true }) };
}

async function selectFile(page: Page, file: string) {
  await workspaceSwitcher(page).click();
  await documentItem(page, file).click();
  await expect(activeFile(page)).toHaveAttribute("title", file, POLL);
}

async function inspectFiles(page: Page, active: string, inactive: string) {
  const switcher = workspaceSwitcher(page);
  await expect(switcher).toContainText("+2");
  await switcher.click();
  await expect(page.getByRole("menuitem", { name: /^hello_c.*Paused$/ })).toBeVisible();
  await expect(page.getByRole("menuitemradio")).toHaveCount(2);
  await expect(documentItem(page, active)).toHaveAttribute("aria-checked", "true");
  await expect(documentItem(page, inactive)).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
}

/** Observe only rows that actually intersect the Hex viewport, not its overscan. */
async function visibleHexRows(page: Page) {
  return page.evaluate(({ panel, gutter }) => {
    const viewport = Array.from(document.querySelectorAll(`${panel} [data-slot="scroll-area-viewport"]`))
      .find((el) => el.clientHeight > 0 && el.querySelector(gutter));
    if (!viewport) return [];
    const bounds = viewport.getBoundingClientRect();
    return Array.from(viewport.querySelectorAll<HTMLElement>(gutter)).flatMap((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom ? [Number(row.dataset.address)] : [];
    });
  }, { panel: hexPanelFor("pe-hex"), gutter: HEX_ADDRESS });
}

async function gotoHex(page: Page, row: number) {
  await pick(page, "pe-addr-mode", "File offset");
  const input = hexPane(page).getByPlaceholder("Address or symbol...");
  await input.fill(`0x${row.toString(16)}`);
  await input.press("Enter");
  await expect(async () => expect(await visibleHexRows(page)).toContain(row)).toPass(POLL);
}

async function typeByte(page: Page, offset: number, digits: string) {
  const cell = byteCell(page, offset);
  await expect(cell).toBeVisible(POLL);
  await cell.click();
  for (const digit of digits) await page.keyboard.press(digit);
}

const byteText = (value: number) => value.toString(16).padStart(2, "0").toUpperCase();

async function stageByte(page: Page, offset: number, value: number) {
  await typeByte(page, offset, byteText(value));
  await expect(pending(page)).toBeVisible(POLL);
  await expect(byteCell(page, offset)).toHaveText(byteText(value));
}

async function moveListing(page: Page, index: number) {
  await pick(page, "pe-addr-mode", "VA");
  await expect(async () => expect((await assemblyViewport(page))?.rows.length ?? 0).toBeGreaterThan(index)).toPass(POLL);
  const at = (await assemblyViewport(page))!.rows[index].address;
  await gotoVa(page, `0x${at.toString(16)}`);
  await expectAssemblyContext(page, at, { highlight: "selected" });
  return at;
}

async function expectPositions(page: Page, assembly: bigint, hex: number, scrolledPast?: bigint) {
  await expect(async () => {
    const listing = await assemblyViewport(page);
    expect(listing?.rows.some((row) => row.address === assembly)).toBe(true);
    if (scrolledPast !== undefined) expect(listing!.rows[0].address).toBeGreaterThan(scrolledPast);
    expect(await visibleHexRows(page)).toContain(hex);
  }).toPass(POLL);
}

test.describe("Image workspace", () => {
  test("same-name images keep independent views, drafts and navigation history", async ({ tauriPage: page }) => {
    test.setTimeout(90_000);
    const scratch = scratchImages();
    const name = `same-name-image-${"long-".repeat(8)}sample${IS_WINDOWS ? ".exe" : ""}`;
    const a = scratch.copy("a", fixtureExe("hello_c"), name);
    const b = scratch.copy("b", fixtureExe("echo_c"), name);
    const offsetA = 0x310;
    const offsetB = 0x9b0;
    // One hex digit stays in the cell until switching focus; blur must stage it.
    const digit = readFileSync(a)[offsetA] === 0xa ? "b" : "a";
    try {
      await configureMinimalStopSettings(page);
      const session = await createAndStartSession(page, "hello_c", `"${fixtureExe("hello_c")}" viewer`);
      await waitForPaused(page, session);
      await navigateTo(page, "/pe");
      const main = page.getByRole("main");
      await main.getByRole("button", { name: "Open…", exact: true }).click();
      const open = page.getByRole("dialog", { name: "Open PE File" });
      await open.getByPlaceholder("Path to .exe / .dll").fill(a);
      await expect(open.getByPlaceholder("auto: same-named PDB next to the file")).toBeVisible();
      await open.getByRole("button", { name: "Open", exact: true }).click();
      await expect(activeFile(page)).toHaveAttribute("title", a, POLL);

      const captionClose = page.locator("header").getByRole("button", { name: "Close window", exact: true });
      const viewport = await page.windowSize();
      try {
        await page.setViewportSize({ ...viewport, width: 760 });
        expect(await captionClose.evaluate((button) => button.getBoundingClientRect().right))
          .toBeLessThanOrEqual(760);
      } finally {
        await page.setViewportSize(viewport);
      }

      await gotoHex(page, offsetA);
      const selectedA = await moveListing(page, 6);
      await refreshUnderPointer(page);
      await expectAssemblyContext(page, selectedA, { highlight: "selected" });
      // WebView wheel delivery can advance only part of a pulse at an edge.
      // Send bounded gestures until the selected instruction has scrolled off.
      let pulses = 0;
      await expect(async () => {
        const top = (await assemblyViewport(page))!.rows[0].address;
        if (top <= selectedA && pulses++ < 8) await page.mouse.wheel(0, 360);
        expect(top).toBeGreaterThan(selectedA);
      }).toPass(POLL);
      const anchorA = (await assemblyViewport(page))!.rows[0].address;
      await dockTab(page, "Strings").click();
      await typeByte(page, offsetA, digit);
      await openPe(page, b);
      await inspectFiles(page, b, a);
      const header = page.locator("header[data-tauri-drag-region]");
      await expect(header).toHaveCount(1);
      const liveSession = header.locator(`button[data-active-session="${session}"][data-active-session-status="Paused"]`);
      await expect(main.getByRole("button", { name: "Save As…", exact: true })).toBeEnabled();
      const toolbar = main.getByRole("group", { name: "Image viewer controls" });
      const windows = toolbar.getByRole("button", { name: "Windows", exact: true });
      const rightGap = await windows.evaluate((button) => {
        const bar = button.closest<HTMLElement>('[role="group"]')!;
        const innerRight = bar.getBoundingClientRect().left + bar.clientLeft + bar.clientWidth
          - parseFloat(getComputedStyle(bar).paddingRight);
        return Math.abs(innerRight - button.getBoundingClientRect().right);
      });
      expect(rightGap).toBeLessThan(1);
      await windows.click();
      await expect(page.getByRole("menuitemcheckbox", { name: "Structures", exact: true })).toBeVisible();
      await expect(page.getByRole("menuitemcheckbox", { name: "Hex", exact: true })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: /^(Process|Debug)$/ })).toHaveCount(0);
      await page.keyboard.press("Escape");

      await gotoHex(page, offsetB);
      const anchorB = await moveListing(page, 12);
      expect(anchorB).not.toBe(anchorA);
      await pick(page, "pe-addr-mode", "RVA");
      await dockTab(page, "Symbols").click();
      await dropFiles(page, [`${path.dirname(a)}/./${path.basename(a)}`]);
      await expect(activeFile(page)).toHaveAttribute("title", a, POLL);
      await expect(activeFile(page)).toHaveAttribute("aria-describedby");
      await expect(activeFile(page)).toContainText("(modified)");
      await expect(dockTab(page, "Strings")).toHaveClass(/dock-tab-active/);
      await expect(page.getByTestId("pe-addr-mode")).toHaveText("VA");
      await expectPositions(page, anchorA, offsetA, selectedA);
      await expect(pending(page)).toBeVisible();
      await expect(byteCell(page, offsetA)).toHaveText(`0${digit.toUpperCase()}`);

      // Switching files in the viewer records one document departure.
      await selectFile(page, b);
      await expect(dockTab(page, "Symbols")).toHaveClass(/dock-tab-active/);
      await expect(page.getByTestId("pe-addr-mode")).toHaveText("RVA");
      await expectPositions(page, anchorB, offsetB);
      await page.keyboard.press("Alt+ArrowLeft");
      await expect(activeFile(page)).toHaveAttribute("title", a, POLL);
      await expectPositions(page, anchorA, offsetA, selectedA);
      await page.keyboard.press("Alt+ArrowRight");
      await expect(activeFile(page)).toHaveAttribute("title", b, POLL);
      await expectPositions(page, anchorB, offsetB);

      await workspaceSwitcher(page).click();
      await page.getByRole("menuitem", { name: /^hello_c.*Paused$/ }).click();
      await page.waitForURL(new RegExp(`/session/${session}$`));
      await expect(liveSession).toContainText("hello_c");
      await expect(main.locator('[data-session-status="Paused"]')).toBeVisible();
      await workspaceSwitcher(page).click();
      await expect(documentItem(page, a)).toHaveAttribute("aria-checked", "false");
      await expect(documentItem(page, b)).toHaveAttribute("aria-checked", "false");
      await documentItem(page, a).click();
      await page.waitForURL(/\/pe$/);
      await expect(activeFile(page)).toHaveAttribute("title", a, POLL);
      await expect(dockTab(page, "Strings")).toHaveClass(/dock-tab-active/);
      await expectPositions(page, anchorA, offsetA, selectedA);
      await page.keyboard.press("Alt+ArrowLeft");
      await page.waitForURL(new RegExp(`/session/${session}$`));
      await expect(liveSession).toBeVisible();
      await page.keyboard.press("Alt+ArrowRight");
      await expect(activeFile(page)).toHaveAttribute("title", a, POLL);
      await expectPositions(page, anchorA, offsetA, selectedA);

      await selectFile(page, b);
      await navigateTo(page, "/logs");
      const logs = page.getByRole("heading", { name: "Application Logs" });
      await expect(logs).toBeVisible();
      // Activate A on a second visit, so Back through Logs has to activate B
      // even though the workspace most recently had A selected.
      await selectFile(page, a);
      await page.waitForURL(/\/pe$/);
      await page.keyboard.press("Alt+ArrowLeft");
      await expect(logs).toBeVisible();
      await page.keyboard.press("Alt+ArrowLeft");
      await expect(activeFile(page)).toHaveAttribute("title", b, POLL);
      await expect(dockTab(page, "Symbols")).toHaveClass(/dock-tab-active/);
      await expectPositions(page, anchorB, offsetB);
      await page.keyboard.press("Alt+ArrowRight");
      await expect(logs).toBeVisible();
      await page.keyboard.press("Alt+ArrowRight");
      await expect(activeFile(page)).toHaveAttribute("title", a, POLL);
      await expect(dockTab(page, "Strings")).toHaveClass(/dock-tab-active/);
      await expectPositions(page, anchorA, offsetA, selectedA);
      await selectFile(page, b);
      await closeActiveFile(page);
      await expect(activeFile(page)).toHaveAttribute("title", a, POLL);
      await expect(toolbar.getByRole("button", { name: "Close file", exact: true })).toBeFocused();
      await closeActiveFile(page);
      await dirtyDialog(page, a).getByRole("button", { name: "Discard", exact: true }).click();
      await expect(activeFile(page)).toHaveCount(0);
      await expect(main.locator(".dock-tabpane-active").getByText("No file open", { exact: true }).first()).toBeVisible();
      const openFile = toolbar.getByRole("button", { name: "Open…", exact: true });
      await expect(openFile).toBeEnabled();
      await expect(openFile).toBeFocused();
      await expect(windows).toBeEnabled();
      await expect(liveSession).not.toHaveAttribute("aria-haspopup");
      await liveSession.click();
      await page.waitForURL(new RegExp(`/session/${session}$`));
      await expect(main.locator('[data-session-status="Paused"]')).toBeVisible();
    } finally {
      scratch.remove();
    }
  });

  test("close Cancel preserves a draft; close Save writes only its document", async ({ tauriPage: page }) => {
    const scratch = scratchImages();
    const a = scratch.copy("a", fixtureExe("hello_c"));
    const b = scratch.copy("b", fixtureExe("echo_c"));
    const offset = 0x310;
    const originalA = readFileSync(a);
    const originalB = readFileSync(b);
    const changed = originalA[offset] ^ 0xff;
    try {
      await openPe(page, a);
      await gotoHex(page, offset);
      await stageByte(page, offset, changed);
      await openPe(page, b);
      await selectFile(page, a);
      await closeActiveFile(page);
      const confirm = dirtyDialog(page, a);
      await expect(confirm.getByText(a, { exact: true })).toBeVisible();
      await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(confirm).toBeHidden();
      await expect(activeFile(page)).toHaveAttribute("title", a);
      await expect(pending(page)).toBeVisible();
      await expect(byteCell(page, offset)).toHaveText(byteText(changed));
      expect(readFileSync(a).equals(originalA)).toBe(true);
      // Closing the pane must not hide this document's unsaved bytes from Save.
      await dockTab(page, "Hex").locator(".dock-tab-close-btn").click();
      await expect(hexPane(page)).toBeHidden();

      await closeActiveFile(page);
      await confirm.getByRole("button", { name: "Save", exact: true }).click();
      await expect(activeFile(page)).toHaveAttribute("title", b, POLL);
      originalA[offset] = changed;
      expect(readFileSync(a).equals(originalA)).toBe(true);
      expect(readFileSync(b).equals(originalB)).toBe(true);
    } finally {
      scratch.remove();
    }
  });

  test("dirty rebase Cancel keeps applied bytes; Discard never writes them to disk", async ({ tauriPage: page }) => {
    const scratch = scratchImages();
    const file = scratch.copy("image", fixtureExe("hello_c"));
    const offset = 0x310;
    const original = readFileSync(file);
    const value = original[offset] ^ 0xff;
    try {
      await openPe(page, file);
      await gotoHex(page, offset);
      const address = await moveListing(page, 4);
      await stageByte(page, offset, value);
      await hexPane(page).locator('button[title="Apply changes"]').click();
      await expect(pending(page)).toBeHidden();
      await expect(toolbarSave(page)).toBeEnabled();

      await navigateTo(page, `/pe?path=${encodeURIComponent(file)}&base=0x700000000`);
      const confirm = dirtyDialog(page, file);
      await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(confirm).toBeHidden();
      await page.waitForURL(/\/pe$/);
      await expectPositions(page, address, offset);
      await expect(byteCell(page, offset)).toHaveText(byteText(value));
      await closeActiveFile(page);
      await confirm.getByRole("button", { name: "Discard", exact: true }).click();
      await expect(confirm).toBeHidden();
      await expect(activeFile(page)).toHaveCount(0, POLL);
      await expect(page.getByText("No file open", { exact: true }).first()).toBeVisible();
      expect(readFileSync(file).equals(original)).toBe(true);
    } finally {
      scratch.remove();
    }
  });

  test("a failed close-save leaves the buffer open and editable", async ({ tauriPage: page }) => {
    const scratch = scratchImages();
    const file = scratch.copy("doomed", fixtureExe("echo_c"));
    const offset = 0x310;
    const original = readFileSync(file)[offset];
    try {
      await openPe(page, file);
      await gotoHex(page, offset);
      await stageByte(page, offset, original ^ 0xff);
      rmSync(path.dirname(file), { recursive: true });
      await closeActiveFile(page);
      const confirm = dirtyDialog(page, file);
      await confirm.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText(/(?:failed|unable|could not).*sav|sav.*(?:failed|error)/i).first()).toBeVisible(POLL);
      await expect(confirm).toBeHidden();
      await expect(activeFile(page)).toHaveAttribute("title", file);
      await expect(toolbarSave(page)).toBeEnabled();
      await expect(byteCell(page, offset)).toHaveText(byteText(original ^ 0xff));
      await stageByte(page, offset, original ^ 0x55);
    } finally {
      scratch.remove();
    }
  });

  test("a newer structure edit supersedes the draft for that field", async ({ tauriPage: page }) => {
    test.skip(!IS_WINDOWS, "Symbolic header edits apply to PE images");
    const scratch = scratchImages();
    const file = scratch.copy("image", fixtureExe("hello_c"));
    try {
      await openPe(page, file);
      const [offset] = await invoke(page, "pe_field_span", { path: file, field: "opt.Subsystem" });
      const original = readFileSync(file).readUInt16LE(offset);
      const [next, option] = original === 2 ? [3, /Windows CUI/] as const : [2, /Windows GUI/] as const;
      await gotoHex(page, offset & ~15);
      await stageByte(page, offset, 0xaa);

      const subsystem = leaf(page, "Subsystem").getByRole("combobox");
      await subsystem.click();
      await page.getByRole("option", { name: option }).click();
      await expect(subsystem).toContainText(option);
      await expect(pending(page)).toBeHidden();
      await expect(byteCell(page, offset)).toHaveText(byteText(next));
      await toolbarSave(page).click();
      await expect(async () => expect(readFileSync(file).readUInt16LE(offset)).toBe(next)).toPass(POLL);
    } finally {
      scratch.remove();
    }
  });

  test("loads a matching local PDB in place and rejects a replacement executable's PDB", async ({ tauriPage: page }) => {
    test.skip(!IS_WINDOWS, "Explicit PDB loading applies to PE images");
    test.setTimeout(70_000);
    const fixtures = path.dirname(fixtureExe("echo_c"));
    const scratch = scratchImages();
    const a = scratch.copy("image", path.join(fixtures, "deferred_c.dll"), "symbols.dll");
    const b = scratch.copy("other", fixtureExe("echo_c"));
    const matching = scratch.copy("debug", path.join(fixtures, "deferred_c.pdb"), "matching.pdb");
    const wrong = scratch.copy("debug", path.join(fixtures, "echo_c.pdb"), "wrong.pdb");
    const offset = 0x310;
    const original = readFileSync(a);
    const value = original[offset] ^ 0xff;
    const symbol = "deferred_private";
    const menu = page.getByRole("main").getByRole("button", { name: "Symbol actions", exact: true });
    const pdbInput = page.getByRole("dialog").getByLabel("PDB path", { exact: true });
    const load = page.getByRole("dialog").getByRole("button", { name: "Load", exact: true });
    const openPdb = async (file: string) => {
      await menu.click();
      await page.getByRole("menuitem", { name: "Load PDB from file…", exact: true }).click();
      await pdbInput.fill(file);
    };
    const findPrivate = async () => {
      const hits: { name: string; va: string }[] = await invoke(page, "pe_search_symbols", { path: a, pattern: symbol, limit: 20 });
      return hits.find((hit) => hit.name === symbol)?.va;
    };
    try {
      const count = page.getByRole("menu").getByText(/^(?:[\d,. ]+ symbols|No symbols loaded)$/i);
      await openPe(page, a);
      expect(await findPrivate()).toBeUndefined();
      await gotoHex(page, offset);
      await moveListing(page, 4);
      await stageByte(page, offset, value);
      await openPe(page, b);
      await menu.click();
      const countB = await count.innerText();
      await page.keyboard.press("Escape");
      await selectFile(page, a);
      await dockTab(page, "Symbols").click();
      const privateResult = page.locator(`[data-testid="symbol-name"][data-full-text$="!${symbol}"]`).first();
      await expect(privateResult).toHaveCount(0);
      await openPdb(matching);
      await load.click();
      await expect(pdbInput).toBeHidden(POLL);

      const search = page.getByPlaceholder("Search symbols…");
      await search.fill(symbol);
      await search.press("Enter");
      await expect(privateResult).toBeVisible(POLL);
      const target = await findPrivate();
      expect(target).toBeTruthy();
      await gotoVa(page, target!);
      await expectAssemblyContext(page, BigInt(target!), { highlight: "selected" });
      const anchor = (await assemblyViewport(page))!.rows[0].address;
      await menu.click();
      const installedCount = await count.innerText();
      await expect(page.getByRole("menuitem", { name: "Find symbols automatically", exact: true })).toBeEnabled();
      await page.keyboard.press("Escape");

      // The path now names echo_c on disk; its PDB matches those bytes but not
      // the still-open deferred_c buffer. A failed replacement keeps the table.
      copyFileSync(fixtureExe("echo_c"), a);
      await openPdb(wrong);
      await load.click();
      await expect(page.getByRole("dialog").getByRole("alert")).toContainText("PDB GUID/age mismatch", POLL);
      await expect(pdbInput).toHaveValue(wrong);
      expect(await findPrivate()).toBe(target);
      await pdbInput.fill(matching);
      await load.click();
      await expect(pdbInput).toBeHidden(POLL);
      await expect(search).toHaveValue(symbol);
      await expect(privateResult).toBeVisible(POLL);
      await expectPositions(page, anchor, offset);
      await expect(pending(page)).toBeVisible();
      await expect(byteCell(page, offset)).toHaveText(byteText(value));
      await menu.click();
      await expect(count).toHaveText(installedCount);
      await page.keyboard.press("Escape");
      await selectFile(page, b);
      await expect(toolbarSave(page)).toBeDisabled();
      await menu.click();
      await expect(count).toHaveText(countB);
      await page.keyboard.press("Escape");
      expect(readFileSync(b).equals(readFileSync(fixtureExe("echo_c")))).toBe(true);
    } finally {
      scratch.remove();
    }
  });
});
