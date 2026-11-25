import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, navigateTo, type Page } from "../helpers/test-fixtures";
import { cleanupSession, clickWindowsMenuItem, closeWindow, contextPc, createAndStartSession, fixtureExe, goToWindow, invoke, resetDockLayout } from "../helpers/session-helpers";
import { configureMinimalStopSettings, continueSession, getPcAddress, restoreDefaultSettings, setArmedBreakpoint, stepAndWaitForNewPc, waitForModuleSymbols, waitForPauseOn, waitForStatus, waitForStopped, waitForSymbolVa } from "../helpers/wait-helpers";
import { IS_WINDOWS } from "../helpers/launch-commands";
import { activeFile, closeActiveFile, gotoVa, openPe, pick } from "../helpers/pe-helpers";
import { ASM_PANEL, ASM_ROW, HEX_ADDRESS, hexPanelFor } from "../helpers/selectors";
import { activateGraphEdge, checkOverviewReplacement, dockTab, exerciseCamera, GRAPH, POLL, splitGraph } from "../helpers/graph-viewport";
import { withHeldLayout } from "../helpers/graph-layout-gate";

const va = (address: string | bigint | number) => `0x${BigInt(address).toString(16)}`;
const block = (page: Page, address: string) => page.locator(`[data-graph-block="${va(address)}"]`);
const pcRows = '[data-graph-row][data-pc="true"]';

async function fileSymbol(page: Page, file: string, name: string) {
  let address = "";
  await expect(async () => {
    const hits: { name: string; va: string }[] = await invoke(page, "pe_search_symbols", { path: file, pattern: name, limit: 20 });
    const hit = hits.find(s => s.name === name);
    expect(hit).toBeTruthy();
    address = va(hit!.va);
  }).toPass(POLL);
  return address;
}

/** Semantic graph only; no hardcoded addresses, compiler mnemonics or block counts. */
async function computeTopology(page: Page, entry: string) {
  await expect(block(page, entry)).toBeVisible(POLL);
  await expect(page.locator("[data-graph-partial]")).toHaveCount(0);
  const topology = await page.evaluate(() => ({
    blocks: [...document.querySelectorAll<HTMLElement>("[data-graph-block]")].map(b => ({ start: b.dataset.graphBlock!, title: b.querySelector("header")!.textContent!,
      rows: [...b.querySelectorAll<HTMLElement>("[data-graph-row]")].map(row => ({ address: row.dataset.graphRow!, text: row.innerText })) })),
    edges: [...document.querySelectorAll<SVGPathElement>("[data-graph-edge]")].map(e => ({
      source: e.dataset.source!, target: e.dataset.target!, kind: e.dataset.graphEdge!, name: e.getAttribute("aria-label") })),
  }));
  const starts = topology.blocks.map(b => b.start);
  const addresses = topology.blocks.flatMap(b => b.rows.map(r => r.address));
  expect(new Set(addresses).size).toBe(addresses.length);
  for (const b of topology.blocks) expect(b.rows[0].address).toBe(b.start);
  for (const edge of topology.edges) {
    expect(starts).toContain(edge.source);
    expect(starts).toContain(edge.target);
    expect(edge.name).toContain(edge.kind);
    expect(edge.name).toContain(topology.blocks.find(b => b.start === edge.source)!.title);
    expect(edge.name).toContain(topology.blocks.find(b => b.start === edge.target)!.title);
  }
  const conditional = topology.edges.find(e => e.kind === "taken" && topology.edges.some(other =>
    other.source === e.source && other.kind === "fallthrough" && other.target !== e.target));
  expect(conditional).toBeTruthy();
  expect(topology.edges.some(e => BigInt(e.target) < BigInt(e.source))).toBe(true);
  const returns = topology.blocks.filter(b => /\bret(?:q|aa|ab)?\b/i.test(b.rows[b.rows.length - 1].text));
  expect(returns.length).toBeGreaterThan(0);
  for (const ret of returns) expect(topology.edges.filter(e => e.source === ret.start)).toHaveLength(0);
  const source = topology.blocks.find(b => b.start === conditional!.source)!;
  return { branch: source.rows[source.rows.length - 1].address, source: source.start,
    next: topology.edges.find(e => e.source === source.start && e.kind === "fallthrough")!.target,
    ret: returns[0].rows[returns[0].rows.length - 1].address };
}

async function followListing(page: Page, branch: { next: string; source: string; branch: string }, entry: string, marker: string) {
  // Adjacent instructions in distinct blocks: Go To selects the successor;
  // a plain row click on its predecessor must independently select the source.
  const firstNode = (await block(page, entry).element()).elementId;
  await gotoVa(page, branch.next);
  await expect(block(page, branch.next)).toHaveAttribute("data-selected", "true", POLL);
  const predecessor = page.locator(`${ASM_ROW}[data-address="${branch.branch}" i]`);
  const branchText = await page.locator(`[data-graph-row="${branch.branch}"]`).innerText();
  const mnemonic = predecessor.getByText(branchText.trim().split(/\s+/)[1], { exact: true });
  await mnemonic.click();
  await expect(block(page, branch.source)).toHaveAttribute("data-selected", "true", POLL);

  // Move only Graph's selection, then click the *same* still-selected
  // listing instruction again. This is a new navigation even at the same VA.
  await page.locator(`[data-graph-row="${branch.next}"]`).click();
  await expect(block(page, branch.next)).toHaveAttribute("data-selected", "true");
  await expect(predecessor).toHaveAttribute("data-highlight", "selected");
  const graph = page.getByRole("region", { name: "Function control-flow graph" });
  await graph.focus();
  expect(await graph.evaluate(el => el === document.activeElement)).toBe(true);
  await mnemonic.click();
  await expect(block(page, branch.source)).toHaveAttribute("data-selected", "true", POLL);
  const branchRow = page.locator(`[data-graph-row="${branch.branch}"]`);
  await expect(async () => {
    const position = await branchRow.evaluate(el => {
      const viewport = el.closest('[data-slot="scroll-area-viewport"]')!.getBoundingClientRect();
      const row = el.getBoundingClientRect();
      return { rowTop: row.top, rowBottom: row.bottom, viewportTop: viewport.top, viewportBottom: viewport.bottom };
    });
    expect(position.rowTop).toBeGreaterThanOrEqual(position.viewportTop);
    expect(position.rowBottom).toBeLessThanOrEqual(position.viewportBottom);
    expect(await page.locator(ASM_PANEL).evaluate(el => el === document.activeElement)).toBe(true);
  }).toPass(POLL);
  await expect(dockTab(page, "Disassembly")).toHaveClass(/dock-tab-active/);
  expect((await block(page, entry).element()).elementId).toBe(firstNode);

  await gotoVa(page, marker);
  await expect(block(page, marker)).toBeVisible(POLL);
  await expect(block(page, entry)).toHaveCount(0);
  await expect(dockTab(page, "Disassembly")).toHaveClass(/dock-tab-active/);
  await page.locator(`${ASM_ROW}[data-address="${marker}" i]`).click();
  await expect(block(page, marker)).toHaveAttribute("data-selected", "true", POLL);
  // A render in the other split must not steal the listing's keyboard focus.
  expect(await page.locator(ASM_PANEL).evaluate(el => el === document.activeElement)).toBe(true);
}

async function openImageGraph(page: Page, file: string) {
  await openPe(page, file);
  await pick(page, "pe-addr-mode", "VA");
  await expect(dockTab(page, "Disassembly")).toHaveClass(/dock-tab-active/);
  const entry = await fileSymbol(page, file, "compute");
  await gotoVa(page, entry);
  await expect(page.locator(`${ASM_ROW}[data-address="${entry}" i]`)).toBeVisible(POLL);
  await dockTab(page, GRAPH).click();
  await expect(block(page, entry)).toBeVisible(POLL);
  return entry;
}

test.describe("Disassembly Graph", () => {
  test("follows the paused function, navigates locally, and drops the old process on restart", async ({ tauriPage: page }) => {
    test.setTimeout(120_000);
    await configureMinimalStopSettings(page);
    const sessionId = await createAndStartSession(page, "Function graph", `"${fixtureExe("hello_c")}" graph`);
    try {
      await waitForPauseOn(page, sessionId, "InitialBreakpoint");
      await waitForModuleSymbols(page, sessionId, "hello_c", { minSymbolCount: 1 });
      const entry = va(await waitForSymbolVa(page, sessionId, "hello_c", "compute"));
      const marker = va(await waitForSymbolVa(page, sessionId, "hello_c", "hello_c_marker"));
      await setArmedBreakpoint(page, sessionId, entry);
      await continueSession(page, sessionId);
      const event = await waitForPauseOn(page, sessionId, "Breakpoint");
      expect(va(event.address)).toBe(entry);
      await clickWindowsMenuItem(page, "Code", GRAPH);
      const branch = await computeTopology(page, entry);
      await expect(page.locator(pcRows)).toHaveAttribute("data-graph-row", entry);
      await splitGraph(page);
      await followListing(page, branch, entry, marker);
      // Stepping from the unchanged live PC supersedes the explicit marker
      // target. Only this deliberate debugger command may change the PC.
      const stepped = va(await stepAndWaitForNewPc(page, sessionId, "step_in_debug_session"));
      await expect(page.locator(pcRows)).toHaveAttribute("data-graph-row", stepped, POLL);
      await expect(block(page, entry)).toBeVisible(POLL);
      await exerciseCamera(page, "live");
      await checkOverviewReplacement(page, stepped, marker);
      // Ctrl+W acts on the dock's last clicked panel, not just DOM focus.
      // A grip press must transfer ownership away from the listing.
      await page.locator(`${ASM_PANEL} input`).first().click();
      await page.getByRole("button", { name: "Move graph overview" }).click();
      await page.keyboard.press("Control+w");
      await expect(dockTab(page, GRAPH)).toHaveCount(0);
      await expect(dockTab(page, "Disassembly")).toHaveClass(/dock-tab-active/);
      await goToWindow(page, GRAPH);
      await expect(block(page, entry)).toBeVisible(POLL);
      await closeWindow(page, "Disassembly");
      await activateGraphEdge(page);
      expect(va((await getPcAddress(page, sessionId))!)).toBe(stepped);
      await continueSession(page, sessionId);
      await waitForStatus(page, sessionId, "Running");
      await expect(page.locator(pcRows)).toHaveCount(0, POLL);
      await expect(block(page, entry)).toBeVisible();
      let fresh = "";
      await withHeldLayout(page, entry, async () => {
        await invoke(page, "stop_debug_session", { sessionId });
        await waitForStopped(page, sessionId);
        await expect(page.getByText("Disassembly Graph unavailable", { exact: true })).toBeVisible(POLL);
        await expect(page.locator("[data-graph-block], [data-graph-overview]")).toHaveCount(0, POLL);
        await invoke(page, "start_debug_session", { sessionId });
        await waitForPauseOn(page, sessionId, "InitialBreakpoint");
        const state = await invoke(page, "get_debug_session", { sessionId });
        fresh = va(contextPc(state.current_event.context) ?? state.current_event.address);
        await expect(page.locator(pcRows)).toHaveAttribute("data-graph-row", fresh, POLL);
      });
      await expect(page.locator(pcRows)).toHaveAttribute("data-graph-row", fresh, POLL);
      await expect(block(page, entry)).toHaveCount(0);
    } finally {
      try { await resetDockLayout(page); } finally { await cleanupSession(page, sessionId); await restoreDefaultSettings(page); }
    }
  });

  test("navigates the offline function with no session or listing and resets on document changes", async ({ tauriPage: page }) => {
    test.setTimeout(90_000);
    const file = fixtureExe("hello_c"), other = fixtureExe("echo_c");
    const entry = await openImageGraph(page, file);
    try {
      const branch = await computeTopology(page, entry);
      await expect(page.locator(pcRows)).toHaveCount(0);
      await closeWindow(page, GRAPH);
      await page.getByRole("main").getByRole("button", { name: "Windows" }).click();
      await page.getByRole("menuitemcheckbox", { name: GRAPH, exact: true }).click();
      await page.keyboard.press("Escape");
      await expect(block(page, entry)).toBeVisible(POLL);
      await splitGraph(page);
      const marker = await fileSymbol(page, file, "hello_c_marker");
      await followListing(page, branch, entry, marker);
      await gotoVa(page, entry);
      await expect(block(page, entry)).toBeVisible(POLL);
      await exerciseCamera(page, "image");
      await checkOverviewReplacement(page, entry, marker);
      await closeWindow(page, "Disassembly");
      await activateGraphEdge(page);

      // Open a second document at a disjoint VA range, then switch back.
      // Neither cached rc-dock content nor a late layout may change ownership.
      const base = 0x700000000n;
      const assertOtherImage = async () => {
        const rows = await page.locator("[data-graph-row]").evaluateAll(nodes => nodes.map(n => n.dataset.graphRow!));
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every(r => BigInt(r) >= base)).toBe(true);
      };
      await withHeldLayout(page, entry, async () => {
        await navigateTo(page, `/pe?path=${encodeURIComponent(other)}&base=${va(base)}`);
        await expect(activeFile(page)).toHaveAttribute("title", other, POLL);
        await dockTab(page, GRAPH).click();
        await expect(assertOtherImage).toPass(POLL);
      });
      await assertOtherImage();
      await closeActiveFile(page);
      await expect(activeFile(page)).toHaveAttribute("title", file, POLL);
      await dockTab(page, GRAPH).click();
      await expect(block(page, entry)).toBeVisible(POLL);
      await closeActiveFile(page);
      await expect(page.locator("[data-graph-block]")).toHaveCount(0, POLL);
      await expect(page.getByText("No file open", { exact: true }).first()).toBeVisible();
      // Even the same pathname is a new document: start at the file entry,
      // not the last address selected in the now-closed listing.
      await openPe(page, file);
      await dockTab(page, GRAPH).click();
      await expect(page.locator("[data-graph-row]").first()).toBeVisible(POLL);
      await expect(block(page, entry)).toHaveCount(0);
      await closeActiveFile(page);
    } finally { await resetDockLayout(page); }
  });

  test("rebuilds affected successors on Apply, not on a staged byte or disk save", async ({ tauriPage: page }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "joybug-graph-"));
    const original = fixtureExe("hello_c"), file = path.join(dir, path.basename(original));
    copyFileSync(original, file);
    if (IS_WINDOWS) copyFileSync(path.join(path.dirname(original), "hello_c.pdb"), path.join(dir, "hello_c.pdb"));
    const disk = readFileSync(file);
    try {
      const entry = await openImageGraph(page, file);
      const { branch, source, ret } = await computeTopology(page, entry);
      const taken = page.locator(`[data-graph-edge="taken"][data-source="${source}"]`);
      const originalEdge = (await taken.element()).elementId;
      // Replace the conditional with the same image's own return instruction.
      // The image is never run and this works unchanged for ARM64 and x86-64.
      const insns: { bytes: string; mnemonic: string }[] = await invoke(page, "pe_disassemble", { path: file, va: ret, kind: "forward", count: 1 });
      const digits = insns[0].bytes.trim().split(/\s+/);
      expect(digits.every(b => /^[0-9a-f]{2}$/i.test(b))).toBe(true);
      const hex = page.locator(hexPanelFor("pe-hex"));
      const input = hex.getByPlaceholder("Address or symbol...");
      await input.fill(va(BigInt(branch) & ~15n)); await input.press("Enter");
      for (let i = 0; i < digits.length; i++) {
        const address = BigInt(branch) + BigInt(i);
        const rowVA = va(address & ~15n);
        const unit = Number(address & 15n);
        const gutters = hex.locator(HEX_ADDRESS).filter({ hasText: new RegExp(`^${rowVA}$`, "i") });
        await expect(gutters.first()).toBeVisible(POLL);
        // A symbol in the middle of a hex row splits it into fragments.
        const fragment = (await gutters.evaluateAll(nodes => nodes.map(n => ({
          offset: n.dataset.address!, from: Number(n.dataset.unitFrom), to: Number(n.dataset.unitTo),
        })))).find(f => f.from <= unit && unit < f.to)!;
        const cell = hex.locator(`${HEX_ADDRESS}[data-address="${fragment.offset}"][data-unit-from="${fragment.from}"] + div span.cursor-pointer`).nth(unit - fragment.from);
        await cell.click();
        for (const digit of digits[i].toLowerCase()) await page.keyboard.press(digit);
        await expect(cell).toHaveText(digits[i].toUpperCase());
      }
      const apply = hex.locator('button[title="Apply changes"]');
      await expect(apply).toBeEnabled();
      const outgoing = page.locator(`[data-graph-edge][data-source="${source}"]`);
      await expect(outgoing).toHaveCount(2);
      expect((await taken.element()).elementId).toBe(originalEdge);
      await apply.click();
      const replaced = page.locator(`[data-graph-row="${branch}"]`);
      await expect(replaced).toContainText(new RegExp(`\\b${insns[0].mnemonic}\\b`, "i"), POLL);
      const owner = await replaced.evaluate(el => el.closest<HTMLElement>("[data-graph-block]")!.dataset.graphBlock!);
      await expect(page.locator(`[data-graph-edge][data-source="${owner}"]`)).toHaveCount(0);
      expect(readFileSync(file).equals(disk)).toBe(true);
      await closeActiveFile(page);
      await page.getByRole("dialog", { name: /^Save changes to / }).getByRole("button", { name: "Discard", exact: true }).click();
      await expect(activeFile(page)).toHaveCount(0, POLL);
      // A reopen must install the original topology, not the old dirty buffer.
      await openImageGraph(page, file);
      await computeTopology(page, entry);
      await closeActiveFile(page);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("labels a leaf without unwind data as partial and stops at its return", async ({ tauriPage: page }) => {
    test.skip(!IS_WINDOWS, "asm_loop is a MASM leaf with deliberately no FRAME/.pdata");
    const file = fixtureExe("hello_asm");
    await openPe(page, file);
    try {
      await pick(page, "pe-addr-mode", "VA");
      const leaf = await fileSymbol(page, file, "asm_loop");
      const caller = await fileSymbol(page, file, "main");
      await gotoVa(page, leaf);
      await dockTab(page, GRAPH).click();
      await expect(block(page, leaf)).toBeVisible(POLL);
      await expect(page.locator("[data-graph-partial]")).toBeVisible();
      await expect(page.locator("[data-graph-row]").filter({ hasText: /\bret\b/i })).toHaveCount(1);
      await expect(page.locator(`[data-graph-row="${caller}"]`)).toHaveCount(0);
    } finally { await closeActiveFile(page); }
  });
});
