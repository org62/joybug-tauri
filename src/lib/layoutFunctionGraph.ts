import type { ElkNode, ElkPoint } from "elkjs/lib/elk-api";
import workerUrl from "elkjs/lib/elk-worker.min.js?url";
import type { AddressFormatter, FunctionGraph, GraphBlock, GraphEdge, GraphRowLocation } from "./functionGraph";
import { DATA_ROW_HEIGHT } from "./utils";

export const HEADER_HEIGHT = 24;
export const NODE_BORDER = 1;
const ROW_INSET = 18; // leaves space for the current-PC chevron
export const ROW_STYLE = { height: DATA_ROW_HEIGHT, lineHeight: `${DATA_ROW_HEIGHT}px`, paddingLeft: ROW_INSET };

export interface SceneBlock {
  block: GraphBlock;
  title: string;
  addresses: string[];
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SceneEdge extends GraphEdge {
  path: string;
  head: ElkPoint;
  tail: ElkPoint;
}

export interface GraphScene {
  graph: FunctionGraph;
  blocks: Map<string, SceneBlock>;
  rows: Map<string, GraphRowLocation>;
  edges: SceneEdge[];
  width: number;
  height: number;
}

export interface LayoutWorker {
  layout: (input: ElkNode) => Promise<ElkNode>;
  readonly closed: boolean;
  dispose: () => void;
}

export async function createLayoutWorker(): Promise<LayoutWorker> {
  // A static import would load ELK in every debugger session, even with the Graph tab closed.
  const { default: Elk } = await import("elkjs/lib/elk-api");
  const transport = new Worker(workerUrl);
  let failure: Error | null = null;
  let rejectActive: ((error: Error) => void) | null = null;
  const stop = (reason: Error) => {
    if (failure) return;
    failure = reason;
    rejectActive?.(reason);
    transport.terminate();
  };
  // ELK rejects layout errors returned in messages, but does not handle a worker that
  // cannot load its script or crashes before sending a reply.
  transport.onerror = e => { stop(new Error(e.message || "Graph layout worker failed")); };
  transport.onmessageerror = () => stop(new Error("Cannot read the graph layout worker's response"));
  const elk = new Elk({ workerUrl, workerFactory: () => transport, algorithms: ["layered"] });
  return {
    get closed() { return failure !== null; },
    dispose: () => stop(new Error("Graph view closed")),
    async layout(input) {
      if (failure) throw failure;
      try {
        return await new Promise<ElkNode>((resolve, reject) => {
          // The view submits only one layout at a time.
          rejectActive = reject;
          elk.layout(input).then(resolve, reject);
        });
      } finally { rejectActive = null; }
    },
  };
}

/** A single, flat ELK coordinate system for nodes, clickable ports, routes and overview. */
export async function layoutGraph(
  worker: LayoutWorker, graph: FunctionGraph, rows: Map<string, GraphRowLocation>,
  format: AddressFormatter, viewport: HTMLElement, stillWanted: () => boolean,
): Promise<GraphScene | null> {
  const style = getComputedStyle(viewport);
  const font = `${style.fontSize} ${style.fontFamily}`;
  // Measure the face the rows will use, not a pre-load fallback of a different width.
  await document.fonts.load(font);
  if (!stillWanted()) return null;
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) throw new Error("Cannot measure graph instructions");
  ctx.font = font;
  const advance = ctx.measureText("0").width;
  const blocks = new Map<string, SceneBlock>();
  // The backend emits basic blocks in canonical decode order (ascending VA).
  for (const block of graph.blocks) {
    const title = format(block.start);
    let textWidth = ctx.measureText(title).width;
    const addresses = block.instructions.map(({ address, mnemonic, op_str }) => {
      const label = format(address);
      // Capstone emits ASCII, and the row uses the measured monospace face.
      textWidth = Math.max(textWidth, (label.length + 2 + mnemonic.length + 1 + op_str.length) * advance);
      return label;
    });
    for (const exit of block.exits) textWidth = Math.max(textWidth, ctx.measureText(exit).width);
    blocks.set(block.start, {
      block, title, addresses, x: 0, y: 0,
      width: Math.ceil(textWidth) + ROW_INSET + 8 + 2 * NODE_BORDER,
      height: HEADER_HEIGHT + (addresses.length + block.exits.length) * DATA_ROW_HEIGHT + 2 * NODE_BORDER,
    });
  }
  const diagram: ElkNode = {
    id: "function", layoutOptions: {
      "elk.algorithm": "layered", "elk.direction": "DOWN", "elk.edgeRouting": "ORTHOGONAL",
      "elk.padding": "[top=24,left=24,bottom=24,right=24]",
      "elk.layered.spacing.nodeNodeBetweenLayers": "44", "elk.spacing.nodeNode": "32",
    },
    children: Array.from(blocks, ([id, { width, height }]) => ({ id, width, height })),
    edges: graph.edges.map(({ source, target }, index) => ({ id: String(index), sources: [source], targets: [target] })),
  };
  const result = await worker.layout(diagram);
  if (!result.width || !result.height) throw new Error("Graph layout has no extent");
  for (const { id, x, y } of result.children ?? []) {
    const node = blocks.get(id)!;
    if (x == null || y == null) throw new Error("Graph layout has an unplaced block");
    node.x = x;
    node.y = y;
  }
  const edges = (result.edges ?? []).map(({ id, sections }): SceneEdge => {
    // A binary edge between two nodes of the same parent has one section.
    if (sections?.length !== 1) throw new Error("Graph layout has an unrouted edge");
    const { startPoint: tail, endPoint: head, bendPoints = [] } = sections[0];
    const path = `M ${tail.x} ${tail.y}` + [...bendPoints, head].map(p => ` L ${p.x} ${p.y}`).join("");
    return { ...graph.edges[Number(id)], path, head, tail };
  });
  return { graph, blocks, rows, edges, width: result.width, height: result.height };
}
