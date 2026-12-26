import { execFileSync } from "node:child_process";
import {
  closeSync, copyFileSync, fstatSync, ftruncateSync, mkdtempSync, openSync, readSync,
  rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, navigateTo, type Locator, type Page } from "../helpers/test-fixtures";
import { IS_WINDOWS, fixtureExe } from "../helpers/launch-commands";
import { closeActiveFile, dropFiles, leaf, openPe, pick } from "../helpers/pe-helpers";
import { HEX_ADDRESS, HEX_OFFSET_ORIGIN, hexPanelFor } from "../helpers/selectors";
import {
  cleanupSession, contextSp, createAndStartSession, goToWindow, invoke, openMemoryHexPanel,
  resetDockLayout, rowAddress, runPaletteCommand, sessionRun,
} from "../helpers/session-helpers";
import { configureMinimalStopSettings, waitForPaused, waitForSymbolVa } from "../helpers/wait-helpers";

const POLL = { timeout: 15_000, intervals: [50, 100] };
const BOUNDARY = 0x100000000n;
const SIZE = BOUNDARY + 0x1000n;
const LOW = 0x20n;
const HIGH = BOUNDARY + LOW;

// Only the positioned Node calls take numbers. All these known positions fit
// exactly in a JS number, but their low 32 bits deliberately collide.
function sparseFile(file: string) {
  if (IS_WINDOWS) execFileSync(fixtureExe("sparse_file_c"), [file], { stdio: "inherit" });
  const fd = openSync(file, IS_WINDOWS ? "r+" : "wx+");
  try {
    if (!IS_WINDOWS) {
      // Probe a small hole before asking this filesystem for a multi-GiB one.
      ftruncateSync(fd, 1024 * 1024);
      const stat = fstatSync(fd);
      if (stat.blocks * 512 >= stat.size) throw new Error(`E2E needs a sparse-capable temp filesystem: ${file}`);
    }
    ftruncateSync(fd, Number(SIZE));
    const put = (offset: bigint, ...bytes: number[]) => {
      expect(writeSync(fd, Buffer.from(bytes), 0, bytes.length, Number(offset))).toBe(bytes.length);
    };
    put(LOW - 1n, 0x11, 0x42, 0x13);
    put(BOUNDARY - 1n, 0x7e, 0x81);
    put(HIGH - 1n, 0x31, 0xa5, 0x33);
    put(SIZE - 1n, 0xef);
  } finally {
    closeSync(fd);
  }
}

function diskBytes(file: string, offset: bigint, count: number) {
  const fd = openSync(file, "r");
  try {
    const bytes = Buffer.alloc(count);
    expect(readSync(fd, bytes, 0, count, Number(offset))).toBe(count);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function checkSparseFile(file: string, high: number) {
  expect(statSync(file, { bigint: true }).size).toBe(SIZE);
  expect([...diskBytes(file, LOW - 1n, 3)]).toEqual([0x11, 0x42, 0x13]);
  expect([...diskBytes(file, BOUNDARY - 1n, 2)]).toEqual([0x7e, 0x81]);
  expect([...diskBytes(file, HIGH - 1n, 3)]).toEqual([0x31, high, 0x33]);
  expect(diskBytes(file, SIZE - 1n, 1)[0]).toBe(0xef);
}

const raw = (page: Page) => page.getByTestId("raw-hex");
const button = (root: Locator, name: string) => root.getByRole("button", { name, exact: true });
const menuItem = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });
const input = (grid: Locator) => grid.getByPlaceholder(/^(File offset|Address)/);
const mark = (grid: Locator) => grid.getByTestId("hex-selection-start");
const address = (value: bigint) => `0x${value.toString(16)}`;
const full = (value: bigint) => `0x${value.toString(16).padStart(16, "0").toUpperCase()}`;
const cell = (grid: Locator, offset: bigint, ascii = false) =>
  grid.locator(`[data-testid="${ascii ? "hex-ascii" : "hex-byte"}"][data-address="${address(offset)}"]`);

async function visitEditor(page: Page) {
  await page.locator("header").getByRole("link", { name: "Hex Editor", exact: true }).click();
  await expect(button(raw(page), "Open…")).toBeVisible(POLL);
}

async function openRaw(page: Page, file: string) {
  await dropFiles(page, [file]);
  await expect(raw(page).getByTestId("raw-hex-path")).toHaveText(file, POLL);
  await expect(raw(page).getByText(`${statSync(file).size} bytes`, { exact: true })).toBeVisible();
}

async function decide(page: Page, file: string, answer: "Save" | "Discard" | "Cancel") {
  const prompt = page.getByRole("dialog", { name: `Save changes to ${path.basename(file)}?`, exact: true });
  await expect(prompt.getByText(file, { exact: true })).toBeVisible();
  await button(prompt, answer).click();
  await expect(prompt).toBeHidden();
}

// A raw document survives route changes, including a failed assertion on another
// route. Retire it through the UI before deleting its scratch directory.
async function withEditor(page: Page, run: (dir: string, grid: Locator) => Promise<void>) {
  await visitEditor(page);
  const host = raw(page);
  const empty = host.getByText("No file open", { exact: true });
  await expect(empty).toBeVisible();
  const dir = mkdtempSync(path.join(tmpdir(), "joybug-hex-"));
  try {
    await run(dir, host.getByTestId("hex-panel"));
  } finally {
    try {
      const prompt = page.getByRole("dialog", { name: /^Save changes to / });
      if (!await host.isVisible() && !await prompt.isVisible()) await visitEditor(page);
      await expect(async () => {
        if (await prompt.isVisible()) await button(prompt, "Cancel").click();
        if (!await host.isVisible()) await visitEditor(page);
        expect(await button(host, "Open…").isEnabled()).toBe(true);
      }).toPass(POLL);
      if (await host.getByTestId("raw-hex-path").count()) {
        await button(host, "Close file").click();
        await expect(async () => expect(await empty.isVisible() || await prompt.isVisible()).toBe(true)).toPass(POLL);
        if (await prompt.isVisible()) await button(prompt, "Discard").click();
        await expect(empty).toBeVisible(POLL);
      }
      await navigateTo(page, "/");
      await expect(host).toBeHidden();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// An overscan cell has a nonempty bounding box, but clicking it can scroll the
// list and change the page we meant to test. Wait for its actual hit point.
async function visiblePoint(target: Locator) {
  let point!: { x: number; y: number };
  await expect(async () => {
    const hit = await target.evaluateAll(([el]) => {
      const viewport = el?.closest('[data-slot="scroll-area-viewport"]');
      if (!viewport) return null;
      const bounds = viewport.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2);
      const y = Math.round(r.top + r.height / 2);
      if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) return null;
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    });
    if (!hit) throw new Error(`${target} is not in the Hex viewport`);
    point = hit;
  }).toPass(POLL);
  return point;
}

async function submit(grid: Locator, value: bigint) {
  const field = input(grid);
  await field.fill(address(value));
  await field.press("Enter");
}

async function jump(grid: Locator, value: bigint, offset = value) {
  await submit(grid, value);
  const target = cell(grid, offset);
  await visiblePoint(target);
  await expect(target).toHaveAttribute("data-selected", "true");
}

async function expectRange(grid: Locator, start: bigint, end: bigint, format = full) {
  const selection = grid.getByTestId("hex-selection");
  const count = (start < end ? end - start : start - end) + 1n;
  await expect(selection).toContainText(new RegExp(`\\b${count} ${count === 1n ? "byte" : "bytes"}\\b`));
  await expect(selection).toContainText(format(start));
  if (end !== start) await expect(selection).toContainText(format(end));
  await expect(mark(grid)).toHaveCount(0);
}

async function contextMenu(page: Page, target: Locator) {
  const { x, y } = await visiblePoint(target);
  await page.mouse.click(x, y, { button: "right" });
}

async function choose(page: Page, target: Locator, action: string) {
  await contextMenu(page, target);
  await menuItem(page, action).click();
}

async function start(page: Page, grid: Locator, offset: bigint, ascii = false) {
  await choose(page, cell(grid, offset, ascii), "Mark selection start");
  await expect(mark(grid)).toContainText(full(offset));
}

async function noStart(page: Page, grid: Locator, offset: bigint) {
  await expect(mark(grid)).toHaveCount(0);
  await contextMenu(page, cell(grid, offset));
  await expect(menuItem(page, "Mark selection end")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(menuItem(page, "Mark selection end")).toBeHidden();
}

async function typeByte(page: Page, grid: Locator, offset: bigint, digits: string) {
  const target = cell(grid, offset);
  await visiblePoint(target);
  await target.click();
  for (const digit of digits) await page.keyboard.press(digit);
  await expect(target).toHaveText(digits.toUpperCase().padEnd(2, "_"));
}

// Real webview paste avoids the separate permission for clipboard.readText().
// Compare verbatim: the web-first text matchers normalize whitespace.
async function expectClipboard(grid: Locator, expected: string) {
  const field = input(grid);
  await field.clear();
  await field.press("Control+v");
  await expect.poll(async () => (await field.inputValue()).length, POLL).toBe(expected.length);
  expect(await field.inputValue()).toBe(expected);
  await field.clear();
}

async function copy(page: Page, grid: Locator, offset: bigint, kind: "Text" | "Hex", expected: string) {
  await choose(page, cell(grid, offset), `Copy ${kind}`);
  await expect(page.getByText(new RegExp(`^Copied \\d+ bytes? as ${kind.toLowerCase()}$`)).first()).toBeVisible(POLL);
  await expectClipboard(grid, expected);
}

test.describe("Standalone Hex Editor", () => {
  test("seeks on both sides of 4 GiB and saves a high byte without touching its low alias", async ({ tauriPage: page }) => {
    await withEditor(page, async (dir, grid) => {
      const file = path.join(dir, "sparse.bin");
      sparseFile(file);
      await openRaw(page, file);
      await jump(grid, LOW);
      await expect(cell(grid, LOW)).toHaveText("42");
      await jump(grid, 0x80000000n);
      await expect(cell(grid, 0x80000000n)).toHaveText("00");
      await jump(grid, BOUNDARY - 1n);
      await expect(cell(grid, BOUNDARY - 1n)).toHaveText("7E");
      await visiblePoint(cell(grid, BOUNDARY));
      await expect(cell(grid, BOUNDARY)).toHaveText("81");
      await jump(grid, BOUNDARY);
      await expectRange(grid, BOUNDARY, BOUNDARY);
      await jump(grid, SIZE - 1n);
      await expect(cell(grid, SIZE - 1n)).toHaveText("EF");
      await input(grid).fill("-1");
      await input(grid).press("Enter");
      await expect(page.getByText("Result is negative", { exact: true }).first()).toBeVisible();
      await visiblePoint(cell(grid, SIZE - 1n));
      await expectRange(grid, SIZE - 1n, SIZE - 1n);
      await submit(grid, SIZE);
      await expect(page.getByText("Offset is outside the file").first()).toBeVisible();
      await visiblePoint(cell(grid, SIZE - 1n));
      await expectRange(grid, SIZE - 1n, SIZE - 1n);
      await expect(cell(grid, SIZE)).toHaveCount(0);

      await jump(grid, HIGH);
      await expect(cell(grid, HIGH)).toHaveText("A5");
      await typeByte(page, grid, HIGH, "5a");
      const modified = raw(page).getByText("Modified", { exact: true });
      await expect(modified).toBeVisible();
      checkSparseFile(file, 0xa5);
      await page.locator("header").getByRole("link", { name: "Logs", exact: true }).click();
      const logs = page.getByRole("heading", { name: "Application Logs" });
      await expect(logs).toBeVisible();
      await button(page.locator("header"), "Close window").click();
      await decide(page, file, "Cancel");
      await expect(logs).toBeVisible();
      await visitEditor(page);
      await expect(modified).toBeVisible();
      await visiblePoint(cell(grid, HIGH));
      await expect(cell(grid, HIGH)).toHaveText("5A");
      checkSparseFile(file, 0xa5);
      await button(raw(page), "Save").click();
      await expect(modified).toBeHidden();
      checkSparseFile(file, 0x5a);
      await start(page, grid, HIGH);
      await closeActiveFile(page);
      await expect(raw(page).getByText("No file open", { exact: true })).toBeVisible();
      await openRaw(page, file);
      await jump(grid, HIGH);
      await expect(cell(grid, HIGH)).toHaveText("5A");
      await noStart(page, grid, HIGH);
    });
  });

  test("inclusive marks survive scrolling and a 4 GiB jump in both directions without copying a prefix", async ({ tauriPage: page }) => {
    await withEditor(page, async (dir, grid) => {
      const file = path.join(dir, "range.bin");
      sparseFile(file);
      await openRaw(page, file);
      await jump(grid, LOW);
      await cell(grid, LOW).click();
      await copy(page, grid, LOW, "Hex", "42");
      await start(page, grid, LOW);
      const point = await visiblePoint(cell(grid, LOW));
      await page.mouse.move(point.x, point.y);
      let pulses = 0;
      await expect(async () => {
        const first = await grid.locator(HEX_ADDRESS).evaluateAll((rows) => {
          const top = rows[0]?.closest('[data-slot="scroll-area-viewport"]')?.getBoundingClientRect().top;
          return top === undefined ? null : rows.find(r => r.getBoundingClientRect().top >= top)?.dataset.address;
        });
        if (BigInt(first ?? 0) < 0x1000n && pulses++ < 12) await page.mouse.wheel(0, 5200);
        expect(BigInt(first ?? 0)).toBeGreaterThanOrEqual(0x1000n);
      }).toPass(POLL);
      await expect(mark(grid)).toContainText(full(LOW));
      await jump(grid, HIGH);
      await expect(mark(grid)).toContainText(full(LOW));
      // Bring part of the previous page into view too, so the visual check
      // includes selected bytes on both sides of the 32-bit boundary.
      await jump(grid, BOUNDARY - 0x100n);
      await visiblePoint(cell(grid, HIGH));
      await cell(grid, HIGH).click();
      await choose(page, cell(grid, HIGH), "Mark selection end");
      await expectRange(grid, LOW, HIGH);
      await expect(cell(grid, BOUNDARY - 1n)).toHaveAttribute("data-selected", "true");
      await expect(cell(grid, HIGH - 1n)).toHaveAttribute("data-selected", "true");
      await expect(cell(grid, HIGH)).toHaveAttribute("data-selected", "true");
      await expect(cell(grid, HIGH + 1n)).toHaveAttribute("data-selected", "false");
      await expect(cell(grid, HIGH, true)).toHaveAttribute("data-selected", "true");
      await page.screenshot("e2e/results/standalone-hex.png");
      await choose(page, cell(grid, HIGH), "Copy Hex");
      await expect(page.getByText(/1 MiB/).first()).toBeVisible();
      await expectClipboard(grid, "42");

      await start(page, grid, HIGH, true);
      await jump(grid, 0n);
      await choose(page, cell(grid, LOW, true), "Mark selection end");
      await expectRange(grid, HIGH, LOW);
      await expect(cell(grid, LOW - 1n)).toHaveAttribute("data-selected", "false");
      await expect(cell(grid, LOW)).toHaveAttribute("data-selected", "true");
      await expect(cell(grid, LOW + 1n, true)).toHaveAttribute("data-selected", "true");
      await start(page, grid, LOW);
      await start(page, grid, LOW + 1n, true);
      await choose(page, cell(grid, LOW + 1n), "Mark selection end");
      await expectRange(grid, LOW + 1n, LOW + 1n);
      await expect(cell(grid, LOW)).toHaveAttribute("data-selected", "false");
      await start(page, grid, LOW);
      await page.keyboard.press("Escape");
      await noStart(page, grid, LOW);
    });
  });

  test("Copy Text and Hex read the full off-window selection, including a staged first page", async ({ tauriPage: page }) => {
    await withEditor(page, async (dir, grid) => {
      const file = path.join(dir, "copy.bin");
      const bytes = Buffer.alloc(40 * 1024 + 7, 0x2b);
      for (let i = 0; i < bytes.length; i += 4096) bytes[i] = 65 + i / 4096;
      bytes[bytes.length - 1] = 0x21;
      writeFileSync(file, bytes);
      await openRaw(page, file);
      const first = 3n;
      const last = BigInt(bytes.length - 1);
      await typeByte(page, grid, 7n, "5a");
      await start(page, grid, first);
      await jump(grid, last);
      await choose(page, cell(grid, last), "Mark selection end");
      await expectRange(grid, first, last);
      bytes[7] = 0x5a;
      const selected = bytes.subarray(Number(first));
      await copy(page, grid, last, "Text", selected.toString("ascii"));
      await copy(page, grid, last, "Hex", selected.toString("hex").toUpperCase().match(/../g)!.join(" "));
      await expectRange(grid, first, last);
      await visiblePoint(cell(grid, last));
      expect(diskBytes(file, 7n, 1)[0]).toBe(0x2b);
      await button(raw(page), "Discard").click();
      await jump(grid, 7n);
      await expect(cell(grid, 7n)).toHaveText("2B");
    });
  });

  test("drag, Shift and dirty decisions at an odd EOF; failed replacement preserves the draft", async ({ tauriPage: page }) => {
    await withEditor(page, async (dir, grid) => {
      const odd = path.join(dir, "odd.bin");
      const empty = path.join(dir, "empty.bin");
      writeFileSync(odd, Buffer.alloc(19, 0xee));
      writeFileSync(empty, "");
      await openRaw(page, odd);
      const from = await visiblePoint(cell(grid, 2n));
      const to = await visiblePoint(cell(grid, 5n));
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      try {
        await page.mouse.move(to.x, to.y, { steps: 4 });
      } finally {
        await page.mouse.up();
      }
      await expectRange(grid, 2n, 5n);
      await cell(grid, 2n).click();
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("Shift+ArrowRight");
      await expectRange(grid, 2n, 4n);
      await jump(grid, 18n);
      await typeByte(page, grid, 18n, "01");
      await expect(raw(page).getByText("Modified", { exact: true })).toBeVisible();
      await typeByte(page, grid, 18n, "ee");
      await expect(raw(page).getByText("Modified", { exact: true })).toBeHidden();
      await typeByte(page, grid, 18n, "b");
      await closeActiveFile(page);
      await decide(page, odd, "Cancel");
      await expect(cell(grid, 18n)).toHaveText("0B");
      await dropFiles(page, [path.join(dir, "does-not-exist.bin")]);
      await expect(page.getByText(/^Failed to open file:/).first()).toBeVisible();
      await expect(raw(page).getByTestId("raw-hex-path")).toHaveText(odd);
      await expect(button(raw(page), "Save")).toBeEnabled();
      await expect(cell(grid, 18n)).toHaveText("0B");
      await dropFiles(page, [empty]);
      await decide(page, odd, "Cancel");
      await expect(cell(grid, 18n)).toHaveText("0B");
      await expect(button(raw(page), "Open…")).toBeEnabled();
      await dropFiles(page, [empty]);
      await decide(page, odd, "Discard");
      await expect(raw(page).getByTestId("raw-hex-path")).toHaveText(empty);
      await expect(raw(page).getByText("Empty file", { exact: true })).toBeVisible();
      await expect(button(raw(page), "Save")).toBeDisabled();
      await expect(raw(page).getByTestId("hex-byte")).toHaveCount(0);
      expect(diskBytes(odd, 18n, 1)[0]).toBe(0xee);
      await openRaw(page, odd);
      await typeByte(page, grid, 18n, "c");
      await closeActiveFile(page);
      await decide(page, odd, "Save");
      await expect(raw(page).getByText("No file open", { exact: true })).toBeVisible();
      expect(statSync(odd).size).toBe(19);
      expect([...diskBytes(odd, 17n, 2)]).toEqual([0xee, 0x0c]);
    });
  });
});

test.describe("Shared Hex selection", () => {
  test("image VA jumps select file offsets; PE field labels still select their entire span", async ({ tauriPage: page }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "joybug-hex-image-"));
    const file = path.join(dir, path.basename(fixtureExe("echo_c")));
    try {
      copyFileSync(fixtureExe("echo_c"), file);
      // Probe the native mapping separately, before the UI owns this path.
      const summary = await invoke(page, "pe_open", { path: file, base: null, pdbPath: null });
      await invoke(page, "pe_close", { path: file });
      const base = BigInt(summary.base);
      const text = summary.info.sections.find((s: { Name: number[] }) =>
        String.fromCharCode(...s.Name.filter(Boolean)) === ".text");
      const offset = BigInt(text.PointerToRawData) + 0x23n;
      const va = base + BigInt(text.VirtualAddress) + 0x23n;
      await openPe(page, file);
      await pick(page, "pe-addr-mode", "VA");
      const grid = page.locator(hexPanelFor("pe-hex"));
      await jump(grid, base + LOW, LOW);
      await choose(page, cell(grid, LOW), "Mark selection start");
      await expect(mark(grid)).toContainText(rowAddress(base + LOW));
      await jump(grid, va, offset);
      await choose(page, cell(grid, offset), "Mark selection end");
      const selection = grid.getByTestId("hex-selection");
      await expect(selection).toContainText(`${offset - LOW + 1n} bytes`);
      await expect(selection).toContainText(rowAddress(base + LOW));
      await expect(selection).toContainText(rowAddress(va));
      await expect(cell(grid, offset + 1n)).toHaveAttribute("data-selected", "false");
      if (IS_WINDOWS) {
        const [at, length] = await invoke(page, "pe_field_span", { path: file, field: "opt.ImageBase" });
        await leaf(page, "ImageBase").getByText("ImageBase", { exact: true }).click();
        await visiblePoint(cell(grid, BigInt(at)));
        await expectRange(grid, base + BigInt(at), base + BigInt(at + length - 1), rowAddress);
        await expect(cell(grid, BigInt(at + length - 1))).toHaveAttribute("data-selected", "true");
        await expect(cell(grid, BigInt(at + length))).toHaveAttribute("data-selected", "false");
      }
      await closeActiveFile(page);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Memory keeps staged writes at the source, leaves Stack private and clears marks on restart", async ({ tauriPage: page }) => {
    test.setTimeout(120_000);
    await configureMinimalStopSettings(page);
    const sessionId = await createAndStartSession(page, "Hex Memory", `"${fixtureExe("watch_c")}"`);
    try {
      await waitForPaused(page, sessionId);
      const run = await sessionRun(page, sessionId);
      const memoryPage = async () => {
        const bytes = BigInt(await waitForSymbolVa(page, sessionId, "watch_c", "g_hex_pages"));
        return bytes - bytes % 0x1000n + 0x1020n;
      };
      const first = await memoryPage();
      // Same in-page offset, but beyond both pages loaded for the first goto.
      const last = first + 0x3000n;
      const read = (at: bigint) => invoke(page, "read_memory_sync", { ...run, address: address(at), size: 1 });
      const grid = await openMemoryHexPanel(page, address(first));
      await typeByte(page, grid, first, "5a");
      await start(page, grid, first);
      await goToWindow(page, "Stack");
      await page.getByTestId("stack-mode-hex").click();
      const stack = page.locator(hexPanelFor("stack"));
      const state = await invoke(page, "get_debug_session", { sessionId });
      const sp = BigInt(contextSp(state.current_event.context)!);
      await expect(stack.locator(HEX_OFFSET_ORIGIN)).toHaveText(`relative to ${full(sp)}`, POLL);
      await expect(mark(stack)).toHaveCount(0);

      // The shared channel must deliver this to Memory, not the embedded grid.
      const jumpViaPalette = async (at: bigint) => {
        await runPaletteCommand(page, "Go to Address (Memory)");
        const palette = page.getByPlaceholder(/^Enter address or symbol/);
        await palette.fill(address(at));
        await palette.press("Enter");
        await expect(palette).toBeHidden();
        await visiblePoint(cell(grid, at));
      };
      await jumpViaPalette(last);
      await expect(cell(grid, last)).toHaveText("00");
      await expect(mark(grid)).toContainText(full(first));
      await choose(page, cell(grid, last), "Mark selection end");
      await expectRange(grid, first, last);
      await copy(page, grid, last, "Text", "Z" + ".".repeat(Number(last - first)));
      expect(await read(first)).toEqual([0]);
      await grid.locator('button[title="Apply changes"]').click();
      await expect.poll(() => read(first), POLL).toEqual([0x5a]);
      expect(await read(last)).toEqual([0]);
      await goToWindow(page, "Stack");
      await visiblePoint(cell(stack, sp));
      await expect(stack.locator(HEX_OFFSET_ORIGIN)).toHaveText(`relative to ${full(sp)}`);
      await page.getByTestId("stack-mode-frames").click();
      await goToWindow(page, "Memory");
      await start(page, grid, last);
      await invoke(page, "restart_debug_session", { sessionId });
      await expect.poll(async () => (await sessionRun(page, sessionId)).runId !== run.runId, POLL).toBe(true);
      await waitForPaused(page, sessionId);
      const fresh = await memoryPage();
      await jumpViaPalette(fresh);
      await expect(cell(grid, fresh)).toHaveText("00");
      await noStart(page, grid, fresh);
    } finally {
      await cleanupSession(page, sessionId);
      await resetDockLayout(page);
    }
  });
});
