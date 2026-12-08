import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { indexGraphRows, type AddressFormatter, type FunctionGraph, type FunctionGraphResult, type GraphLoader, type GraphRowLocation } from "@/lib/functionGraph";
import { createLayoutWorker, layoutGraph, type BeginLayoutActivity, type GraphScene, type LayoutWorker } from "@/lib/layoutFunctionGraph";
import { formatTauriError } from "@/lib/sessionHelpers";

type Failure = { status: "failed"; reason: string };
type GraphDisplay = { status: "ready"; scene: GraphScene } | Exclude<FunctionGraphResult, FunctionGraph> | Failure;
type Demand = { address: string; inputs: object; annotationRevision?: string | number; symbolStates?: ReadonlyMap<string, string>;
  load: GraphLoader; beginLayout?: BeginLayoutActivity; format: AddressFormatter; viewport: HTMLDivElement };
type Request = Demand & { sequence: number };
interface Source {
  request: Request;
  result: FunctionGraphResult | Failure;
  rows: Map<string, GraphRowLocation>;
}

/** A newer address may reuse in-flight work, but never across a byte revision. Known
 * bounds also own interior/gap addresses; only exact rows will be highlighted. */
function covers(source: Source, next: Request): boolean {
  if (next.inputs !== source.request.inputs) return false;
  if (next.address === source.request.address) return true;
  const g = source.result;
  if (g.status !== "ok") return false;
  if (g.end == null) return source.rows.has(next.address);
  const va = BigInt(next.address);
  return va >= BigInt(g.start) && va < BigInt(g.end);
}

function serves(source: Source, next: Request): boolean {
  if (!covers(source, next) || source.request.annotationRevision !== next.annotationRevision) return false;
  // Entry names and operands may depend on different modules. Compare the
  // state at request time even when a PDB landed during decoding/layout.
  const before = source.request.symbolStates;
  return before === next.symbolStates || source.result.status !== "ok" ||
    !source.result.symbol_modules.some(base => before?.get(base) !== next.symbolStates?.get(base));
}

/** One view (one process/document generation), one in-flight decode/layout pipeline,
 * one replaceable demand. Superseding an address need not mean superseding a function. */
class GraphRequests {
  private sequence = 0;
  private latest: Request | null = null;
  private source: Source | null = null;
  private layout: { source: Source; format: AddressFormatter; display: GraphDisplay } | null = null;
  private worker: LayoutWorker | null = null;
  private busy = false;
  private disposed = false;

  constructor(private publish: (display: GraphDisplay | null) => void) {}

  request(demand: Demand | null) {
    this.latest = demand && { ...demand, sequence: ++this.sequence };
    this.reconcile();
  }

  reconcile() {
    // Only annotations can be stale on the kept scene. An unrelated address,
    // byte revision, or change of address formatter must not display that scene.
    const display = this.resolved();
    const cached = this.layout, next = this.latest;
    this.publish(display ?? (next && cached?.display.status === "ready" && cached.format === next.format &&
      covers(cached.source, next) ? cached.display : null));
    if (this.latest && !display && !this.busy && this.viewportVisible()) void this.drain();
  }

  private viewportVisible(): boolean {
    const viewport = this.latest?.viewport;
    return !!viewport && viewport.clientWidth > 0 && viewport.clientHeight > 0;
  }

  private resolved(): GraphDisplay | null {
    if (!this.latest || !this.source || !serves(this.source, this.latest)) return null;
    if (this.source.result.status !== "ok") return this.source.result;
    return this.layout?.source === this.source && this.layout.format === this.latest.format ? this.layout.display : null;
  }

  private async drain() {
    this.busy = true;
    try {
      while (this.latest && this.viewportVisible() && !this.resolved()) {
        const request = this.latest;
        if (!this.source || !serves(this.source, request)) {
          let result: Source["result"];
          // An unbounded graph starts at the requested address. Refresh names
          // from its original entry, not halfway through the selected block.
          const address = this.source?.result.status === "ok" && covers(this.source, request) ? this.source.result.start : request.address;
          const readRequest = address === request.address ? request : { ...request, address };
          try { result = await request.load(address); }
          catch (error) { result = { status: "failed", reason: formatTauriError(error) }; }
          if (this.disposed) return;
          const source = { request: readRequest, result, rows: result.status === "ok" ? indexGraphRows(result) : new Map<string, GraphRowLocation>() };
          if (this.latest && this.latest.sequence !== request.sequence && !serves(source, this.latest)) continue;
          this.source = source;
          if (result.status !== "ok" || (this.layout && !covers(this.layout.source, request))) this.layout = null;
          continue; // Reconcile the newest address before starting the worker.
        }
        const source = this.source;
        if (source.result.status !== "ok") break;
        const stillWanted = () => !!this.latest && serves(source, this.latest)
          && this.latest.format === request.format && this.viewportVisible();
        try {
          if (!this.worker || this.worker.closed) {
            const worker = await createLayoutWorker();
            if (this.disposed) { worker.dispose(); return; }
            this.worker = worker;
            if (!stillWanted()) continue;
          }
          const scene = await layoutGraph(this.worker, source.result, source.rows, request.format, request.viewport, stillWanted, request.beginLayout);
          if (!scene || !stillWanted()) continue;
          this.layout = { source, format: request.format, display: { status: "ready", scene } };
        } catch (error) {
          if (!stillWanted()) continue;
          this.layout = { source, format: request.format, display: { status: "failed", reason: formatTauriError(error) } };
        }
        // Publishing below requires both the latest demand and its formatter to match.
      }
      if (!this.disposed) this.publish(this.resolved());
    } finally { this.busy = false; }
  }

  dispose() {
    this.disposed = true;
    this.latest = null;
    this.worker?.dispose();
  }
}

export function useFunctionGraph(
  address: string | null, revision: number | string, format: AddressFormatter, load: GraphLoader,
  viewport: HTMLDivElement | null, visible: boolean, symbolStates?: ReadonlyMap<string, string>,
  annotationRevision?: string | number, beginLayout?: BeginLayoutActivity,
) {
  const [refresh, setRefresh] = useState(0);
  const inputs = useMemo(() => ({ revision, refresh }), [revision, refresh]);
  const [display, setDisplay] = useState<GraphDisplay | null>(null);
  const owner = useRef<GraphRequests | null>(null);
  const loadRef = useRef(load);
  useLayoutEffect(() => { loadRef.current = load; }, [load]);
  useLayoutEffect(() => {
    const requests = new GraphRequests(setDisplay);
    owner.current = requests;
    return () => { requests.dispose(); owner.current = null; };
  }, []);
  useLayoutEffect(() => {
    owner.current?.request(address && viewport && visible
      ? { address, inputs, annotationRevision, symbolStates, format, viewport, load: loadRef.current, beginLayout } : null);
  }, [address, inputs, annotationRevision, symbolStates, format, viewport, visible, beginLayout]);
  useLayoutEffect(() => {
    if (!viewport || !visible) return;
    // A zero-size scroll viewport can suspend dispatch before the outer dock's visibility
    // observer fires (or while its toolbar still has size). Wake that demand on resize.
    const observer = new ResizeObserver(() => owner.current?.reconcile());
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [viewport, visible]);
  return { display, refresh: () => setRefresh(n => n + 1) };
}
