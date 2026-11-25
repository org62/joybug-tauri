import { memo, useCallback, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronRight } from "lucide-react";
import type { GraphEdge } from "@/lib/functionGraph";
import { HEADER_HEIGHT, NODE_BORDER, ROW_STYLE, type GraphScene, type SceneBlock, type SceneEdge } from "@/lib/layoutFunctionGraph";
import { cn, DATA_ROW_HEIGHT, PC_ROW_HIGHLIGHT_CLASS } from "@/lib/utils";

type Point = { x: number; y: number };
const EDGE_STYLE: Record<GraphEdge["kind"], { color: string; dash?: string }> = {
  jump: { color: "var(--syn-flow)" },
  taken: { color: "var(--syn-link)", dash: "8 3" },
  fallthrough: { color: "var(--muted-foreground)", dash: "2 3" },
};

/** Both SVGs (including the letterboxing of the overview) project the same world. */
function worldPoint(svg: SVGSVGElement, clientX: number, clientY: number): Point | null {
  const ctm = svg.getScreenCTM();
  return ctm ? new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse()) : null;
}

function center(viewport: HTMLDivElement, x: number, y: number) {
  // Native scrolling clamps both coordinates to the scroll range.
  viewport.scrollTo(x - viewport.clientWidth / 2, y - viewport.clientHeight / 2);
}

/** The frame and viewport share the camera wrapper's origin. Offsets stay in CSS
 * layout pixels (unlike client rects at non-default UI zoom). */
function obstruction(frame: HTMLDivElement | null) {
  if (!frame) return null;
  const left = frame.offsetLeft, top = frame.offsetTop;
  return { left, top, right: left + frame.offsetWidth, bottom: top + frame.offsetHeight };
}

function revealRow(viewport: HTMLDivElement, block: SceneBlock, index: number, frame: HTMLDivElement | null, margin: number) {
  const w = viewport.clientWidth, h = viewport.clientHeight;
  const x = block.x + Math.min(block.width, w) / 2;
  const y = margin + block.y + NODE_BORDER + HEADER_HEIGHT + (index + .5) * DATA_ROW_HEIGHT;
  center(viewport, x, y);
  const cover = obstruction(frame);
  if (!cover || block.x + block.width <= viewport.scrollLeft + cover.left || block.x >= viewport.scrollLeft + cover.right) return;
  // Centering can clamp at either end. Pan just enough vertically to put the
  // entire instruction above/below the frame; ports and rows remain in one world.
  const half = DATA_ROW_HEIGHT / 2, cy = y - viewport.scrollTop;
  if (cy + half <= cover.top || cy - half >= cover.bottom) return;
  const candidates = [cover.top - half - 1, cover.bottom + half + 1]
    .filter(v => v >= half && v <= h - half && y - v >= 0 && y - v <= viewport.scrollHeight - h)
    .sort((a, b) => Math.abs(cy - a) - Math.abs(cy - b));
  if (candidates.length) viewport.scrollTop = y - candidates[0];
}

function chooseDestination(edge: SceneEdge, viewport: HTMLDivElement, point: Point | null, frame: HTMLDivElement | null, margin: number): boolean {
  const { scrollLeft, scrollTop, clientWidth: w, clientHeight: h } = viewport;
  const cover = obstruction(frame);
  const visible = (p: Point) => {
    const x = p.x - scrollLeft, y = margin + p.y - scrollTop;
    return x >= 0 && x <= w && y >= 0 && y <= h &&
      (!cover || x < cover.left || x > cover.right || y < cover.top || y > cover.bottom);
  };
  const tailVisible = visible(edge.tail);
  if (tailVisible !== visible(edge.head)) return tailVisible;
  if (!point) return true;
  const distance = (p: Point) => (p.x - point.x) ** 2 + (p.y - point.y) ** 2;
  return distance(edge.tail) <= distance(edge.head);
}

const GraphEdges = memo(function GraphEdges({ scene, activate }: {
  scene: GraphScene; activate: (edge: SceneEdge, point: Point | null) => void;
}) {
  const id = useId().replace(/:/g, "");
  return <svg className="absolute inset-0" width={scene.width} height={scene.height} aria-label="Control-flow edges">
    <defs>{Object.entries(EDGE_STYLE).map(([kind, { color }]) => (
      <marker key={kind} id={`${id}-${kind}`} viewBox="0 0 10 10" refX="10" refY="5"
        markerWidth="10" markerHeight="10" markerUnits="userSpaceOnUse" orient="auto">
        <path d="M 0 0 L 10 5 L 0 10 Z" fill={color} />
      </marker>
    ))}</defs>
    {scene.edges.map((edge, i) => {
      const { color, dash } = EDGE_STYLE[edge.kind];
      const label = `${edge.kind} from ${scene.blocks.get(edge.source)!.title} to ${scene.blocks.get(edge.target)!.title}`;
      return <g key={i} fill="none">
        <path d={edge.path} stroke={color} strokeWidth="2" strokeDasharray={dash} pointerEvents="none"
          markerEnd={`url(#${id}-${edge.kind})`} />
        <path d={edge.path} data-graph-edge={edge.kind} data-source={edge.source} data-target={edge.target}
          stroke="transparent" strokeWidth="14" strokeLinecap="round" pointerEvents="stroke"
          className="cursor-pointer outline-none focus-visible:stroke-ring/40" role="button" tabIndex={0} aria-label={label}
          onClick={e => activate(edge, worldPoint(e.currentTarget.ownerSVGElement!, e.clientX, e.clientY))}
          onKeyDown={e => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); activate(edge, null); }
          }}>
          <title>{label}</title>
        </path>
      </g>;
    })}
  </svg>;
});

const GraphNode = memo(function GraphNode({ node, selected, pc, select }: {
  node: SceneBlock; selected: string | null; pc: string | null; select: (address: string) => void;
}) {
  const { block, x, y, width, height } = node;
  return <section aria-label={`Basic block ${node.title}`} data-graph-block={block.start} data-selected={selected != null || undefined}
    className={cn("absolute rounded border bg-card text-card-foreground", selected != null ? "border-syn-link" : "border-muted-foreground/60")}
    style={{ left: x, top: y, width, height, borderWidth: NODE_BORDER }}>
    <header className="flex items-center border-b bg-muted px-2 text-foreground" style={{ height: HEADER_HEIGHT }}>{node.title}</header>
    {block.instructions.map((row, i) => (
      <div key={row.address} data-graph-row={row.address} data-pc={row.address === pc || undefined}
        className={cn("relative whitespace-pre hover:bg-accent/50", row.address === pc && PC_ROW_HIGHLIGHT_CLASS,
          row.address === selected && "underline decoration-syn-link underline-offset-2")}
        style={ROW_STYLE} onClick={() => select(row.address)}>
        {row.address === pc && <ChevronRight aria-label="Current instruction" className="absolute left-0 top-0.5 size-3.5 text-syn-state" />}
        <span className="text-muted-foreground">{node.addresses[i]}</span>{"  "}<span className="text-syn-flow">{row.mnemonic}</span>{" "}{row.op_str}
      </div>
    ))}
    {block.exits.map((exit, i) => <div key={i} className="whitespace-pre text-muted-foreground" style={ROW_STYLE}>{exit}</div>)}
  </section>;
});

export function DisassemblyGraphScene({ scene, target, targetSequence, pc, viewport, overview, margin }: {
  scene: GraphScene; target: string | null; targetSequence?: number; pc: string | null; viewport: HTMLDivElement;
  overview: RefObject<HTMLDivElement>; margin: number;
}) {
  const [selected, select] = useState<string | null>(null);
  // New camera margins alone must not undo local edge navigation or selection.
  const currentMargin = useRef(margin);
  useLayoutEffect(() => { currentMargin.current = margin; }, [margin]);
  useLayoutEffect(() => {
    const row = target && scene.rows.get(target);
    if (row) {
      select(target);
      revealRow(viewport, scene.blocks.get(row.block)!, row.index, overview.current, currentMargin.current);
    } else {
      // Addresses in an instruction interior or a decode gap have no exact row.
      select(null);
      const entry = scene.blocks.values().next().value;
      if (entry) revealRow(viewport, entry, 0, overview.current, currentMargin.current);
    }
  }, [scene, target, targetSequence, viewport, overview]);
  const activate = useCallback((edge: SceneEdge, point: Point | null) => {
    const forward = chooseDestination(edge, viewport, point, overview.current, margin);
    const node = scene.blocks.get(forward ? edge.target : edge.source)!;
    const index = forward ? 0 : node.block.instructions.length - 1;
    select(node.block.instructions[index].address);
    revealRow(viewport, node, index, overview.current, margin);
  }, [scene, viewport, overview, margin]);
  const pcBlock = pc && scene.rows.get(pc)?.block;
  const selectedBlock = selected && scene.rows.get(selected)?.block;
  return <div className="relative font-mono text-data" tabIndex={0} role="region" aria-label="Function control-flow graph"
    style={{ width: scene.width, height: scene.height + 2 * margin, paddingTop: margin }}>
    <div className="relative" style={{ width: scene.width, height: scene.height }}>
      <GraphEdges scene={scene} activate={activate} />
      {Array.from(scene.blocks, ([start, node]) => <GraphNode key={start} node={node} select={select}
        pc={start === pcBlock ? pc : null} selected={start === selectedBlock ? selected : null} />)}
    </div>
  </div>;
}

export function GraphOverview({ scene, viewport, margin }: { scene: GraphScene; viewport: HTMLDivElement; margin: number }) {
  const outline = useRef<SVGRectElement>(null);
  useLayoutEffect(() => {
    // Just the camera rectangle moves on a scroll, not the nodes or the layout.
    const sync = () => {
      const rect = outline.current;
      if (!rect || !viewport.clientWidth || !viewport.clientHeight) return;
      rect.setAttribute("x", String(viewport.scrollLeft));
      rect.setAttribute("y", String(viewport.scrollTop - margin));
      rect.setAttribute("width", String(Math.min(scene.width, viewport.clientWidth)));
      rect.setAttribute("height", String(viewport.clientHeight));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(viewport);
    viewport.addEventListener("scroll", sync, { passive: true });
    return () => { observer.disconnect(); viewport.removeEventListener("scroll", sync); };
  }, [scene, viewport, margin]);
  return <svg data-graph-overview="" role="img" aria-label="Graph overview: click to center the viewport"
    className="block aspect-video w-full cursor-crosshair bg-background"
    viewBox={`0 ${-margin} ${scene.width} ${scene.height + 2 * margin}`} preserveAspectRatio="xMidYMid meet"
    onClick={e => { const p = worldPoint(e.currentTarget, e.clientX, e.clientY); if (p) center(viewport, p.x, p.y + margin); }}>
    {scene.edges.map((edge, i) => <path key={i} d={edge.path} stroke={EDGE_STYLE[edge.kind].color}
      strokeWidth="1" vectorEffect="non-scaling-stroke" fill="none" />)}
    {Array.from(scene.blocks, ([id, b]) => <rect key={id} x={b.x} y={b.y} width={b.width} height={b.height}
      fill="var(--muted)" stroke="var(--muted-foreground)" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
    <rect data-graph-viewport="" ref={outline} fill="none" stroke="var(--syn-link)" strokeWidth="2"
      vectorEffect="non-scaling-stroke" pointerEvents="none" />
  </svg>;
}
