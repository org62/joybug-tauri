import { memo, useId } from "react";
import type { GraphEdge } from "@/lib/functionGraph";
import { HEADER_HEIGHT, NODE_BORDER, ROW_STYLE, type GraphScene, type SceneBlock, type SceneEdge } from "@/lib/layoutFunctionGraph";
import { cn, INSTRUCTION_SELECTION_CLASS, PC_ROW_HIGHLIGHT_CLASS, STOP_ROW_HIGHLIGHT_CLASS } from "@/lib/utils";
import { InstructionLocationMarker } from "./InstructionLocationMarker";

const DASH = "4 3";
export const EDGE_STYLE: Record<GraphEdge["kind"], { color: string; dash?: string }> = {
  jump: { color: "var(--syn-flow)" },
  taken: { color: "var(--syn-flow)", dash: DASH },
  fallthrough: { color: "var(--muted-foreground)", dash: DASH },
  resume: { color: "var(--syn-state)", dash: DASH },
};

export const GraphEdges = memo(function GraphEdges({ scene, activate }: {
  scene: GraphScene; activate: (edge: SceneEdge, point: { x: number; y: number } | null) => void;
}) {
  const id = useId().replace(/:/g, "");
  const blockName = (address: string) => `${scene.blocks.get(address)!.title} (${address})`;
  return <svg className="graph-edges absolute inset-0" width={scene.width} height={scene.height} aria-label="Control-flow edges">
    <defs>{Object.entries(EDGE_STYLE).map(([kind, { color }]) => (
      <marker key={kind} id={`${id}-${kind}`} viewBox="0 0 10 10" refX="10" refY="5"
        markerWidth="10" markerHeight="10" markerUnits="userSpaceOnUse" orient="auto">
        <path d="M 0 0 L 10 5 L 0 10 Z" fill={color} />
      </marker>
    ))}</defs>
    {scene.edges.map(edge => {
      const { color, dash } = EDGE_STYLE[edge.kind];
      const label = `${edge.kind} from ${blockName(edge.source)} to ${blockName(edge.target)}`;
      return <g key={`${edge.source}:${edge.kind}:${edge.target}`} fill="none">
        <path className="graph-edge-line" d={edge.path} stroke={color} strokeWidth="2" strokeDasharray={dash} pointerEvents="none"
          markerEnd={`url(#${id}-${edge.kind})`} />
        {edge.label && <text x={edge.label.x} y={edge.label.y + 13} fill={color} className="pointer-events-none select-none">{edge.label.text}</text>}
        <path d={edge.path} data-graph-edge={edge.kind} data-source={edge.source} data-target={edge.target}
          stroke="transparent" strokeWidth="14" strokeLinecap="round" pointerEvents="stroke"
          className="cursor-pointer outline-none" role="button" tabIndex={0} aria-label={label}
          onClick={e => {
            const screen = e.currentTarget.getScreenCTM();
            activate(edge, screen ? new DOMPoint(e.clientX, e.clientY).matrixTransform(screen.inverse()) : null);
          }}
          onKeyDown={e => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); activate(edge, null); }
          }}>
          <title>{label}</title>
        </path>
      </g>;
    })}
  </svg>;
});

export const GraphNode = memo(function GraphNode({ node, selected, pc, stopAddress, select }: {
  node: SceneBlock; selected: string | null; pc: string | null; stopAddress?: string | null; select: (address: string) => void;
}) {
  const { block, x, y, width, height } = node;
  return <section aria-label={`Basic block ${node.title}`} data-graph-block={block.start} data-selected={selected != null || undefined}
    className="absolute overflow-hidden rounded border border-muted-foreground/60 bg-card text-card-foreground"
    style={{ left: x, top: y, width, height, borderWidth: NODE_BORDER }}>
    <header title={block.start} className="flex items-center border-b bg-muted px-2 text-foreground" style={{ height: HEADER_HEIGHT }}>{node.title}</header>
    {block.instructions.map((row, i) => {
      const atPc = row.address === pc, atStop = row.address === stopAddress, isSelected = row.address === selected;
      return <div key={row.address} data-graph-row={row.address} data-pc={atPc || undefined} data-stop={atStop || undefined}
        data-selected={isSelected || undefined} className={cn("relative whitespace-pre cursor-default",
          isSelected ? INSTRUCTION_SELECTION_CLASS : atPc ? PC_ROW_HIGHLIGHT_CLASS : atStop ? STOP_ROW_HIGHLIGHT_CLASS : "hover:bg-muted/30")}
        style={ROW_STYLE} onClick={() => select(row.address)}>
        {(atPc || atStop) && <span className="absolute left-0 inset-y-0 inline-flex items-center"><InstructionLocationMarker pc={atPc} stop={atStop} /></span>}
        <span className="text-muted-foreground">{node.addresses[i]}</span>{"  "}<span className={row.is_flow ? "text-syn-flow" : undefined}>{row.mnemonic}</span>{" "}{row.op_str}
      </div>;
    })}
    {block.exits.map((exit, i) => <div key={i} className="whitespace-pre text-muted-foreground" style={ROW_STYLE}>{exit}</div>)}
  </section>;
});
