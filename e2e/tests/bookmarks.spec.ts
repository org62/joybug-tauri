import { writeFileSync } from "fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { IS_WINDOWS, dataDir } from "../helpers/launch-commands";
import path from "path";
import { test, expect, navigateTo } from "../helpers/test-fixtures";
import type { Locator, Page } from "../helpers/test-fixtures";
import {
  createAndStartSession, createSession, cleanupSession, invoke, goToWindow, contextSp,
  findSessionById, fixtureExe, openMemoryHexPanel, resetDockLayout, rowAddress,
} from "../helpers/session-helpers";
import { ASM_PANEL, HEX_ADDRESS, SELECTED_ROW } from "../helpers/selectors";
import {
  waitForPaused,
  waitForStopped,
  waitForModuleSymbols,
  waitForSymbolVa,
  waitForDisassemblyLoaded,
  stepAndWaitForNewPc,
  configureMinimalStopSettings,
  restoreDefaultSettings,
  continueSession,
} from "../helpers/wait-helpers";

const BOOKMARKS_FILE = path.join(dataDir(), "bookmarks.json");

const SHAPE = "hello_c!g_shape";
const Y = `(Shape* ${SHAPE})->origin.y`;
const button = (scope: Page | Locator, name: string) => scope.getByRole("button", { name, exact: true });
const expression = (page: Page, source: string) => page.locator(`[data-expression="${source}"]`);
const member = (root: Locator, name: string) => root.locator(`[data-member="${name}"]`);
const addressPattern = (address: bigint) => new RegExp(`0x0*${address.toString(16)}\\b`, "i");

async function waitForFixture(page: Page, sessionId: string) {
  await waitForPaused(page, sessionId);
  await waitForModuleSymbols(page, sessionId, "hello_c", { minSymbolCount: 1, timeout: 20_000 });
  await expect(async () => {
    const layout = await invoke(page, "get_session_type", { sessionId, name: "Shape", moduleBase: null });
    expect(layout?.members?.length ?? 0).toBeGreaterThanOrEqual(6);
  }).toPass({ timeout: 20_000, intervals: [50, 100, 250] });
}

async function saveExpression(page: Page, source: string, previous?: string) {
  if (previous) {
    await expression(page, previous).click({ button: "right" });
    await page.getByText("Edit Expression", { exact: true }).click();
  } else {
    await button(page, "Add Expression").click();
  }
  const dialog = page.getByRole("dialog");
  const input = dialog.getByLabel("Expression");
  if (previous) await expect(input).toHaveValue(previous);
  await input.fill(source);
  await button(dialog, "Save").click();
  await expect(dialog).toHaveCount(0);
  const row = expression(page, source);
  await expect(row).toBeVisible();
  await expect(row).toContainText(source);
  return row;
}

async function expectPoint(root: Locator, x: number, y: number) {
  for (const [name, value] of [["x", x], ["y", y]] as const) {
    const field = member(root, name).locator("[data-member-value]");
    await expect(field).toBeVisible();
    await expect(field).toHaveText(new RegExp(`^${value}\\b`));
  }
}

async function submitAddress(panel: Locator, source: string) {
  const input = panel.getByPlaceholder(/^Address/);
  await input.fill(source);
  await input.press("Enter");
}

async function getBookmarks(page: Page, sessionId: string): Promise<any[]> {
  const s = await invoke(page, "get_debug_session", { sessionId });
  return s?.bookmarks ?? [];
}

async function getCurrentAddress(page: Page, sessionId: string): Promise<string> {
  const s = await invoke(page, "get_debug_session", { sessionId });
  const address = s?.current_event?.address;
  if (address == null) throw new Error("No current address (session not paused?)");
  return `0x${address.toString(16).toUpperCase()}`;
}

test.describe("Bookmarks", () => {
  // Clear persisted bookmarks before each test to avoid cross-test contamination.
  test.beforeEach(() => {
    try {
      writeFileSync(BOOKMARKS_FILE, "{}", "utf-8");
    } catch {
      // File may not exist yet — fine.
    }
  });

  test("add a value bookmark, lock/unlock it, then remove it", async ({ tauriPage: page }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "Bookmark Create");
      await waitForPaused(page, sessionId);

      const address = await getCurrentAddress(page, sessionId);

      expect(await getBookmarks(page, sessionId)).toHaveLength(0);

      // Add a U32 value bookmark at the current (module) address.
      await invoke(page, "add_bookmark", {
        sessionId,
        kind: "value",
        address,
        valueType: "U32",
        name: "hp",
      });

      await expect(async () => {
        const bms = await getBookmarks(page, sessionId);
        expect(bms).toHaveLength(1);
      }).toPass({ timeout: 5_000 });

      let [bm] = await getBookmarks(page, sessionId);
      expect(bm.kind).toBe("value");
      expect(bm.name).toBe("hp");
      expect(bm.value_type).toBe("U32");
      expect(bm.is_resolved).toBe(true);
      expect(bm.module_name).toBeTruthy();
      // Round-trips through module-relative storage back to the same address.
      expect(parseInt(bm.resolved_address, 16)).toBe(parseInt(address, 16));

      // Lock (server-side freeze) — must succeed while paused.
      await invoke(page, "toggle_bookmark_lock", { sessionId, id: bm.id, locked: true });
      await expect(async () => {
        [bm] = await getBookmarks(page, sessionId);
        expect(bm.locked).toBe(true);
      }).toPass({ timeout: 5_000 });

      // Unlock.
      await invoke(page, "toggle_bookmark_lock", { sessionId, id: bm.id, locked: false });
      await expect(async () => {
        [bm] = await getBookmarks(page, sessionId);
        expect(bm.locked).toBe(false);
      }).toPass({ timeout: 5_000 });

      // Remove.
      await invoke(page, "remove_bookmark", { sessionId, id: bm.id });
      await expect(async () => {
        expect(await getBookmarks(page, sessionId)).toHaveLength(0);
      }).toPass({ timeout: 5_000 });

      // UI: changed-value highlighting. Bookmark a writable data address (the
      // PEB on Windows; the stack top on Linux, which has no PEB), open the
      // Bookmarks tab, then change the value — the value cell renders neutral
      // at first (the old always-green styling is gone) and gets the shared
      // `data-changed` marker on change.
      let writable: string;
      if (IS_WINDOWS) {
        const { address } = await invoke(page, "get_session_nt_block_overlay", { sessionId, kind: "peb" });
        expect(address).toBeTruthy();
        writable = address;
      } else {
        const s = await invoke(page, "get_debug_session", { sessionId });
        writable = contextSp(s.current_event.context)!;
        expect(writable).toBeTruthy();
      }
      await invoke(page, "add_bookmark", {
        sessionId,
        kind: "value",
        address: writable,
        valueType: "U32",
        name: "e2e-val",
      });
      await goToWindow(page, "Bookmarks");
      const valueSpan = page.locator('span[title="Click to edit value"]').first();
      await expect(valueSpan).toBeVisible({ timeout: 10_000 });
      await expect(valueSpan).not.toHaveClass(/text-green-500/);
      await expect(valueSpan).not.toHaveAttribute("data-changed");

      const [pebBm] = await getBookmarks(page, sessionId);
      const oldPlain = parseInt(pebBm.current_value, 10);
      const newValue = String(oldPlain === 1 ? 2 : 1);
      await invoke(page, "set_bookmark_value", { sessionId, id: pebBm.id, value: newValue });
      await expect(valueSpan).toHaveAttribute("data-changed", "true", { timeout: 10_000 });

      await invoke(page, "remove_bookmark", { sessionId, id: pebBm.id });

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("inspects the same Shape by symbol and literal, and recovers when a custom type is saved", async ({ tauriPage: page }) => {
    test.setTimeout(90_000);
    await configureMinimalStopSettings(page);
    const sessionId = await createAndStartSession(page, "Shape watches", `"${fixtureExe("hello_c")}" shape-watches`);
    const custom = `WatchPair_${sessionId.replace(/-/g, "")}`;
    try {
      await waitForFixture(page, sessionId);
      const shape = BigInt(await waitForSymbolVa(page, sessionId, "hello_c", "g_shape"));
      await goToWindow(page, "Bookmarks");
      for (const base of [SHAPE, rowAddress(shape)]) {
        const source = `Shape* ${base}`;
        const y = await saveExpression(page, `(${source})->origin.y`);
        await expect(y.locator('[data-field="value"]')).toHaveText(/^2\b/);
        await expect(y.locator('[data-field="type"]')).toHaveText(/^(int|long|i32)$/i);
        await expect(y.locator('[data-field="location"]')).toHaveText(addressPattern(shape + 4n));
        await expect(y.locator('[title="Click to edit value"]')).toHaveCount(0);

        const root = await saveExpression(page, source);
        const expand = button(root, `Expand ${source}`);
        await expect(expand).toHaveAttribute("aria-expanded", "false");
        await expect(root.locator("[data-typed-tree]")).toHaveCount(0);
        await expand.click();
        const origin = member(root, "origin").locator("button[aria-expanded]");
        await expect(origin).toHaveAttribute("aria-expanded", "false");
        await origin.press("Enter");
        await expectPoint(root, 1, 2);
        await button(root, `Collapse ${source}`).click();
        await expect(root.locator("[data-typed-tree]")).toHaveCount(0);
        await expect(expand).toBeVisible();
      }

      // A watch can precede its layout. Saving the type must refresh the paused watch.
      const watch = await saveExpression(page, `(${custom}* ${SHAPE})->second`);
      await expect(watch.locator('[data-field="error"]')).toContainText(/not found/i);
      await goToWindow(page, "Types");
      await button(page, "Custom Types").click();
      await button(page, "New Type").click();
      await button(page, "Paste C struct").click();
      await page.getByPlaceholder(/^struct MyType/).fill(`struct ${custom} { int first; int second; };`);
      await button(page, "Parse").click();
      await button(page, "Save").click();
      await expect(page.getByText(custom, { exact: true })).toBeVisible();
      await goToWindow(page, "Bookmarks");
      await expect(watch.locator('[data-field="value"]')).toHaveText(/^2\b/);
      await expect(watch.locator('[data-field="location"]')).toHaveText(addressPattern(shape + 4n));
      await expect(watch.locator('[data-field="error"]')).toHaveCount(0);

      const { run_id } = await invoke(page, "get_debug_session", { sessionId });
      const stale = { sessionId, runId: run_id + 1 };
      for (const name of ["Shape", custom]) {
        await expect(invoke(page, "get_session_type", { ...stale, name })).rejects.toBeTruthy();
      }
      await expect(invoke(page, "read_memory_sync", { ...stale, address: rowAddress(shape), size: 4 })).rejects.toBeTruthy();
      const id = await watch.getAttribute("data-bookmark-id");
      await expect(invoke(page, "set_bookmark_value", { sessionId, id, value: "123" })).rejects.toBeTruthy();
      await expect(invoke(page, "toggle_bookmark_lock", { sessionId, id, locked: true })).rejects.toBeTruthy();
      await expect(invoke(page, "update_bookmark", { sessionId, id, valueType: "U8" })).rejects.toBeTruthy();
      await expect(invoke(page, "add_bookmark", { sessionId, kind: "expression", address: rowAddress(shape) })).rejects.toBeTruthy();
      await expect(watch.locator('[data-field="value"]')).toHaveText(/^2\b/);
    } finally {
      const types: { id: string; name: string }[] = await invoke(page, "list_custom_types");
      const saved = types.find(t => t.name === custom);
      if (saved) await invoke(page, "delete_custom_type", { id: saved.id });
      await cleanupSession(page, sessionId);
      await resetDockLayout(page);
      await restoreDefaultSettings(page);
    }
  });

  test("Go selects member storage, pointed-to bytes and the callback instruction", async ({ tauriPage: page }) => {
    await configureMinimalStopSettings(page);
    const sessionId = await createAndStartSession(page, "Typed Go", `"${fixtureExe("hello_c")}" typed-go`);
    try {
      await waitForFixture(page, sessionId);
      const shape = BigInt(await waitForSymbolVa(page, sessionId, "hello_c", "g_shape"));
      const compute = BigInt(await waitForSymbolVa(page, sessionId, "hello_c", "compute"));
      const hex = await openMemoryHexPanel(page, `&${Y}`);
      await expect(hex).toContainText(new RegExp(`Cursor: ${addressPattern(shape + 4n).source}`, "i"));

      // In this 64-bit fixture, name follows Point, a bitfield word and Color.
      // Read that pointer independently of both the expression and layout decoders.
      const slot = shape + 16n;
      const bytes: number[] = await invoke(page, "read_memory_sync", { sessionId, address: rowAddress(slot), size: 8 });
      const name = Buffer.from(bytes).readBigUInt64LE();
      expect(name).not.toBe(slot);
      await submitAddress(hex, `(Shape* ${SHAPE})->name`);
      await expect(hex).toContainText(new RegExp(`Cursor: ${addressPattern(name).source}`, "i"));
      for (const [i, byte] of Buffer.from("shape").entries()) {
        const address = name + BigInt(i);
        const cells = hex.locator(`${HEX_ADDRESS}[data-address="${address & ~15n}"] + div span.cursor-pointer`);
        await expect(cells.nth(Number(address & 15n))).toHaveText(byte.toString(16));
      }

      await goToWindow(page, "Disassembly");
      await waitForDisassemblyLoaded(page, ASM_PANEL);
      await submitAddress(page.locator(ASM_PANEL), "(WatchHolder* hello_c!g_holder)->callback");
      await expect(page.locator(SELECTED_ROW)).toHaveAttribute("data-address", rowAddress(compute));
    } finally {
      await cleanupSession(page, sessionId);
      await resetDockLayout(page);
      await restoreDefaultSettings(page);
    }
  });

  test("an expanded pointer follows a retarget and discards the old run on stop", async ({ tauriPage: page }) => {
    await configureMinimalStopSettings(page);
    const sessionId = await createAndStartSession(page, "Pointer watch", `"${fixtureExe("hello_c")}" pointer-watch`);
    try {
      await waitForFixture(page, sessionId);
      const address = await waitForSymbolVa(page, sessionId, "hello_c", "g_holder");
      const second = await waitForSymbolVa(page, sessionId, "hello_c", "g_second_point");
      // Edit the first pointer-sized slot via the existing value editor.
      await invoke(page, "add_bookmark", { sessionId, kind: "value", address, valueType: "U64", name: "slot" });
      await goToWindow(page, "Bookmarks");
      const source = "WatchHolder* hello_c!g_holder";
      const root = await saveExpression(page, source);
      const expand = button(root, `Expand ${source}`);
      const point = member(root, "point").locator("button[aria-expanded]");
      await expand.click();
      await point.click();
      await expectPoint(root, 11, 12);
      const slot = page.locator("[data-bookmark-id]", { hasText: "slot" });
      const value = slot.getByTitle("Click to edit value");
      await value.click();
      const editor = slot.getByRole("textbox");
      await editor.fill(second);
      await editor.press("Enter");
      await expect(value).toContainText(addressPattern(BigInt(second)));
      await stepAndWaitForNewPc(page, sessionId, "step_in_debug_session");
      await expectPoint(root, 21, 22);
      await expect(point).toHaveAttribute("aria-expanded", "true");

      await invoke(page, "stop_debug_session", { sessionId });
      await waitForStopped(page, sessionId);
      await expect(root).toBeVisible();
      await expect(root.locator("[data-typed-tree]")).toHaveCount(0);
      await invoke(page, "start_debug_session", { sessionId });
      await waitForFixture(page, sessionId);
      await expect(expand).toBeVisible();
      await expand.click();
      await point.click();
      await expectPoint(root, 11, 12);
    } finally {
      await cleanupSession(page, sessionId);
      await resetDockLayout(page);
      await restoreDefaultSettings(page);
    }
  });

  test("transfers mixed definitions while stopped, merges by ID and reloads from disk", async ({ tauriPage: page }) => {
    test.setTimeout(90_000);
    const dir = await mkdtemp(path.join(tmpdir(), "joybug-bookmarks-"));
    const file = path.join(dir, "watches.json");
    const launchCommand = `"${fixtureExe("hello_c")}" transfer-watches`;
    const dialog = page.getByRole("dialog");
    const transfer = async (action: "Import" | "Export") => {
      await button(page, `${action}…`).click();
      await dialog.getByLabel("File path").fill(file);
      await button(dialog, action).click();
    };
    const success = async (message: string) => {
      await expect(dialog).toHaveCount(0);
      await expect(page.locator("[data-sonner-toast]", { hasText: message }).first()).toBeVisible();
    };
    const rows = page.locator("[data-bookmark-id]");
    const row = (id: string) => page.locator(`[data-bookmark-id="${id}"]`);
    let sessionId: string | undefined;
    try {
      await configureMinimalStopSettings(page);
      sessionId = await createAndStartSession(page, "Export watches", launchCommand);
      await waitForFixture(page, sessionId);
      const va = (name: string) => waitForSymbolVa(page, sessionId!, "hello_c", name);
      await invoke(page, "add_bookmark", {
        sessionId, kind: "code", address: await va("compute"), name: "original", comment: "callback",
      });
      await invoke(page, "add_bookmark", {
        sessionId, kind: "value", address: await va("g_shape"), name: "first", valueType: "U32",
      });
      await invoke(page, "add_bookmark", {
        sessionId, kind: "pointer", address: await va("g_holder"), pointerOffsets: ["0x4"], valueType: "U32", name: "indirect",
      });
      await goToWindow(page, "Bookmarks");
      const watch = await saveExpression(page, Y);
      await expect(watch.locator('[data-field="value"]')).toHaveText(/^2\b/);
      await expect(rows).toHaveCount(4);
      const original = await getBookmarks(page, sessionId);
      const id = (kind: string): string => original.find(b => b.kind === kind).id;
      const value = row(id("value"));
      const code = row(id("code"));
      const pointer = row(id("pointer"));
      await expect(pointer.getByTitle("Click to edit value")).toHaveText(/^12\b/);
      await value.getByTitle("Lock (freeze) value").click();
      await expect(value.getByTitle("Unlock value")).toBeVisible();

      await writeFile(file, "previous");
      await transfer("Export");
      await expect(button(page, "Overwrite")).toBeVisible();
      expect(await readFile(file, "utf8")).toBe("previous");
      await button(page, "Overwrite").click();
      await success("Exported 4");
      const envelope = JSON.parse(await readFile(file, "utf8"));
      expect(envelope.bookmarks.map((b: { id: string }) => b.id).sort()).toEqual(original.map(b => b.id).sort());

      await invoke(page, "stop_debug_session", { sessionId });
      await waitForStopped(page, sessionId);
      const stopped = await invoke(page, "get_debug_session", { sessionId });
      await code.getByTitle("Click to rename").click();
      const rename = code.getByPlaceholder("bookmark name");
      await rename.fill("keep local");
      await rename.press("Enter");
      await expect(code).toContainText("keep local");
      for (const item of [watch, value, pointer]) await item.getByRole("checkbox").click();
      await button(page, "Remove Selected (3)").click();
      await expect(rows).toHaveCount(1);

      const expectRestored = async () => {
        await expect(rows).toHaveCount(4);
        await expect(code).toContainText("keep local");
        await expect(code).toContainText("callback");
        await expect(value.getByTitle(/^Lock \(freeze\) value/)).toBeDisabled();
        await expect(pointer).toContainText("indirect");
        await expect(row(id("expression"))).toContainText(Y);
        await expect(watch.locator('[data-field="value"]')).not.toHaveText(/^2\b/);
      };
      await transfer("Import");
      await success("Imported 3, skipped 1");
      await expectRestored();
      await transfer("Import");
      await success("Imported 0, skipped 4");
      await expectRestored();

      await writeFile(file, JSON.stringify({ ...envelope, bookmarks: [
        { id: "1af63c9a-481a-4711-887a-d2c51ad73890", kind: "expression", expression: "1+2" },
        { id: "invalid", kind: "expression", expression: Y },
      ] }));
      await transfer("Import");
      await expect(dialog.locator('[role="alert"]')).toContainText(/id|uuid/i);
      await button(dialog, "Cancel").click();
      await expect(dialog).toHaveCount(0);
      await expectRestored();
      const after = await invoke(page, "get_debug_session", { sessionId });
      expect([after.status, after.run_id]).toEqual(["Stopped", stopped.run_id]);

      await navigateTo(page, "/debugger");
      await cleanupSession(page, sessionId);
      expect(await findSessionById(page, sessionId)).toBeUndefined();
      sessionId = await createSession(page, "Reload watches", { launchCommand });
      await navigateTo(page, `/session/${sessionId}`);
      await goToWindow(page, "Bookmarks");
      await expectRestored();
      await invoke(page, "start_debug_session", { sessionId });
      await waitForFixture(page, sessionId);
      await expect(watch.locator('[data-field="value"]')).toHaveText(/^2\b/);
      await expect(value.getByTitle("Lock (freeze) value")).toBeEnabled();
      await expect(pointer.getByTitle("Click to edit value")).toHaveText(/^12\b/);

      // An offline edit retains the imported identity, not the last live result.
      await invoke(page, "stop_debug_session", { sessionId });
      await waitForStopped(page, sessionId);
      const edited = await saveExpression(page, `(Shape* ${SHAPE})->origin.x`, Y);
      await expect(edited).toHaveAttribute("data-bookmark-id", id("expression"));
      await expect(edited.locator('[data-field="value"]')).not.toHaveText(/^2\b/);

      // A hand-edited expression is inert during import. Its syntax is
      // diagnosed by the same editor as a locally authored expression.
      const largeId = "c8b20ba3-9841-4301-a494-c33a65d5c638";
      const invalidSource = "(Shape* 1234)->";
      await writeFile(file, JSON.stringify({ ...envelope, bookmarks: [
        { id: largeId, kind: "pointer", module_name: "sample", module_offset: "0x20000000000001",
          pointer_offsets: ["0x20000000000003"], value_type: "U32" },
        { id: "dc58da00-ad5c-4b82-ab96-5ac4db5b4505", kind: "expression", expression: invalidSource },
      ] }));
      await transfer("Import");
      await success("Imported 2, skipped 0");
      await expect(row(largeId)).toContainText("sample+0x20000000000001 → +0x20000000000003");
      await expression(page, invalidSource).click({ button: "right" });
      await page.getByText("Edit Expression", { exact: true }).click();
      await expect(dialog.locator('[role="alert"]')).toContainText(/member/i);
      await expect(button(dialog, "Save")).toBeDisabled();
      await button(dialog, "Cancel").click();
      await expect(expression(page, invalidSource)).toBeVisible();
    } finally {
      try {
        if (await dialog.isVisible()) await page.keyboard.press("Escape");
        if (sessionId) await cleanupSession(page, sessionId);
        await restoreDefaultSettings(page);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("bookmarks persist across session restart", async ({ tauriPage: page }) => {
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "Bookmark Persist");
      await waitForPaused(page, sessionId);

      const address = await getCurrentAddress(page, sessionId);
      await invoke(page, "add_bookmark", { sessionId, kind: "value", address, valueType: "U32", name: "score" });

      await expect(async () => {
        expect(await getBookmarks(page, sessionId)).toHaveLength(1);
      }).toPass({ timeout: 5_000 });

      const [created] = await getBookmarks(page, sessionId);
      const moduleName = created.module_name;
      const moduleOffset = created.module_offset;

      // Let the process run to completion.
      await continueSession(page, sessionId);
      await waitForStopped(page, sessionId);

      // Bookmark stays in state (kept across reset).
      await expect(async () => {
        const bms = await getBookmarks(page, sessionId);
        expect(bms).toHaveLength(1);
        expect(bms[0].module_name).toBe(moduleName);
        expect(bms[0].module_offset).toBe(moduleOffset);
        expect(bms[0].name).toBe("score");
      }).toPass({ timeout: 5_000 });

      // Restart the same session; it pauses again at the initial breakpoint
      // (a value bookmark doesn't alter code), and the bookmark persists.
      await invoke(page, "start_debug_session", { sessionId });
      await waitForPaused(page, sessionId);

      await expect(async () => {
        const bms = await getBookmarks(page, sessionId);
        expect(bms).toHaveLength(1);
        expect(bms[0].module_name).toBe(moduleName);
        expect(bms[0].module_offset).toBe(moduleOffset);
        expect(bms[0].is_resolved).toBe(true);
      }).toPass({ timeout: 10_000 });

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });
});
