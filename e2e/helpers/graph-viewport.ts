import { browser } from "@wdio/globals";
import { expect, type Locator, type Page } from "./test-fixtures";
import { assemblyViewport } from "./assembly-viewport";
import { gotoVa } from "./pe-helpers";
import { withHeldLayout } from "./graph-layout-gate";

export const GRAPH = "Disassembly Graph";
export const POLL = { timeout: 15_000, intervals: [50, 100] };
export const dockTab = (page: Page, title: string) => page.locator(".dock-tab", { hasText: new RegExp(`^${title}$`) });
type Point = { x: number; y: number };
type Edge = { source: string; target: string; kind: string };
const click = (page: Page, p: Point) => page.mouse.click(p.x, p.y);

/** Split the actual dock rather than changing styles or synthesizing scroll events. */
export async function splitGraph(page: Page) {
  const tab = dockTab(page, GRAPH);
  const box = (await tab.boundingBox())!;
  const panel = await tab.evaluate(el => {
    const r = el.closest(".dock-panel")!.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  try {
    await page.mouse.move(panel.x, panel.y, { steps: 5 });
    const target = page.locator(".dock-drop-bottom:not(.dock-drop-deep)");
    await expect(target).toBeVisible();
    const r = (await target.boundingBox())!;
    await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
    await expect(target).toHaveClass(/dock-drop-square-dropping/);
  } finally {
    await page.mouse.up();
  }
  await dockTab(page, "Disassembly").click();
  await expect(page.locator("[data-graph-overview]")).toBeVisible(POLL);
  await expect(dockTab(page, GRAPH)).toHaveClass(/dock-tab-active/);
}

/** Measure the current DOM in CSS pixels. Main SVG -> world -> overview uses the
 * real screen CTMs (the thumbnail has letterboxing). No parsing of SVG paths
 * and no assumptions about how a particular compiler arranged compute(). */
function graphScene(page: Page) {
  return page.evaluate(() => {
    const paths = [...document.querySelectorAll<SVGPathElement>("path[data-graph-edge]")];
    const first = paths[0];
    const view = first.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const rect = view.getBoundingClientRect();
    const inViewport = (p: Point) => p.x >= rect.left && p.y >= rect.top &&
      p.x <= rect.left + view.clientWidth && p.y <= rect.top + view.clientHeight;
    const overview = document.querySelector<SVGSVGElement>("[data-graph-overview]")!;
    const frame = overview.closest("[data-graph-overview-frame]")!.getBoundingClientRect();
    const covered = (p: Point) => p.x >= frame.left && p.x <= frame.right && p.y >= frame.top && p.y <= frame.bottom;
    const visible = (p: Point) => inViewport(p) && !covered(p);
    const outline = overview.querySelector<SVGRectElement>("[data-graph-viewport]")!.getBBox();
    const mini = (p: Point) => {
      const world = new DOMPoint(p.x, p.y).matrixTransform(first.ownerSVGElement!.getScreenCTM()!.inverse());
      // Probe centers stay inside the overview even at the layout's corners.
      const bounds = overview.viewBox.baseVal;
      const converted = new DOMPoint(Math.max(bounds.x + 1, Math.min(bounds.x + bounds.width - 1, world.x)),
        Math.max(bounds.y + 1, Math.min(bounds.y + bounds.height - 1, world.y))).matrixTransform(overview.getScreenCTM()!);
      return { x: converted.x, y: converted.y };
    };
    const center = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    const onScreen = (r: DOMRect) => r.right > rect.left && r.left < rect.left + view.clientWidth &&
      r.bottom > rect.top && r.top < rect.top + view.clientHeight;
    // For a landing, an address or mnemonic must actually be exposed. A row
    // whose visible strip is blank or hidden underneath the map isn't readable.
    const readable = (row: HTMLElement) => Array.from(row.querySelectorAll("span")).some(span => {
      const r = span.getBoundingClientRect();
      const x = (Math.max(rect.left, r.left) + Math.min(rect.right, r.right)) / 2;
      const y = (Math.max(rect.top, r.top) + Math.min(rect.bottom, r.bottom)) / 2;
      return onScreen(r) && visible({ x, y }) && row.contains(document.elementFromPoint(x, y));
    });
    const blocks = [...document.querySelectorAll<HTMLElement>("[data-graph-block]")].map(b => {
      const r = b.getBoundingClientRect();
      const rows = Array.from(b.querySelectorAll<HTMLElement>("[data-graph-row]"));
      return { start: b.dataset.graphBlock!, mini: mini(center(r)), visible: onScreen(r),
        centerVisible: visible(center(r)), selected: b.dataset.selected === "true",
        firstVisible: readable(rows[0]), lastVisible: readable(rows[rows.length - 1]),
        firstIntersects: onScreen(rows[0].getBoundingClientRect()), lastIntersects: onScreen(rows[rows.length - 1].getBoundingClientRect()) };
    });
    const edges = paths.map(path => {
      const len = path.getTotalLength();
      const point = (d: number) => path.getPointAtLength(d).matrixTransform(path.getScreenCTM()!);
      const port = (end: boolean) => {
        const p = point(end ? len : 0);
        // The exact tip meets the block border. Pick a real, uncovered pixel
        // on the adjacent stroke that is still closer to this port than its peer.
        const other = point(end ? 0 : len);
        let hit: Point | null = null;
        for (let d = 2; visible(p) && d < len / 2; d += 3) {
          const q = point(end ? len - d : d);
          const x = Math.round(q.x), y = Math.round(q.y);
          if (visible({ x, y }) && Math.hypot(x - p.x, y - p.y) < Math.hypot(x - other.x, y - other.y) &&
              document.elementFromPoint(x, y) === path) { hit = { x, y }; break; }
        }
        return { visible: visible(p), inViewport: inViewport(p), client: { x: p.x, y: p.y }, hit, mini: mini(p), nearBoundary: mini({
          x: p.x + Math.sign(p.x - other.x) * view.clientWidth * .42,
          y: p.y + Math.sign(p.y - other.y) * view.clientHeight * .42,
        }) };
      };
      const a = point(0), b = point(len);
      return { source: path.dataset.source!, target: path.dataset.target!, kind: path.dataset.graphEdge!,
        tail: port(false), head: port(true), midpoint: mini({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }) };
    });
    const box = (r: DOMRect) => ({ x: r.left, y: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom });
    return { blocks, edges, scroll: [view.scrollLeft, view.scrollTop], outline: [outline.x, outline.y],
      pane: box(rect), miniRect: box(frame),
      pc: document.querySelector<HTMLElement>('[data-graph-row][data-pc="true"]')?.dataset.graphRow ?? null };
  });
}

const same = (a: Edge, b: Edge) => a.source === b.source && a.target === b.target && a.kind === b.kind;

/** Pick by actual port visibility and pointer hit-testing, not block titles or
 * hardcoded row indices. Center short edges to see both ports; for a long
 * edge explore each endpoint's neighborhood. All camera moves are user clicks. */
async function findEdge(page: Page, both: boolean) {
  let scene = await graphScene(page);
  const candidates = scene.edges.filter(e => e.source !== e.target);
  const aims = both ? candidates.map(e => e.midpoint) : candidates.flatMap(e => [e.head.mini, e.tail.mini, e.head.nearBoundary, e.tail.nearBoundary]);
  for (let i = 0; i <= aims.length; i++) {
    const edge = scene.edges.find(e => {
      if (e.source === e.target) return false;
      if (both) return e.head.visible && e.tail.visible && !!e.head.hit && !!e.tail.hit;
      if (e.head.visible === e.tail.visible) return false;
      return e.head.visible ? e.head.hit && !e.tail.inViewport && !scene.blocks.find(b => b.start === e.source)!.lastIntersects
        : e.tail.hit && !e.head.inViewport && !scene.blocks.find(b => b.start === e.target)!.firstIntersects;
    });
    if (edge) return edge;
    if (i < aims.length) { await click(page, aims[i]); scene = await graphScene(page); }
  }
  throw new Error(`No hittable edge with ${both ? "both ports visible" : "one port and its opposite instruction offscreen"}: ${JSON.stringify(scene)}`);
}

async function expectLanding(page: Page, edge: Edge, target: boolean) {
  await expect(async () => {
    const scene = await graphScene(page);
    const block = scene.blocks.find(b => b.start === (target ? edge.target : edge.source))!;
    expect(block.selected).toBe(true);
    expect(target ? block.firstVisible : block.lastVisible).toBe(true);
  }).toPass(POLL);
}

/** Revealing an instruction need not reveal its port (especially in a tall
 * block). Re-acquire an uncovered stroke pixel on this exact edge, moving
 * the real camera with the overview only if the current view cannot hit it. */
async function clickPort(page: Page, edge: Edge, end: "head" | "tail", both = false) {
  const measure = async () => (await graphScene(page)).edges.find(e => same(e, edge))!;
  let current = await measure();
  const aims = [current.midpoint, current[end].mini, current[end].nearBoundary];
  for (let i = 0; i <= aims.length; i++) {
    const port = current[end];
    if (port.visible && port.hit && (!both || (current.head.visible && current.tail.visible))) {
      await click(page, port.hit);
      return;
    }
    if (i < aims.length) { await click(page, aims[i]); current = await measure(); }
  }
  throw new Error(`No hittable ${end} on ${edge.kind} ${edge.source} → ${edge.target}`);
}

async function dragGrip(page: Page, grip: Locator, dx: number, dy: number) {
  const r = (await grip.boundingBox())!;
  const p = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  const end = await page.evaluate(({ x, y }) => ({
    x: Math.min(window.innerWidth - 1, Math.max(1, x)),
    y: Math.min(window.innerHeight - 1, Math.max(1, y)),
  }), { x: p.x + dx, y: p.y + dy });
  // Keep the button held in one native gesture. WebView2 can report
  // buttons=0 between separate performActions calls, releasing pointer capture.
  await browser.action("pointer")
    .move({ x: Math.round(p.x), y: Math.round(p.y) }).down({ button: "left" })
    .move({ x: Math.round(end.x), y: Math.round(end.y), duration: 160 })
    .up({ button: "left" }).perform();
}

/** Exercise both real handles before clicking the transformed map. Bounds
 * come from the split, not the desktop, and don't assume a particular DPI. */
async function positionOverview(page: Page) {
  const start = await graphScene(page);
  const initial = start.miniRect, pane = start.pane;
  const move = page.locator("[data-graph-overview-move]");
  const resize = page.locator("[data-graph-overview-resize]");
  expect(pane.right - initial.right).toBeLessThan(initial.x - pane.x);
  expect(pane.bottom - initial.bottom).toBeLessThan(initial.y - pane.y);
  const measure = async () => {
    const s = await graphScene(page), frame = s.miniRect;
    expect(frame.x).toBeGreaterThanOrEqual(pane.x - 1);
    expect(frame.y).toBeGreaterThanOrEqual(pane.y - 1);
    expect(frame.right).toBeLessThanOrEqual(pane.right + 1);
    expect(frame.bottom).toBeLessThanOrEqual(pane.bottom + 1);
    expect(s.scroll).toEqual(start.scroll);
    expect(s.outline).toEqual(start.outline);
    expect(s.blocks.filter(b => b.selected).map(b => b.start)).toEqual(start.blocks.filter(b => b.selected).map(b => b.start));
    expect(s.pc).toBe(start.pc);
    return frame;
  };
  // Reach beyond the pane with the top-left resize handle. The box must
  // grow in both dimensions, without pushing its anchored corner offscreen.
  await dragGrip(page, resize, -pane.width, -pane.height);
  const large = await measure();
  expect(large.width).toBeGreaterThan(initial.width);
  expect(large.height).toBeGreaterThan(initial.height);
  expect(Math.abs(large.right - initial.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(large.bottom - initial.bottom)).toBeLessThanOrEqual(1);
  // Leave a compact, non-default map. Check keyboard resizing independently
  // of the pointer resize, and keyboard movement independently of the drag.
  await dragGrip(page, resize, large.width - initial.width, large.height - initial.height);
  const smaller = await measure();
  expect(smaller.width).toBeLessThan(large.width);
  await resize.press("ArrowRight");
  const resized = await measure();
  expect(resized.width).toBeLessThan(smaller.width);
  await dragGrip(page, move, -pane.width, -pane.height);
  const corner = await measure();
  expect(corner.x).toBeLessThan(initial.x);
  expect(corner.y).toBeLessThan(initial.y);
  expect(corner.width).toBe(resized.width);
  await move.press("ArrowRight");
  await move.press("ArrowDown");
  const placed = await measure();
  expect(placed.x).toBeGreaterThan(corner.x);
  expect(placed.y).toBeGreaterThan(corner.y);
  expect(placed.width).toBe(corner.width);
  return { left: corner.x - pane.x, top: corner.y - pane.y, right: pane.right - initial.right, bottom: pane.bottom - initial.bottom };
}

/** Enter on a both-in-viewport edge normally goes forward. Cover ONLY its
 * tail with the real overlay: Enter must now expose the source terminator. */
async function coveredTail(page: Page, inset: { left: number; top: number; right: number; bottom: number }) {
  const move = page.locator("[data-graph-overview-move]");
  let scene = await graphScene(page);
  // Overview positions remain fixed while panning. Try edge midpoints until
  // both ports are on screen with room to cover one without the other.
  const aims = scene.edges.filter(e => e.source !== e.target).map(e => e.midpoint);
  for (let i = 0; i <= aims.length; i++) {
    const f = scene.miniRect, p = scene.pane;
    const selected = scene.blocks.find(b => b.selected)?.start;
    for (const e of scene.edges) {
      if (e.source === selected || e.source === e.target || !e.head.inViewport || !e.tail.inViewport) continue;
      const head = e.head.client, tail = e.tail.client;
      // Put the near edge of the overlay just beyond the covered port,
      // facing the exposed one. Clamp to the observed default dock margins.
      const x = Math.min(p.right - f.width - inset.right, Math.max(p.x + inset.left,
        tail.x - (head.x > tail.x ? f.width - 5 : 5)));
      const y = Math.min(p.bottom - f.height - inset.bottom, Math.max(p.y + inset.top,
        tail.y - (head.y > tail.y ? f.height - 5 : 5)));
      const inside = (at: Point, pad: number) => at.x >= x - pad && at.x <= x + f.width + pad &&
        at.y >= y - pad && at.y <= y + f.height + pad;
      if (!inside(tail, -2) || inside(head, 2)) continue;
      await dragGrip(page, move, x - f.x, y - f.y);
      const edge = page.locator(`[data-graph-edge="${e.kind}"][data-source="${e.source}"][data-target="${e.target}"]`);
      await edge.evaluate(el => el.focus({ preventScroll: true }));
      const placed = (await graphScene(page)).edges.find(r => same(r, e))!;
      expect(placed.tail.inViewport && !placed.tail.visible && placed.head.visible).toBe(true);
      await page.keyboard.press("Enter");
      await expectLanding(page, e, false);
      return;
    }
    if (i < aims.length) { await click(page, aims[i]); scene = await graphScene(page); }
  }
  throw new Error("No edge with room for the overview to cover only its tail");
}

export async function exerciseCamera(page: Page, host: "live" | "image") {
  const snap = (stage: string) => page.screenshot(`e2e/results/graph/${host}-${stage}.png`);
  await snap("split");
  const inset = await positionOverview(page);
  const initial = await graphScene(page);
  const listing = (await assemblyViewport(page))!.rows.map(r => r.address);
  const hidden = initial.blocks.find(b => !b.visible);
  expect(hidden).toBeTruthy();
  await click(page, hidden!.mini);
  await expect(async () => {
    const s = await graphScene(page);
    expect(s.blocks.find(b => b.start === hidden!.start)!.centerVisible).toBe(true);
    expect(s.scroll).not.toEqual(initial.scroll);
    expect(s.outline).not.toEqual(initial.outline);
    expect(s.miniRect).toEqual(initial.miniRect);
    expect(s.blocks.filter(b => b.selected).map(b => b.start)).toEqual(initial.blocks.filter(b => b.selected).map(b => b.start));
    expect(s.pc).toBe(initial.pc);
  }).toPass(POLL);
  await snap("overview");

  const one = await findEdge(page, false);
  const toTarget = one.tail.visible;
  const before = (await graphScene(page)).scroll;
  await click(page, (toTarget ? one.tail.hit : one.head.hit)!);
  await expectLanding(page, one, toTarget);
  expect((await graphScene(page)).scroll).not.toEqual(before);
  await clickPort(page, one, toTarget ? "head" : "tail");
  await expectLanding(page, one, !toTarget);

  // Each click below starts with BOTH ends visible. Re-pan between them: the
  // first click legitimately centers the source and can move the other port out.
  const both = await findEdge(page, true);
  await click(page, both.head.hit!);
  await expectLanding(page, both, false);
  await clickPort(page, both, "tail", true);
  await expectLanding(page, both, true);
  await coveredTail(page, inset);
  expect((await assemblyViewport(page))!.rows.map(r => r.address)).toEqual(listing);

  // Theme changes remount rc-dock. Wait for the real geometry to return before
  // recording the new palette; restore the starting theme for later specs.
  const toggle = page.getByRole("button", { name: /^Switch to (dark|light) mode$/ });
  const toLight = (await toggle.getAttribute("aria-label")) === "Switch to light mode";
  await snap(toLight ? "dark" : "light");
  await toggle.click();
  try {
    await expect(toggle).toHaveAttribute("aria-label", toLight ? "Switch to dark mode" : "Switch to light mode");
    await expect(page.locator("[data-graph-block]").first()).toBeVisible(POLL);
    await snap(toLight ? "light" : "dark");
  } finally { await toggle.click(); }
  await expect(page.locator("[data-graph-overview]")).toBeVisible(POLL);
}

/** Revisit a measured function with the map exactly over its formerly
 * readable address. Hold the layout so the mouse is released while the
 * captured grip is detached, not by a replacement grip at the same pixel. */
export async function checkOverviewReplacement(page: Page, target: string, other: string) {
  const frame = page.locator("[data-graph-overview-frame]");
  const grip = page.locator("[data-graph-overview-move]");
  const row = page.locator(`[data-graph-row="${other}"]`);
  const address = row.locator("span").first();
  await gotoVa(page, other);
  await expect(address).toBeVisible(POLL);
  const original = (await address.boundingBox())!;
  const x = original.x + original.width / 2, y = original.y + original.height / 2;
  await gotoVa(page, target);
  await expect(row).toHaveCount(0, POLL);
  await expect(page.locator(`[data-graph-row="${target}"]`)).toBeVisible(POLL);
  const initial = (await frame.boundingBox())!;
  await dragGrip(page, grip, x - initial.x - initial.width / 2, y - initial.y - initial.height / 2);
  const placed = (await frame.boundingBox())!;
  expect(await frame.evaluate((el, p) => el.contains(document.elementFromPoint(p.x, p.y)), { x, y })).toBe(true);
  const g = (await grip.boundingBox())!;
  const cx = g.x + g.width / 2, cy = g.y + g.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  let held = true;
  try {
    await withHeldLayout(page, other, async () => {
      await expect(grip).toHaveCount(0);
      await page.mouse.up();
      held = false;
    }, () => gotoVa(page, other));
  } finally { if (held) await page.mouse.up(); }
  await expect(address).toBeVisible(POLL);
  await expect(page.locator(`[data-graph-block="${other}"]`)).toHaveAttribute("data-selected", "true");
  expect(await frame.boundingBox()).toEqual(placed);
  expect(await address.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  })).toBe(true);
  // Hovering the new button must not continue a drag from its old instance.
  await page.mouse.move(cx + g.width / 4, cy);
  expect(await frame.boundingBox()).toEqual(placed);
  await gotoVa(page, target);
  await expect(page.locator(`[data-graph-row="${target}"]`)).toBeVisible(POLL);
}

/** A graph without a listing still has focusable, keyboard-activatable edges. */
export async function activateGraphEdge(page: Page) {
  const edge = await findEdge(page, true);
  const hit = page.locator(`[data-graph-edge="${edge.kind}"][data-source="${edge.source}"][data-target="${edge.target}"]`);
  await hit.focus();
  // Native focus can scroll SVG descendants, so measure the ports afterward.
  const focused = (await graphScene(page)).edges.find(e => same(e, edge))!;
  await page.keyboard.press("Enter");
  await expectLanding(page, edge, !(focused.head.visible && !focused.tail.visible));
}
