import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { GripHorizontal, MoveDiagonal } from "lucide-react";
import { Button } from "@/components/ui/button";

type Size = { width: number; height: number };
type Frame = Size & { x: number; y: number };
type Operation = "move" | "resize";
interface Placement { right: number | null; bottom: number | null; width: number }
const GAP = 12; // Leave both native scrollbars accessible.
const GRIPS = 28, BORDER = 1, ASPECT = 16 / 9;
export const OVERVIEW_MAX_FRACTION = .6;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

function fit(p: Placement, size: Size): Frame | null {
  // Always leave a readable band on both axes, including in a narrow split.
  const maxW = Math.min(size.width - 2 * GAP, size.width * OVERVIEW_MAX_FRACTION);
  const maxH = Math.min(size.height - 2 * GAP, size.height * OVERVIEW_MAX_FRACTION);
  const maxMap = Math.min(maxW - 2 * BORDER, (maxH - GRIPS - 2 * BORDER) * ASPECT);
  if (maxMap < 2 * GRIPS) return null; // Not enough room for even the controls.
  const map = clamp(p.width, Math.min(80, maxMap), maxMap);
  const width = map + 2 * BORDER, height = map / ASPECT + GRIPS + 2 * BORDER;
  return { width, height,
    x: clamp((p.right ?? size.width - GAP) - width, GAP, size.width - GAP - width),
    y: clamp((p.bottom ?? size.height - GAP) - height, GAP, size.height - GAP - height) };
}

export function GraphOverviewFrame({ frameRef, viewport, size, children }: {
  frameRef: RefObject<HTMLDivElement>; viewport: HTMLDivElement | null; size: Size; children: ReactNode;
}) {
  // Preference survives function changes and transient dock shrinkage. Null anchors follow
  // the bottom-right corner until the user moves the frame (a resize alone stays pinned).
  const [placement, setPlacement] = useState<Placement>({ right: null, bottom: null, width: 160 });
  const drag = useRef<{ id: number; op: Operation; cx: number; cy: number; sx: number; sy: number; from: Frame; initial: Placement } | null>(null);
  const gripBarRef = useCallback((bar: HTMLDivElement | null) => {
    if (!bar) drag.current = null; // Detached buttons cannot deliver lostpointercapture.
  }, []);
  const frame = fit(placement, size);
  if (!children || !viewport || !frame) return null;

  function adjust(op: Operation, from: Frame, initial: Placement, dx: number, dy: number) {
    const right = from.x + from.width, bottom = from.y + from.height;
    if (op === "move") {
      const moved = fit({ ...initial, right: right + dx, bottom: bottom + dy }, size)!;
      setPlacement({ ...initial, right: moved.x + moved.width, bottom: moved.y + moved.height });
      return;
    }
    // Top-left resize grip. Project the dominant pointer axis onto the fixed aspect.
    const delta = Math.abs(dx) > Math.abs(dy * ASPECT) ? dx : dy * ASPECT;
    const width = Math.min(from.width - 2 * BORDER - delta, right - GAP - 2 * BORDER,
      (bottom - GAP - GRIPS - 2 * BORDER) * ASPECT);
    const resized = fit({ right, bottom, width }, size)!;
    setPlacement({ right: initial.right == null ? null : right, bottom: initial.bottom == null ? null : bottom,
      width: resized.width - 2 * BORDER });
  }
  function start(op: Operation, e: PointerEvent<HTMLButtonElement>) {
    if (!frame || !viewport || e.button !== 0 || !e.isPrimary) return;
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
    if (!frame) return;
    const step = e.shiftKey ? 32 : 8;
    const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
    const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
    if (!dx && !dy) return;
    e.preventDefault(); e.stopPropagation();
    adjust(op, frame, placement, dx, dy);
  }
  const events = { onPointerMove: move, onPointerUp: end, onPointerCancel: end, onLostPointerCapture: end };
  return <div ref={frameRef} data-graph-overview-frame="" className="absolute z-10 select-none rounded border bg-background shadow-sm"
    style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}>
    <div ref={gripBarRef} className="flex items-center justify-between bg-muted" style={{ height: GRIPS }}>
      <Button size="icon-xs" variant="ghost" className="touch-none cursor-nwse-resize" data-graph-overview-resize=""
        aria-label="Resize graph overview" title="Resize overview · drag or use arrow keys" {...events}
        onPointerDown={e => start("resize", e)} onKeyDown={e => key("resize", e)}><MoveDiagonal /></Button>
      <Button size="icon-xs" variant="ghost" className="touch-none cursor-move" data-graph-overview-move=""
        aria-label="Move graph overview" title="Move overview · drag or use arrow keys" {...events}
        onPointerDown={e => start("move", e)} onKeyDown={e => key("move", e)}><GripHorizontal /></Button>
    </div>
    {children}
  </div>;
}
