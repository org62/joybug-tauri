import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { HEADER_HEIGHT, NODE_BORDER, type GraphScene, type SceneBlock, type SceneEdge } from "@/lib/layoutFunctionGraph";
import { DATA_ROW_HEIGHT } from "@/lib/utils";
import { GraphNode, GraphEdges } from "./GraphElements";

type Point = { x: number; y: number };

/** Only the map and its grips cover the graph; the enclosing frame can have
 * click-through corners. Convert client rects back to viewport layout pixels
 * so the same test works with application UI zoom and graph zoom together. */
function obstructions(viewport: HTMLDivElement, frame: HTMLDivElement | null) {
  if (!frame) return [];
  const view = viewport.getBoundingClientRect();
  if (!view.width || !view.height) return [];
  const sx = viewport.clientWidth / view.width, sy = viewport.clientHeight / view.height;
  return Array.from(frame.querySelectorAll("[data-graph-map-surface], button"), element => {
    const r = element.getBoundingClientRect();
    return { left: (r.left - view.left) * sx, right: (r.right - view.left) * sx,
      top: (r.top - view.top) * sy, bottom: (r.bottom - view.top) * sy };
  });
}

function revealRow(viewport: HTMLDivElement, block: SceneBlock, index: number, frame: HTMLDivElement | null, margin: number, zoom: number) {
  const w = viewport.clientWidth, h = viewport.clientHeight;
  const left = block.x * zoom, right = (block.x + block.width) * zoom;
  const x = left + Math.min(block.width * zoom, w) / 2;
  const y = margin + (block.y + NODE_BORDER + HEADER_HEIGHT + (index + .5) * DATA_ROW_HEIGHT) * zoom;
  viewport.scrollTo(x - w / 2, y - h / 2);
  const covers = obstructions(viewport, frame).filter(r => right > viewport.scrollLeft + r.left && left < viewport.scrollLeft + r.right);
  // Centering can clamp at either end. Pan just enough vertically to put the
  // entire instruction above/below the frame; ports and rows remain in one world.
  const half = DATA_ROW_HEIGHT * zoom / 2, cy = y - viewport.scrollTop;
  const blocked = (center: number) => covers.some(r => center + half > r.top && center - half < r.bottom);
  if (!blocked(cy)) return;
  const candidates = covers.flatMap(r => [r.top - half - 1, r.bottom + half + 1])
    .filter(v => !blocked(v) && v >= half && v <= h - half && y - v >= 0 && y - v <= viewport.scrollHeight - h)
    .sort((a, b) => Math.abs(cy - a) - Math.abs(cy - b));
  if (candidates.length) viewport.scrollTop = y - candidates[0];
}

function chooseDestination(edge: SceneEdge, viewport: HTMLDivElement, point: Point | null, frame: HTMLDivElement | null, margin: number, zoom: number): boolean {
  const { scrollLeft, scrollTop, clientWidth: w, clientHeight: h } = viewport;
  const covers = obstructions(viewport, frame);
  const visible = (p: Point) => {
    const x = p.x * zoom - scrollLeft, y = margin + p.y * zoom - scrollTop;
    return x >= 0 && x <= w && y >= 0 && y <= h &&
      !covers.some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  };
  const tailVisible = visible(edge.tail);
  if (tailVisible !== visible(edge.head)) return tailVisible;
  if (!point) return true;
  const distance = (p: Point) => (p.x - point.x) ** 2 + (p.y - point.y) ** 2;
  return distance(edge.tail) <= distance(edge.head);
}

export function DisassemblyGraphScene({ scene, target, targetSequence, targetSelected, pc, stopAddress, onSelectInstruction, viewport, overview, margin, zoom }: {
  scene: GraphScene; target: string | null; targetSequence?: number; targetSelected: boolean; pc: string | null; stopAddress?: string | null;
  onSelectInstruction?: (address: string) => void;
  viewport: HTMLDivElement; overview: RefObject<HTMLDivElement>; margin: number; zoom: number;
}) {
  const [selected, select] = useState<string | null>(null);
  const region = useRef<HTMLDivElement>(null);
  const lastSequence = useRef(targetSequence);
  const localPick = useRef<{ address: string; sequence: number | undefined } | null>(null);
  // The view is keyed by function. Replacing its annotations or projection
  // updates the render, not the user's camera, selection or keyboard focus.
  const geometry = useRef({ scene, margin, zoom });
  useLayoutEffect(() => { geometry.current = { scene, margin, zoom }; }, [scene, margin, zoom]);
  useLayoutEffect(() => {
    // The host persists a graph pick so a remounted tab can restore it. In
    // this mounted scene it's already under the pointer; don't recenter it.
    const pick = localPick.current;
    localPick.current = null;
    lastSequence.current = targetSequence;
    if (pick && pick.address === target && pick.sequence === targetSequence) return;
    const { scene, margin, zoom } = geometry.current;
    const row = target && scene.rows.get(target);
    if (row) {
      select(targetSelected ? target : null);
      revealRow(viewport, scene.blocks.get(row.block)!, row.index, overview.current, margin, zoom);
    } else {
      // Addresses in an instruction interior or a decode gap have no exact row.
      select(null);
      const entry = scene.blocks.values().next().value;
      if (entry) revealRow(viewport, entry, 0, overview.current, margin, zoom);
    }
  }, [target, targetSequence, targetSelected, viewport, overview]);
  const activate = useCallback((edge: SceneEdge, point: Point | null) => {
    const { margin, zoom } = geometry.current;
    const forward = chooseDestination(edge, viewport, point, overview.current, margin, zoom);
    const node = scene.blocks.get(forward ? edge.target : edge.source)!;
    const index = forward ? 0 : node.block.instructions.length - 1;
    select(node.block.instructions[index].address);
    revealRow(viewport, node, index, overview.current, margin, zoom);
  }, [scene, viewport, overview]);
  const selectRow = useCallback((address: string) => {
    // A text-selection drag can also dispatch a click when it ends in the row.
    const range = window.getSelection();
    if (range && !range.isCollapsed && region.current?.contains(range.anchorNode)) return;
    select(address);
    region.current?.focus({ preventScroll: true });
    if (onSelectInstruction) {
      const previous = lastSequence.current;
      localPick.current = { address, sequence: previous == null ? undefined : previous + 1 };
      onSelectInstruction(address);
    }
  }, [onSelectInstruction]);
  const nodes = useMemo(() => {
    const pcBlock = pc && scene.rows.get(pc)?.block;
    const stopBlock = stopAddress && scene.rows.get(stopAddress)?.block;
    const selectedBlock = selected && scene.rows.get(selected)?.block;
    return Array.from(scene.blocks, ([start, node]) => <GraphNode key={start} node={node} select={selectRow}
      pc={start === pcBlock ? pc : null} stopAddress={start === stopBlock ? stopAddress : null}
      selected={start === selectedBlock ? selected : null} />);
  }, [scene, pc, stopAddress, selected, selectRow]);
  // Clip the unscaled layout box: transforms can extend scroll bounds but do
  // not shrink them. Only this scaled footprint should size the native scroller.
  return <div ref={region} data-graph-zoom={zoom} className="relative overflow-clip font-mono text-data" tabIndex={0}
    role="region" aria-label="Function control-flow graph" style={{ width: scene.width * zoom, height: scene.height * zoom + 2 * margin }}>
    <div className="absolute left-0 origin-top-left" style={{ top: margin, width: scene.width, height: scene.height, transform: `scale(${zoom})` }}>
      <GraphEdges scene={scene} activate={activate} />
      {nodes}
    </div>
  </div>;
}
