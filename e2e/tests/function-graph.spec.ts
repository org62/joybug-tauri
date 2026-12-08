import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, navigateTo, type Page } from "../helpers/test-fixtures";
import { cleanupSession, clickWindowsMenuItem, closeWindow, contextPc, createAndStartSession, fixtureExe, goToWindow, invoke, resetDockLayout } from "../helpers/session-helpers";
import { configureMinimalStopSettings, continueSession, restoreDefaultSettings, setArmedBreakpoint, stepAndWaitForNewPc, waitForModuleSymbols, waitForPauseOn, waitForStatus, waitForStopped, waitForSymbolVa } from "../helpers/wait-helpers";
import { IS_WINDOWS } from "../helpers/launch-commands";
import { activeFile, closeActiveFile, gotoVa, openPe, pick } from "../helpers/pe-helpers";
import { ASM_LABEL_ROW, ASM_PANEL, ASM_ROW, HEX_ADDRESS, hexPanelFor } from "../helpers/selectors";
import { activateGraphEdge, checkOverviewReplacement, dockTab, dragEmptyCanvas, exerciseCamera, GRAPH, POLL, splitGraph } from "../helpers/graph-viewport";
import { withHeldLayout } from "../helpers/graph-layout-gate";
import { assemblyViewport } from "../helpers/assembly-viewport";

const va = (address: string | bigint | number) => `0x${BigInt(address).toString(16)}`;
const block = (page: Page, address: string) => page.locator(`[data-graph-block="${va(address)}"]`);
const pcRows = '[data-graph-row][data-pc="true"]';
const graphRow = (page: Page, address: string) => page.locator(`[data-graph-row="${address}"]`);
const listingRow = (page: Page, address: string) => page.locator(`${ASM_ROW}[data-address="${address}" i]`);

async function pausedLocation(page: Page, sessionId: string) {
  const { current_event, stop_address } = await invoke(page, "get_debug_session", { sessionId });
  return { stop: stop_address == null ? null : va(stop_address), pc: va(contextPc(current_event.context)!) };
}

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
  await expect(page.getByText("Instruction selection is shared with Disassembly.", { exact: true })).toBeVisible();
  const topology = await page.evaluate(() => ({
    blocks: [...document.querySelectorAll<HTMLElement>("[data-graph-block]")].map(b => ({ start: b.dataset.graphBlock!,
      top: b.offsetTop, bottom: b.offsetTop + b.offsetHeight,
      heading: b.querySelector("header")!.textContent!, full: b.querySelector("header")!.title,
      rows: [...b.querySelectorAll<HTMLElement>("[data-graph-row]")].map(row => ({ address: row.dataset.graphRow!, text: row.innerText })) })),
    edges: [...document.querySelectorAll<SVGPathElement>("[data-graph-edge]")].map(e => ({
      source: e.dataset.source!, target: e.dataset.target!, kind: e.dataset.graphEdge!, name: e.getAttribute("aria-label") })),
  }));
  const starts = topology.blocks.map(b => b.start);
  const entryBottom = topology.blocks.find(b => b.start === entry)!.bottom;
  const addresses = topology.blocks.flatMap(b => b.rows.map(r => r.address));
  expect(new Set(addresses).size).toBe(addresses.length);
  for (const b of topology.blocks) {
    expect(b.rows[0].address).toBe(b.start);
    expect(b.full).toBe(b.start);
    if (b.start !== entry) {
      expect(b.top).toBeGreaterThanOrEqual(entryBottom);
      expect(b.heading).toBe(`Block +0x${(BigInt(b.start) - BigInt(entry)).toString(16)}`);
    }
  }
  for (const edge of topology.edges) {
    expect(starts).toContain(edge.source);
    expect(starts).toContain(edge.target);
    expect(edge.name).toContain(edge.kind);
    expect(edge.name?.toLowerCase()).toContain(edge.source);
    expect(edge.name?.toLowerCase()).toContain(edge.target);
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

/** Check what the two views actually display, not just the IPC symbol payload. */
async function compareSymbols(page: Page, entry: string) {
  await gotoVa(page, entry);
  const label = page.locator(ASM_LABEL_ROW).filter({ hasText: /\bcompute\b/ }).first();
  await expect(label).toBeVisible(POLL);
  const entrySymbol = (await label.locator("[data-full-text]").getAttribute("data-full-text"))!;
  await expect(block(page, entry).locator("header")).toContainText(entrySymbol, POLL);
  const call = page.locator("[data-graph-row]").filter({ hasText: /\babove_threshold\b/ });
  await expect(call).toHaveCount(1, POLL);
  const callAddress = (await call.getAttribute("data-graph-row"))!;
  await gotoVa(page, callAddress);
  // A virtualized refresh can replace the row between a WebDriver element
  // lookup and a second text command. Sample both panes in the same DOM turn.
  await expect(async () => {
    const { operand, graph } = await page.evaluate(({ rows, va }) => ({
      operand: document.querySelector<HTMLElement>(`${rows}[data-address="${va}" i] [title^="Jump to "]`)?.innerText.trim(),
      graph: document.querySelector<HTMLElement>(`[data-graph-row="${va}"]`)?.innerText,
    }), { rows: ASM_ROW, va: callAddress });
    expect(operand).toContain("above_threshold");
    expect(graph).toContain(operand);
  }).toPass(POLL);
}

async function followListing(page: Page, branch: { next: string; source: string; branch: string }, entry: string, marker: string) {
  // Adjacent instructions in distinct blocks: Go To selects the successor;
  // a plain row click on its predecessor must independently select the source.
  const firstNode = (await block(page, entry).element()).elementId;
  await compareSymbols(page, entry);
  await gotoVa(page, branch.next);
  const next = graphRow(page, branch.next), branchRow = graphRow(page, branch.branch);
  await expect(next).toHaveAttribute("data-selected", "true", POLL);
  await expect(block(page, branch.next)).toHaveAttribute("data-selected", "true", POLL);
  const predecessor = listingRow(page, branch.branch);
  const mnemonic = predecessor.locator("span.text-syn-flow");
  await mnemonic.click();
  await expect(block(page, branch.source)).toHaveAttribute("data-selected", "true", POLL);
  await expect(branchRow).toHaveAttribute("data-selected", "true", POLL);
  await expect(predecessor).toHaveAttribute("data-highlight", "selected", POLL);

  // Row selection crosses the split; keyboard focus stays where the user clicked.
  await next.click();
  await expect(next).toHaveAttribute("data-selected", "true", POLL);
  await expect(listingRow(page, branch.next)).toHaveAttribute("data-highlight", "selected", POLL);
  await expect(async () => {
    const visible = (await assemblyViewport(page))?.rows;
    expect(visible?.find(r => r.address === BigInt(branch.next))?.highlight).toBe("selected");
  }).toPass(POLL);
  const selectedPaint = await next.evaluate(el => getComputedStyle(el).backgroundColor);
  expect(selectedPaint).not.toBe("rgba(0, 0, 0, 0)");
  expect(await listingRow(page, branch.next).evaluate(el => getComputedStyle(el).backgroundColor)).toBe(selectedPaint);
  const graph = page.getByRole("region", { name: "Function control-flow graph" });
  expect(await graph.evaluate(el => el.contains(document.activeElement))).toBe(true);
  // Edges move only the graph. Re-click the SAME listing row (its selection
  // never changed) to bring the graph back; VA equality alone is not a new intent.
  const alternate = page.locator(`[data-graph-edge="taken"][data-source="${branch.source}"]`);
  await alternate.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(`[data-graph-row="${branch.next}"][data-selected]`)).toHaveCount(0);
  const listedNext = listingRow(page, branch.next);
  await expect(listedNext).toHaveAttribute("data-highlight", "selected");
  await listedNext.locator("[data-full-text]").click();
  await expect(next).toHaveAttribute("data-selected", "true", POLL);
  await mnemonic.click();
  await expect(block(page, branch.source)).toHaveAttribute("data-selected", "true", POLL);
  await expect(branchRow).toHaveAttribute("data-selected", "true", POLL);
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
  await expect(graphRow(page, marker)).toHaveAttribute("data-selected", "true", POLL);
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
      const initial = await waitForPauseOn(page, sessionId, "InitialBreakpoint");
      const initialLocation = await pausedLocation(page, sessionId);
      expect(initialLocation.stop).toBe(va(initial.address));
      const locationGlyph = { name: /resume PC|stop site/i };
      await expect(listingRow(page, initialLocation.pc).getByRole("img", { name: "Resume PC", exact: true })).toBeVisible(POLL);
      await expect(page.locator(ASM_ROW).getByRole("img", locationGlyph)).toHaveCount(1);
      if (initialLocation.stop && initialLocation.pc !== initialLocation.stop) {
        const stopRow = listingRow(page, initialLocation.stop);
        await expect(stopRow).toBeVisible();
        await expect(stopRow).not.toHaveAttribute("data-highlight", "stop");
      }
      await waitForModuleSymbols(page, sessionId, "hello_c", { minSymbolCount: 1 });
      const entry = va(await waitForSymbolVa(page, sessionId, "hello_c", "compute"));
      const marker = va(await waitForSymbolVa(page, sessionId, "hello_c", "hello_c_marker"));
      await setArmedBreakpoint(page, sessionId, entry);
      await continueSession(page, sessionId);
      const event = await waitForPauseOn(page, sessionId, "Breakpoint");
      expect(va(event.address)).toBe(entry);
      const paused = await pausedLocation(page, sessionId);
      await clickWindowsMenuItem(page, "Code", GRAPH);
      const branch = await computeTopology(page, entry);
      await expect(page.locator(pcRows)).toHaveAttribute("data-graph-row", paused.pc);
      await splitGraph(page);
      await followListing(page, branch, entry, marker);
      // Consume a real graph pick in the mounted listing, then unmount it.
      // The PC is in compute; reopening at the PC cannot restore this row.
      const pick = page.locator("[data-graph-row]").nth(1);
      const picked = (await pick.getAttribute("data-graph-row"))!;
      await pick.click();
      await expect(listingRow(page, picked)).toHaveAttribute("data-highlight", "selected", POLL);
      await closeWindow(page, "Disassembly");
      await goToWindow(page, "Disassembly");
      await expect(async () => {
        const visible = (await assemblyViewport(page))?.rows;
        expect(visible?.find(r => r.address === BigInt(picked))?.highlight).toBe("selected");
      }).toPass(POLL);
      if (!await page.locator("[data-graph-overview]").isVisible()) {
        await dockTab(page, GRAPH).click();
        await splitGraph(page);
      }
      expect(await pausedLocation(page, sessionId)).toEqual(paused);
      // Stepping from the unchanged live PC supersedes the explicit marker
      // target. Only this deliberate debugger command may change the PC.
      await stepAndWaitForNewPc(page, sessionId, "step_in_debug_session");
      const stepLocation = await pausedLocation(page, sessionId), stepped = stepLocation.pc;
      await expect(page.locator(pcRows)).toHaveAttribute("data-graph-row", stepped, POLL);
      await expect(block(page, entry)).toBeVisible(POLL);
      await exerciseCamera(page, "live");
      await checkOverviewReplacement(page, stepped, marker);
      // rc-dock's active panel, not DOM focus, owns Ctrl+W. Both a grip
      // press and a captured drag on EMPTY canvas must transfer ownership.
      for (const gesture of ["grip", "canvas"]) {
        await page.locator(`${ASM_PANEL} input`).first().click();
        if (gesture === "grip") await page.getByRole("button", { name: "Move graph overview" }).click();
        else await dragEmptyCanvas(page);
        await page.keyboard.press("Control+w");
        await expect(dockTab(page, GRAPH)).toHaveCount(0);
        await expect(dockTab(page, "Disassembly")).toHaveClass(/dock-tab-active/);
        await goToWindow(page, GRAPH);
        await expect(block(page, entry)).toBeVisible(POLL);
        if (gesture === "grip" && !await page.locator(ASM_PANEL).isVisible()) await splitGraph(page);
      }
      await closeWindow(page, "Disassembly");
      await activateGraphEdge(page);
      await expect(dockTab(page, "Disassembly")).toHaveCount(0);
      expect(await pausedLocation(page, sessionId)).toEqual(stepLocation);
      await continueSession(page, sessionId);
      await waitForStatus(page, sessionId, "Running");
      await expect(page.locator(pcRows)).toHaveCount(0, POLL);
      await expect(page.locator("[data-graph-row]").getByRole("img", locationGlyph)).toHaveCount(0);
      await expect(block(page, entry)).toBeVisible();
      let fresh = "";
      await withHeldLayout(page, entry, async () => {
        const badge = page.locator('[data-activity-kind="function_graph"]');
        await expect(badge).toBeVisible(POLL);
        const elapsed = badge.locator("[data-activity-elapsed]");
        const seconds = async () => Number(/^PT(\d+)S$/.exec(await elapsed.getAttribute("datetime") ?? "")?.[1]);
        await expect.poll(seconds, POLL).toBeGreaterThan(await seconds());
        await invoke(page, "stop_debug_session", { sessionId });
        await waitForStopped(page, sessionId);
        await expect(page.getByText("Disassembly Graph unavailable", { exact: true })).toBeVisible(POLL);
        await expect(page.locator("[data-graph-block], [data-graph-overview]")).toHaveCount(0, POLL);
        // Worker disposal, not delivery of the held result, retires the job.
        await expect(badge).toHaveCount(0, POLL);
        await invoke(page, "start_debug_session", { sessionId });
        const restarted = await waitForPauseOn(page, sessionId, "InitialBreakpoint");
        const { stop, pc } = await pausedLocation(page, sessionId);
        expect(stop).toBe(va(restarted.address));
        fresh = pc;
        // The graph still opens at the event site, but only the register PC
        // gets a location glyph, even when the two are adjacent instructions.
        if (stop && stop !== pc) await expect(graphRow(page, stop)).toBeVisible(POLL);
        await expect(page.locator(pcRows)).toHaveAttribute("data-graph-row", fresh, POLL);
        await expect(graphRow(page, pc).getByRole("img", { name: "Resume PC", exact: true })).toBeVisible(POLL);
        await expect(page.locator("[data-graph-row]").getByRole("img", locationGlyph)).toHaveCount(1);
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
      await expect(dockTab(page, "Disassembly")).toHaveCount(0);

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
