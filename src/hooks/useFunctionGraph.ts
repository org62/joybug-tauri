import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { indexGraphRows, type AddressFormatter, type FunctionGraph, type FunctionGraphResult, type GraphLoader, type GraphRowLocation } from "@/lib/functionGraph";
import { createLayoutWorker, layoutGraph, type GraphScene, type LayoutWorker } from "@/lib/layoutFunctionGraph";
import { formatTauriError } from "@/lib/sessionHelpers";

type Failure = { status: "failed"; reason: string };
type GraphDisplay = { status: "ready"; scene: GraphScene } | Exclude<FunctionGraphResult, FunctionGraph> | Failure;
type Demand = { address: string; inputs: object; load: GraphLoader; format: AddressFormatter; viewport: HTMLDivElement };
type Request = Demand & { sequence: number };
interface Source {
  request: Request;
  result: FunctionGraphResult | Failure;
  rows: Map<string, GraphRowLocation>;
}

/** A newer address may reuse in-flight work, but never across a byte revision. Known
 * bounds also own interior/gap addresses; only exact rows will be highlighted. */
function serves(source: Source, next: Request): boolean {
  if (next.inputs !== source.request.inputs) return false;
  if (next.sequence === source.request.sequence || next.address === source.request.address) return true;
  const g = source.result;
  if (g.status !== "ok") return false;
  if (g.end == null) return source.rows.has(next.address);
  const va = BigInt(next.address);
  return va >= BigInt(g.start) && va < BigInt(g.end);
}

/** One view (one process/document generation), one in-flight decode/layout pipeline,
 * one replaceable demand. Superseding an address need not mean superseding a function. */
class GraphRequests {
  private sequence = 0;
  private latest: Request | null = null;
  private source: Source | null = null;
  private layout: { format: AddressFormatter; display: GraphDisplay } | null = null;
  private worker: LayoutWorker | null = null;
  private busy = false;
  private disposed = false;

  constructor(private publish: (display: GraphDisplay | null) => void) {}

  request(demand: Demand | null) {
    this.latest = demand && { ...demand, sequence: ++this.sequence };
    this.reconcile();
  }

  reconcile() {
    const display = this.resolved();
    this.publish(display);
    if (this.latest && !display && !this.busy && this.viewportVisible()) void this.drain();
  }

  private viewportVisible(): boolean {
    const viewport = this.latest?.viewport;
    return !!viewport && viewport.clientWidth > 0 && viewport.clientHeight > 0;
  }

  private resolved(): GraphDisplay | null {
    if (!this.latest || !this.source || !serves(this.source, this.latest)) return null;
    if (this.source.result.status !== "ok") return this.source.result;
    return this.layout?.format === this.latest.format ? this.layout.display : null;
  }

  private async drain() {
    this.busy = true;
    try {
      while (this.latest && this.viewportVisible() && !this.resolved()) {
        const request = this.latest;
        if (!this.source || !serves(this.source, request)) {
          let result: Source["result"];
          try { result = await request.load(request.address); }
          catch (error) { result = { status: "failed", reason: formatTauriError(error) }; }
          if (this.disposed) return;
          const source = { request, result, rows: result.status === "ok" ? indexGraphRows(result) : new Map<string, GraphRowLocation>() };
          if (this.latest && !serves(source, this.latest)) continue;
          this.source = source;
          this.layout = null;
          continue; // Reconcile the newest address before starting the worker.
        }
        const source = this.source;
        if (source.result.status !== "ok") break;
        try {
          const stillWanted = () => !!this.latest && serves(source, this.latest)
            && this.latest.format === request.format && this.viewportVisible();
          if (!this.worker || this.worker.closed) {
            const worker = await createLayoutWorker();
            if (this.disposed) { worker.dispose(); return; }
            this.worker = worker;
            if (!stillWanted()) continue;
          }
          const scene = await layoutGraph(this.worker, source.result, source.rows, request.format, request.viewport, stillWanted);
          if (!scene) continue;
          this.layout = { format: request.format, display: { status: "ready", scene } };
        } catch (error) {
          this.layout = { format: request.format, display: { status: "failed", reason: formatTauriError(error) } };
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
  viewport: HTMLDivElement | null, visible: boolean,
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
      ? { address, inputs, format, viewport, load: loadRef.current } : null);
  }, [address, inputs, format, viewport, visible]);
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
