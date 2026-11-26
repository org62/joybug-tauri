import { writeFileSync } from "node:fs";
import { browser } from "@wdio/globals";
import { expect, type Locator, type Page } from "./test-fixtures";
import { assemblyViewport } from "./assembly-viewport";
import { gotoVa } from "./pe-helpers";
import { ASM_PANEL } from "./selectors";
import { withHeldLayout } from "./graph-layout-gate";

export const GRAPH = "Disassembly Graph";
export const POLL = { timeout: 15_000, intervals: [50, 100] };
export const dockTab = (page: Page, title: string) => page.locator(".dock-tab", { hasText: new RegExp(`^${title}$`) });
type Point = { x: number; y: number };
type Edge = { source: string; target: string; kind: string };
const click = (page: Page, p: Point) => page.mouse.click(p.x, p.y);

/** Split the actual dock rather than changing styles or synthesizing scroll events. */
export async function splitGraph(page: Page) {
  // Clicking a graph instruction while Disassembly is hidden must not promote
  // the listing tab. The same two tabs will be visibly split below.
  const listingTab = dockTab(page, "Disassembly");
  const wasActive = await listingTab.evaluate(el => el.classList.contains("dock-tab-active"));
  const entryRow = page.locator("[data-graph-row]").first();
  await entryRow.click();
  await expect(entryRow).toHaveAttribute("data-selected", "true", POLL);
  expect(await listingTab.evaluate(el => el.classList.contains("dock-tab-active"))).toBe(wasActive);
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

/** Measure in CSS pixels. The two real screen CTMs convert between the
 * zoomed scene and its overview without parsing paths or assuming a CFG shape. */
function graphScene(page: Page) {
  return page.evaluate(() => {
    const paths = [...document.querySelectorAll<SVGPathElement>("path[data-graph-edge]")];
    const first = paths[0];
    const view = first.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const rect = view.getBoundingClientRect();
    const inViewport = (p: Point) => p.x >= rect.left && p.y >= rect.top &&
      p.x <= rect.left + view.clientWidth && p.y <= rect.top + view.clientHeight;
    const overview = document.querySelector<SVGSVGElement>("[data-graph-overview]")!;
    const overlay = overview.closest("[data-graph-overview-frame]")!, frame = overlay.getBoundingClientRect();
    const visible = (p: Point) => inViewport(p) && !overlay.contains(document.elementFromPoint(p.x, p.y));
    const outline = overview.querySelector<SVGRectElement>("[data-graph-viewport]")!.getBBox();
    const surface = overview.getBoundingClientRect(), vb = overview.viewBox.baseVal;
    const grips = [...overlay.querySelectorAll("button")].map(b => b.getBoundingClientRect());
    const sceneSvg = first.ownerSVGElement!;
    const toWorld = sceneSvg.getScreenCTM()!.inverse(), toMap = overview.getScreenCTM()!;
    const mini = (p: Point) => {
      const world = new DOMPoint(p.x, p.y).matrixTransform(toWorld).matrixTransform(toMap);
      const x = Math.round(Math.max(surface.left + 1, Math.min(surface.right - 1, world.x)));
      const y = Math.round(Math.max(surface.top + 1, Math.min(surface.bottom - 1, world.y)));
      if (overview.contains(document.elementFromPoint(x, y))) return { x, y, direct: true };
      // A grip can cover the projection. For camera exploration only, aim at
      // the nearest exposed map pixel alongside it; exact probe tests use direct.
      const xs = [x, ...grips.flatMap(r => [Math.floor(r.left - 1), Math.ceil(r.right + 1)])];
      const ys = [y, ...grips.flatMap(r => [Math.floor(r.top - 1), Math.ceil(r.bottom + 1)])];
      const aim = xs.flatMap(x => ys.map(y => ({ x, y }))).filter(p => p.x > surface.left && p.x < surface.right &&
        p.y > surface.top && p.y < surface.bottom && overview.contains(document.elementFromPoint(p.x, p.y)))
        .sort((a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y))[0];
      if (!aim) throw new Error("Graph overview controls cover the entire map");
      return { ...aim, direct: false };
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
        firstSelected: rows[0].dataset.selected === "true", lastSelected: rows[rows.length - 1].dataset.selected === "true",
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
    const pc = document.querySelector<HTMLElement>('[data-graph-row][data-pc="true"]');
    return { blocks, edges, scroll: [view.scrollLeft, view.scrollTop], outline: [outline.x, outline.y],
      pane: box(rect), miniRect: box(frame), mapRect: box(surface), mapAspect: vb.width / vb.height,
      mapBounds: [vb.x, vb.y, vb.width, vb.height], graphBounds: [0, 0, sceneSvg.width.baseVal.value, sceneSvg.height.baseVal.value],
      pc: pc?.dataset.graphRow ?? null, pcVisible: pc ? readable(pc) : false };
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
    expect(target ? block.firstSelected : block.lastSelected).toBe(true);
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
  await drag(p, end);
}

/** The held assertion runs after a single native down+move sequence but
 * before releasing capture. A click-only implementation cannot satisfy it. */
async function drag(from: Point, to: Point, whileHeld?: () => Promise<void>) {
  const action = browser.action("pointer")
    .move({ x: Math.round(from.x), y: Math.round(from.y) }).down({ button: "left" })
    .move({ x: Math.round(to.x), y: Math.round(to.y), duration: 160 });
  if (!whileHeld) { await action.up({ button: "left" }).perform(); return; }
  await action.perform(true);
  try { await whileHeld(); } finally { await browser.action("pointer").up({ button: "left" }).perform(); }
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
    // A fixed 16:9 box may preserve the graph's proportions but waste most
    // of a tall function's map on letterboxing. Compare the actual SVG surface.
    expect(Math.abs(s.mapRect.width - s.mapRect.height * s.mapAspect)).toBeLessThanOrEqual(2);
    expect(s.mapBounds).toEqual(s.graphBounds); // Pan margins and viewport underfill do not belong to the map.
    expect(s.scroll).toEqual(start.scroll);
    expect(s.outline).toEqual(start.outline);
    expect(s.blocks.filter(b => b.selected).map(b => b.start)).toEqual(start.blocks.filter(b => b.selected).map(b => b.start));
    expect(s.pc).toBe(start.pc);
    return { ...frame, map: s.mapRect };
  };
  // Drive the full available range: a default can already be at either limit.
  await dragGrip(page, resize, -pane.width, -pane.height);
  const large = await measure();
  await dragGrip(page, resize, large.width, large.height);
  const small = await measure();
  expect(small.map.width).toBeLessThan(large.map.width);
  expect(small.map.height).toBeLessThan(large.map.height);
  expect(Math.abs(small.right - initial.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(small.bottom - initial.bottom)).toBeLessThanOrEqual(1);
  await dragGrip(page, resize, (small.map.width - large.map.width) / 2, (small.map.height - large.map.height) / 2);
  const smaller = await measure();
  expect(smaller.map.width).toBeGreaterThan(small.map.width);
  await resize.press("ArrowRight");
  const resized = await measure();
  expect(resized.map.width).toBeLessThan(smaller.map.width);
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
  const lower = page.locator("[data-graph-overview-resize-bottom]");
  // The frame is near the upper left, leaving room to grow down and right.
  const grip = (await lower.boundingBox())!;
  expect(Math.abs(grip.x + grip.width - placed.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(grip.y + grip.height - placed.bottom)).toBeLessThanOrEqual(1);
  await dragGrip(page, lower, placed.width / 2, placed.height / 2);
  const expanded = await measure();
  expect(expanded.map.height).toBeGreaterThan(placed.map.height);
  expect(expanded.map.width).toBeGreaterThan(placed.map.width);
  expect(Math.abs(expanded.y - placed.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(expanded.x - placed.x)).toBeLessThanOrEqual(1);
  await dragGrip(page, lower, placed.map.width - expanded.map.width, placed.map.height - expanded.map.height);
  const restored = await measure();
  expect(restored.map.height).toBeLessThan(expanded.map.height);
  expect(Math.abs(restored.y - placed.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(restored.x - placed.x)).toBeLessThanOrEqual(1);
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
    const f = scene.miniRect, m = scene.mapRect, p = scene.pane;
    const selected = scene.blocks.find(b => b.selected)?.start;
    for (const e of scene.edges) {
      if (e.source === selected || e.source === e.target || !e.head.inViewport || !e.tail.inViewport) continue;
      const head = e.head.client, tail = e.tail.client;
      // Put the near edge of the overlay just beyond the covered port,
      // facing the exposed one. Clamp to the observed default dock margins.
      const x = Math.min(p.right - f.width - inset.right, Math.max(p.x + inset.left,
        tail.x - (m.x - f.x) - (head.x > tail.x ? m.width - 5 : 5)));
      const y = Math.min(p.bottom - f.height - inset.bottom, Math.max(p.y + inset.top,
        tail.y - (m.y - f.y) - (head.y > tail.y ? m.height - 5 : 5)));
      const frameCoversHead = head.x >= x - 2 && head.x <= x + f.width + 2 && head.y >= y - 2 && head.y <= y + f.height + 2;
      const mx = x + m.x - f.x, my = y + m.y - f.y;
      if (tail.x < mx + 2 || tail.x > mx + m.width - 2 || tail.y < my + 2 || tail.y > my + m.height - 2 || frameCoversHead) continue;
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

/** Perform a real background drag without first clicking or focusing the graph. */
export async function dragEmptyCanvas(page: Page) {
  const scene = await graphScene(page);
  const probe = await page.evaluate(() => {
    const svg = document.querySelector<SVGPathElement>("[data-graph-edge]")!.ownerSVGElement!;
    const view = svg.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const r = view.getBoundingClientRect();
    for (const fy of [.27, .73, .18, .82]) {
      for (const fx of [.35, .65, .16, .84, .5]) {
        const x = Math.round(r.x + r.width * fx), y = Math.round(r.y + r.height * fy);
        const hit = document.elementFromPoint(x, y);
        if (hit && view.contains(hit) && !hit.closest("[data-graph-edge],[data-graph-block]")) {
          const dy = view.scrollTop >= 40 ? 32 : -32;
          return { x, y, dy, top: view.scrollTop };
        }
      }
    }
    throw new Error("No exposed empty graph canvas to drag");
  });
  await drag(probe, { x: probe.x, y: probe.y + probe.dy });
  await expect(async () => {
    const s = await graphScene(page);
    expect(Math.abs(s.scroll[1] - (probe.top - probe.dy))).toBeLessThanOrEqual(2);
    expect(s.blocks.filter(b => b.selected).map(b => b.start)).toEqual(scene.blocks.filter(b => b.selected).map(b => b.start));
    expect(s.pc).toBe(scene.pc);
  }).toPass(POLL);
  return probe;
}

async function panAndZoom(page: Page) {
  const { mapRect: map } = await graphScene(page);
  await click(page, { x: map.x + map.width / 2, y: map.y + map.height / 2 });
  const probe = await dragEmptyCanvas(page);

  const worldAtCursor = () => page.evaluate(p => {
    const svg = document.querySelector<SVGPathElement>("[data-graph-edge]")!.ownerSVGElement!;
    const ctm = svg.getScreenCTM()!, w = new DOMPoint(p.x, p.y).matrixTransform(ctm.inverse());
    const v = svg.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    return { x: w.x, y: w.y, scale: ctm.a, left: v.scrollLeft, maxLeft: v.scrollWidth - v.clientWidth };
  }, probe);
  const before = await worldAtCursor();
  await page.mouse.move(probe.x, probe.y);
  await page.keyboard.down("Control");
  try { await page.mouse.wheel(0, -120); } finally { await page.keyboard.up("Control"); }
  await expect(async () => {
    const after = await worldAtCursor();
    expect(after.scale).toBeGreaterThan(before.scale);
    expect(Math.abs(after.y - before.y) * after.scale).toBeLessThanOrEqual(2);
    // A graph narrower than its panel can't scroll horizontally. The native
    // scrollbar must clamp there, not invent a second camera translation.
    const anchoredLeft = after.left + (before.x - after.x) * after.scale;
    expect(Math.abs(after.left - Math.max(0, Math.min(after.maxLeft, anchoredLeft)))).toBeLessThanOrEqual(2);
  }).toPass(POLL);
}

/** Save four tight native-resolution corners from one actual screenshot.
 * Keep the surrounding canvas: a rectangular header bleeding through the
 * top corner is invisible in a crop that stops at the node border. */
async function captureCorners(page: Page, path: string) {
  const findNode = () => page.evaluate(() => {
    const nodes = [...document.querySelectorAll<HTMLElement>("[data-graph-block]")];
    const v = nodes[0].closest('[data-slot="scroll-area-viewport"]')!.getBoundingClientRect();
    const frame = document.querySelector("[data-graph-overview-frame]")!.getBoundingClientRect();
    for (const node of nodes.sort((a, b) => Number(b.dataset.selected === "true") - Number(a.dataset.selected === "true"))) {
      const r = node.getBoundingClientRect(), gap = 8;
      if (r.left < v.left + gap || r.right > v.right - gap || r.top < v.top + gap || r.bottom > v.bottom - gap) continue;
      if (r.left - gap < frame.right && r.right + gap > frame.left && r.top - gap < frame.bottom && r.bottom + gap > frame.top) continue;
      return { x: r.left, y: r.top, right: r.right, bottom: r.bottom };
    }
    return null;
  });
  let r = await findNode();
  if (!r) {
    for (const block of (await graphScene(page)).blocks) {
      await click(page, block.mini);
      r = await findNode();
      if (r) break;
    }
  }
  if (!r) throw new Error("No unobscured graph node for the corner comparison");
  const png = await page.evaluate(async ({ rect, image }) => {
    const bitmap = new Image();
    bitmap.src = `data:image/png;base64,${image}`;
    await bitmap.decode();
    const sx = bitmap.width / window.innerWidth, sy = bitmap.height / window.innerHeight;
    const w = Math.round(24 * sx), h = Math.round(24 * sy);
    const crop = document.createElement("canvas"); crop.width = 2 * w; crop.height = 2 * h;
    const ctx = crop.getContext("2d")!;
    for (const j of [0, 1]) for (const i of [0, 1]) {
      const x = (i ? rect.right - 16 : rect.x - 8) * sx, y = (j ? rect.bottom - 16 : rect.y - 8) * sy;
      ctx.drawImage(bitmap, Math.round(x), Math.round(y), w, h, i * w, j * h, w, h);
    }
    return crop.toDataURL().split(",")[1];
  }, { rect: r, image: await browser.takeScreenshot() });
  writeFileSync(path, Buffer.from(png, "base64"));
}

export async function exerciseCamera(page: Page, host: "live" | "image") {
  const snap = (stage: string) => page.screenshot(`e2e/results/graph/${host}-${stage}.png`);
  await snap("split");
  if (host === "live") {
    // The preceding step established automatic PC-follow, not an explicit
    // selection. Follow an edge away WITHOUT changing that shared intent.
    const scene = await graphScene(page);
    expect(scene.pcVisible).toBe(true);
    expect(scene.blocks.some(b => b.selected)).toBe(false);
    const offscreen = new Set(scene.blocks.filter(b => !b.visible).map(b => b.start));
    const remote = scene.edges.filter(e => offscreen.has(e.target))
      .sort((a, b) => Math.abs(b.head.client.y - scene.pane.y - scene.pane.height / 2) -
        Math.abs(a.head.client.y - scene.pane.y - scene.pane.height / 2))[0];
    expect(remote).toBeTruthy();
    await clickPort(page, remote, "tail");
    await expectLanding(page, remote, true);
    expect((await graphScene(page)).pcVisible).toBe(false);
    await page.locator(`${ASM_PANEL} button[title^="Go to PC"]`).click();
    await expect(async () => {
      const reset = await graphScene(page);
      expect(reset.pc).toBe(scene.pc);
      expect(reset.pcVisible).toBe(true);
      expect(reset.blocks.some(b => b.selected)).toBe(false);
    }).toPass(POLL);
  }
  const inset = await positionOverview(page);
  const initial = await graphScene(page);
  const listing = (await assemblyViewport(page))!.rows.map(r => r.address);
  const hidden = initial.blocks.find(b => !b.visible && b.mini.direct);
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
  // Drag away from the *current* outline center. A jump on pointerdown,
  // followed by a jump on release, must not look like a working live drag.
  const clicked = await graphScene(page);
  const destination = clicked.blocks.find(b => !b.visible && b.mini.direct)!;
  expect(destination).toBeTruthy();
  await drag(hidden!.mini, destination.mini, async () => {
    await expect(async () => {
      const s = await graphScene(page);
      expect(s.blocks.find(b => b.start === destination.start)!.centerVisible).toBe(true);
      expect(s.outline).not.toEqual(clicked.outline);
      expect(s.miniRect).toEqual(initial.miniRect);
      expect(s.blocks.filter(b => b.selected).map(b => b.start)).toEqual(initial.blocks.filter(b => b.selected).map(b => b.start));
      expect(s.pc).toBe(initial.pc);
    }).toPass(POLL);
  });
  await panAndZoom(page);
  await snap("zoom");

  const one = await findEdge(page, false);
  const toTarget = one.tail.visible;
  const before = (await graphScene(page)).scroll;
  await click(page, (toTarget ? one.tail.hit : one.head.hit)!);
  await expectLanding(page, one, toTarget);
  expect((await graphScene(page)).scroll).not.toEqual(before);
  await clickPort(page, one, toTarget ? "head" : "tail");
  await expectLanding(page, one, !toTarget);
  await page.getByRole("button", { name: "Reset graph zoom" }).click();
  await expect(page.locator("[data-graph-zoom]")).toHaveAttribute("data-graph-zoom", "1", POLL);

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
  await captureCorners(page, `e2e/results/graph/${host}-${toLight ? "dark" : "light"}-corners.png`);
  await toggle.click();
  try {
    await expect(toggle).toHaveAttribute("aria-label", toLight ? "Switch to dark mode" : "Switch to light mode");
    await expect(page.locator("[data-graph-block]").first()).toBeVisible(POLL);
    await snap(toLight ? "light" : "dark");
    await captureCorners(page, `e2e/results/graph/${host}-${toLight ? "light" : "dark"}-corners.png`);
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
  const initialMap = (await page.locator("[data-graph-overview]").boundingBox())!;
  await dragGrip(page, grip, x - initialMap.x - initialMap.width / 2, y - initialMap.y - initialMap.height / 2);
  const placed = await frame.boundingBox();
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
  // The next function has a different aspect ratio. Size may legitimately
  // change; the replacement must not inherit the old grip's active drag.
  const replacedFrame = await frame.boundingBox();
  expect(await address.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  })).toBe(true);
  // Hovering the new button must not continue a drag from its old instance.
  await page.mouse.move(cx + g.width / 4, cy);
  expect(await frame.boundingBox()).toEqual(replacedFrame);
  await gotoVa(page, target);
  await expect(page.locator(`[data-graph-row="${target}"]`)).toBeVisible(POLL);
  expect(await frame.boundingBox()).toEqual(placed);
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
  // An explicit row click publishes its selection even when no listing is
  // mounted. It must not open a listing tab merely to show that selection.
  const selected = page.locator('[data-graph-row][data-selected="true"]');
  const point = await selected.evaluate(row => {
    for (const span of row.querySelectorAll("span")) {
      const r = span.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (r.width && row.contains(document.elementFromPoint(x, y))) return { x, y };
    }
    throw new Error("Selected instruction has no exposed address or mnemonic");
  });
  await click(page, point);
  expect(await page.getByRole("region", { name: "Function control-flow graph" })
    .evaluate(el => el.contains(document.activeElement))).toBe(true);
}
