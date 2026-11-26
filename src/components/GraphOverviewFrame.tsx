import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import type { GraphScene } from "@/lib/layoutFunctionGraph";
import { CornerGrip } from "@/components/ui/corner-grip";
import { GraphOverviewMap } from "./GraphOverviewMap";

type Size = { width: number; height: number };
type Frame = Size & { x: number; y: number; extent: number };
type Operation = "move" | "top-left" | "bottom-right";
interface Placement { right: number | null; bottom: number | null; extent: number | null }
interface Geometry {
  ux: number; uy: number; max: number;
}
const GAP = 12; // Leave both native scrollbars accessible.
// Leave a strip of the map accessible between adjacent 20px grip targets.
const MIN_FRAME = 2 * 20 + 8;
export const OVERVIEW_MAX_FRACTION = .6;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

// Scale one dimension from the other; controls never determine the SVG's aspect ratio.
function geometry(size: Size, aspect: number): Geometry | null {
  const maxW = Math.min(size.width - 2 * GAP, size.width * OVERVIEW_MAX_FRACTION);
  const maxH = Math.min(size.height - 2 * GAP, size.height * OVERVIEW_MAX_FRACTION);
  if (Math.min(maxW, maxH) < MIN_FRAME) return null;
  const ux = Math.min(1, aspect), uy = Math.min(1, 1 / aspect);
  return { ux, uy, max: Math.min(maxW / ux, maxH / uy) };
}

function fit(p: Placement, size: Size, g: Geometry): Frame {
  const extent = clamp(p.extent ?? Math.min(160 / g.ux, 90 / g.uy), MIN_FRAME, g.max);
  const width = Math.max(MIN_FRAME, extent * g.ux), height = Math.max(MIN_FRAME, extent * g.uy);
  return { width, height, extent,
    x: clamp((p.right ?? size.width - GAP) - width, GAP, size.width - GAP - width),
    y: clamp((p.bottom ?? size.height - GAP) - height, GAP, size.height - GAP - height) };
}

export function GraphOverviewFrame({ frameRef, viewport, size, scene, margin, zoom }: {
  frameRef: RefObject<HTMLDivElement>; viewport: HTMLDivElement | null; size: Size; scene: GraphScene | null;
  margin: number; zoom: number;
}) {
  const [placement, setPlacement] = useState<Placement>({ right: null, bottom: null, extent: null });
  const drag = useRef<{ id: number; op: Operation; cx: number; cy: number; sx: number; sy: number; from: Frame; initial: Placement } | null>(null);
  const gripsRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) drag.current = null; // A detached grip cannot deliver lostpointercapture.
  }, []);
  if (!scene || !viewport) return null;
  const g = geometry(size, scene.width / scene.height);
  if (!g) return null;
  const frame = fit(placement, size, g);

  function adjust(op: Operation, from: Frame, initial: Placement, dx: number, dy: number) {
    if (!g) return;
    const right = from.x + from.width, bottom = from.y + from.height;
    if (op === "move") {
      const moved = fit({ ...initial, right: right + dx, bottom: bottom + dy }, size, g);
      setPlacement({ ...initial, right: moved.x + moved.width, bottom: moved.y + moved.height });
      return;
    }
    // Project the drag onto the diagonal while keeping the opposite corner fixed.
    const upper = op === "top-left";
    const delta = (upper ? -1 : 1) * (dx * g.ux + dy * g.uy) / (g.ux * g.ux + g.uy * g.uy);
    const availableW = upper ? right - GAP : size.width - GAP - from.x;
    const availableH = upper ? bottom - GAP : size.height - GAP - from.y;
    const max = Math.min(g.max, availableW / g.ux, availableH / g.uy);
    const extent = clamp(from.extent + delta, MIN_FRAME, max);
    if (extent === from.extent) { setPlacement(initial); return; }
    setPlacement({ right: upper ? (initial.right == null ? null : right) : from.x + Math.max(MIN_FRAME, extent * g.ux), extent,
      bottom: upper ? (initial.bottom == null ? null : bottom) : from.y + Math.max(MIN_FRAME, extent * g.uy) });
  }
  function start(op: Operation, e: PointerEvent<HTMLButtonElement>) {
    if (!viewport || e.button !== 0 || !e.isPrimary || drag.current) return;
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    const r = viewport.getBoundingClientRect();
    drag.current = { id: e.pointerId, op, cx: e.clientX, cy: e.clientY, sx: viewport.clientWidth / r.width,
      sy: viewport.clientHeight / r.height, from: frame, initial: placement };
  }
  function move(e: PointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    if (d?.id === e.pointerId) adjust(d.op, d.from, d.initial, (e.clientX - d.cx) * d.sx, (e.clientY - d.cy) * d.sy);
  }
  function end(e: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }
  function key(op: Operation, e: KeyboardEvent<HTMLButtonElement>) {
    const step = e.shiftKey ? 32 : 8;
    const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
    const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
    if (!dx && !dy) return;
    e.preventDefault(); e.stopPropagation();
    adjust(op, frame, placement, dx, dy);
  }
  const events = { onPointerMove: move, onPointerUp: end, onPointerCancel: end, onLostPointerCapture: end };
  // Normally the grips sit directly on the three corners. If the scene is too
  // thin for that, only the grips extend beyond the SVG; no blank frame is painted.
  return <div ref={frameRef} data-graph-overview-frame="" className="pointer-events-none absolute z-10 select-none"
    style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}>
    <GraphOverviewMap scene={scene} viewport={viewport} margin={margin} zoom={zoom}
      width={frame.extent * g.ux} height={frame.extent * g.uy} />
    <div ref={gripsRef} className="pointer-events-auto">
      <CornerGrip corner="top-left" data-graph-overview-resize="" aria-label="Resize graph overview" title="Resize from top left · drag or use arrow keys"
        {...events} onPointerDown={e => start("top-left", e)} onKeyDown={e => key("top-left", e)} />
      <CornerGrip corner="bottom-right" data-graph-overview-resize-bottom="" aria-label="Resize graph overview from bottom right" title="Resize from bottom right · drag or use arrow keys"
        {...events} onPointerDown={e => start("bottom-right", e)} onKeyDown={e => key("bottom-right", e)} />
      <CornerGrip corner="top-right" data-graph-overview-move="" aria-label="Move graph overview" title="Move overview · drag or use arrow keys"
        {...events} onPointerDown={e => start("move", e)} onKeyDown={e => key("move", e)} />
    </div>
  </div>;
}
