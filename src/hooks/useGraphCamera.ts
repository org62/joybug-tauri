import { useCallback, useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";

const MIN_ZOOM = 0.25, MAX_ZOOM = 3, ZOOM_STEP = 1.25;

/** Native scroll offsets are the only camera position. Graph zoom scales the
 * scene alone; the scroll viewport, floating frame and gutter remain UI pixels. */
export function useGraphCamera(viewport: HTMLDivElement | null, enabled: boolean, margin: number) {
  const [zoom, setZoom] = useState(1);
  const zoomAt = useCallback((next: number, x?: number, y?: number) => {
    if (!enabled || !viewport) return;
    next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
    if (next === zoom) return;
    const px = x ?? viewport.clientWidth / 2, py = y ?? viewport.clientHeight / 2;
    const ratio = next / zoom;
    const left = (viewport.scrollLeft + px) * ratio - px;
    const top = (viewport.scrollTop + py - margin) * ratio + margin - py;
    // Commit the new scroll extent before moving to the anchor. Otherwise the
    // browser can clamp against the old extent or lose rapid trackpad deltas.
    flushSync(() => setZoom(next));
    viewport.scrollTo(left, top);
  }, [enabled, viewport, margin, zoom]);

  useLayoutEffect(() => {
    if (!viewport || !enabled) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return; // Normal wheels and trackpads still pan natively.
      e.preventDefault(); e.stopPropagation();
      const r = viewport.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const pixels = e.deltaY * (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 :
        e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? viewport.clientHeight : 1);
      zoomAt(zoom * Math.exp(-pixels * .002), (e.clientX - r.left) * viewport.clientWidth / r.width,
        (e.clientY - r.top) * viewport.clientHeight / r.height);
    };
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => viewport.removeEventListener("wheel", wheel);
  }, [viewport, enabled, zoom, zoomAt]);

  useLayoutEffect(() => {
    if (!viewport || !enabled) return;
    let drag: { id: number; x: number; y: number; left: number; top: number; sx: number; sy: number } | null = null;
    const down = (e: PointerEvent) => {
      if (drag || !e.isPrimary || e.button !== 0 || e.pointerType === "touch" ||
          !(e.target instanceof Element) || e.target.closest('[data-graph-block], [data-graph-edge], [role="button"]')) return;
      const r = viewport.getBoundingClientRect();
      if (!r.width || !r.height) return;
      e.preventDefault();
      viewport.querySelector<HTMLElement>("[data-graph-zoom]")?.focus({ preventScroll: true });
      viewport.setPointerCapture(e.pointerId);
      viewport.dataset.graphPanning = "";
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: viewport.scrollLeft, top: viewport.scrollTop,
        sx: viewport.clientWidth / r.width, sy: viewport.clientHeight / r.height };
    };
    const move = (e: PointerEvent) => {
      if (drag?.id === e.pointerId) viewport.scrollTo(drag.left - (e.clientX - drag.x) * drag.sx,
        drag.top - (e.clientY - drag.y) * drag.sy);
    };
    const release = () => {
      if (drag && viewport.hasPointerCapture(drag.id)) viewport.releasePointerCapture(drag.id);
      drag = null;
      delete viewport.dataset.graphPanning;
    };
    const end = (e: PointerEvent) => { if (drag?.id === e.pointerId) release(); };
    viewport.addEventListener("pointerdown", down);
    viewport.addEventListener("pointermove", move);
    viewport.addEventListener("pointerup", end);
    viewport.addEventListener("pointercancel", end);
    viewport.addEventListener("lostpointercapture", end);
    return () => {
      viewport.removeEventListener("pointerdown", down);
      viewport.removeEventListener("pointermove", move);
      viewport.removeEventListener("pointerup", end);
      viewport.removeEventListener("pointercancel", end);
      viewport.removeEventListener("lostpointercapture", end);
      release();
    };
  }, [viewport, enabled]);

  return { zoom, zoomIn: () => zoomAt(zoom * ZOOM_STEP), zoomOut: () => zoomAt(zoom / ZOOM_STEP),
    reset: () => zoomAt(1), canZoomIn: enabled && zoom < MAX_ZOOM, canZoomOut: enabled && zoom > MIN_ZOOM };
}
