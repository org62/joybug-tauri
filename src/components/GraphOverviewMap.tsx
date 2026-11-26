import { memo, useLayoutEffect, useRef, type PointerEvent } from "react";
import type { GraphScene } from "@/lib/layoutFunctionGraph";
import { EDGE_STYLE } from "./GraphElements";

/** The SVG viewBox is in ELK world coordinates. The scroll container instead
 * uses zoomed CSS pixels, including an unscaled margin above and below. */
export const GraphOverviewMap = memo(function GraphOverviewMap({ scene, viewport, zoom, margin, width, height }: {
  scene: GraphScene; viewport: HTMLDivElement; zoom: number; margin: number; width: number; height: number;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const outline = useRef<SVGRectElement>(null);
  const panPointer = useRef<number | null>(null);
  useLayoutEffect(() => {
    function sync() {
      const rect = outline.current;
      if (!rect || !viewport.clientWidth || !viewport.clientHeight) return;
      // Scroll margins let the camera go beyond the layout. Don't draw these
      // as part of the thumbnail; outline only the visible portion of the graph.
      const left = Math.min(scene.width, Math.max(0, viewport.scrollLeft / zoom));
      const top = Math.min(scene.height, Math.max(0, (viewport.scrollTop - margin) / zoom));
      const right = Math.min(scene.width, (viewport.scrollLeft + viewport.clientWidth) / zoom);
      const bottom = Math.min(scene.height, (viewport.scrollTop + viewport.clientHeight - margin) / zoom);
      rect.setAttribute("x", String(left));
      rect.setAttribute("y", String(top));
      rect.setAttribute("width", String(Math.max(0, right - left)));
      rect.setAttribute("height", String(Math.max(0, bottom - top)));
    }
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(viewport);
    viewport.addEventListener("scroll", sync, { passive: true });
    return () => { observer.disconnect(); viewport.removeEventListener("scroll", sync); };
  }, [viewport, margin, zoom, scene]);

  function pan(e: PointerEvent<HTMLDivElement>) {
    const matrix = svg.current?.getScreenCTM();
    if (!matrix) return;
    const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
    const x = Math.max(0, Math.min(scene.width, point.x)), y = Math.max(0, Math.min(scene.height, point.y));
    viewport.scrollTo(x * zoom - viewport.clientWidth / 2, y * zoom + margin - viewport.clientHeight / 2);
  }

  // Only a very thin projection needs a minimum hit width/height. Paint its
  // surface so it never swallows a click on what looks like uncovered code.
  return <div data-graph-map-surface="" className="pointer-events-auto absolute inset-0 m-auto min-h-5 min-w-5 touch-none cursor-crosshair overflow-hidden rounded bg-background shadow-sm ring-1 ring-border"
    style={{ width, height }}
    onPointerDown={e => {
      if (e.button !== 0 || !e.isPrimary || panPointer.current !== null) return;
      panPointer.current = e.pointerId;
      e.currentTarget.setPointerCapture(e.pointerId);
      pan(e);
    }}
    onPointerMove={e => { if (panPointer.current === e.pointerId) pan(e); }}
    onLostPointerCapture={e => { if (panPointer.current === e.pointerId) panPointer.current = null; }}>
    <svg ref={svg} data-graph-overview="" role="img" aria-label="Graph overview: click or drag to center the viewport"
      className="absolute inset-0 m-auto"
      style={{ width, height }} viewBox={`0 0 ${scene.width} ${scene.height}`}>
    {scene.edges.map((edge, i) => <path key={i} d={edge.path} stroke={EDGE_STYLE[edge.kind].color}
      strokeWidth="1" vectorEffect="non-scaling-stroke" fill="none" />)}
    {Array.from(scene.blocks, ([id, b]) => <rect key={id} x={b.x} y={b.y} width={b.width} height={b.height}
      fill="var(--muted)" stroke="var(--muted-foreground)" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
    <rect data-graph-viewport="" ref={outline} fill="none" stroke="var(--syn-link)" strokeWidth="2"
      vectorEffect="non-scaling-stroke" pointerEvents="none" />
    </svg>
  </div>;
});
