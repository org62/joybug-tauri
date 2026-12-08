import { useLayoutEffect, useRef, useState } from "react";
import { Network, RefreshCw, ZoomIn, ZoomOut } from "lucide-react";
import { DockPanel, PanelBody, PanelToolbar } from "@/components/ui/panel";
import { EmptyState, LoadingState, STATE_ICON_CLASS } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { useDelayedFlag, LOADING_STATE_DELAY_MS } from "@/hooks/useDelayedFlag";
import { useFunctionGraph } from "@/hooks/useFunctionGraph";
import { useGraphCamera } from "@/hooks/useGraphCamera";
import { graphAddress, type AddressFormatter, type GraphLoader } from "@/lib/functionGraph";
import type { BeginLayoutActivity } from "@/lib/layoutFunctionGraph";
import { DisassemblyGraphScene } from "./DisassemblyGraphScene";
import { DATA_ROW_HEIGHT } from "@/lib/utils";
import { GraphOverviewFrame, OVERVIEW_MAX_FRACTION } from "./GraphOverviewFrame";

interface Props {
  scope: string;
  target: string | null;
  targetSequence?: number;
  targetSelected: boolean;
  pc: string | null;
  onSelectInstruction?: (address: string) => void;
  symbolStates?: ReadonlyMap<string, string>;
  annotationRevision?: string | number;
  revision: number | string;
  load: GraphLoader;
  beginLayout?: BeginLayoutActivity;
  formatAddress: AddressFormatter;
}

/** Scope changes replace the owner of the worker, request queue and local camera. */
export default function DisassemblyGraphView(props: Props) {
  return <ScopedGraph key={props.scope} {...props} />;
}

function ScopedGraph({ target, targetSequence, targetSelected, pc, onSelectInstruction, symbolStates, annotationRevision, revision, load, beginLayout, formatAddress }: Props) {
  const overview = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!viewport) return;
    const measure = () => setSize({ width: viewport.clientWidth, height: viewport.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    measure();
    return () => observer.disconnect();
  }, [viewport]);
  const visible = size.width > 0 && size.height > 0;
  // Either side of the floating frame must remain reachable even at the first/last
  // instruction. Vertical camera margins extend scroll bounds, not the ELK layout.
  const margin = Math.ceil(size.height * OVERVIEW_MAX_FRACTION) + 2 * DATA_ROW_HEIGHT;

  const address = graphAddress(target);
  const { display, refresh } = useFunctionGraph(address, revision, formatAddress, load, viewport, visible, symbolStates, annotationRevision, beginLayout);
  const loading = useDelayedFlag(visible && address != null && !display, LOADING_STATE_DELAY_MS);
  const scene = display?.status === "ready" ? display.scene : null;
  const camera = useGraphCamera(viewport, !!scene, margin);
  return <DockPanel>
    <PanelToolbar>
      <Button size="icon-xs" variant="ghost" onClick={refresh} disabled={!address} title="Refresh graph" aria-label="Refresh graph">
        <RefreshCw />
      </Button>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium" title={scene?.graph.name ?? (scene ? formatAddress(scene.graph.start) : undefined)}>
          {scene ? <>Function <span className="font-mono">{formatAddress(scene.graph.start)}</span></> : "Disassembly Graph"}
        </div>
        <div className="truncate text-xs text-muted-foreground" title="Instruction selection is shared with Disassembly.">
          Instruction selection is shared with Disassembly.
        </div>
        {scene?.graph.partial && <div data-graph-partial="" className="text-xs text-muted-foreground" title={scene.graph.partial}>
          {scene.graph.partial}
        </div>}
      </div>
      <div className="flex shrink-0 items-center" title="Ctrl+wheel to zoom · drag empty space to pan">
        <Button size="icon-xs" variant="ghost" onClick={camera.zoomOut} disabled={!camera.canZoomOut} aria-label="Zoom out"><ZoomOut /></Button>
        <Button size="xs" variant="ghost" onClick={camera.reset} disabled={!scene || camera.zoom === 1}
          className="tabular-nums" aria-label="Reset graph zoom" title="Reset graph zoom">{Math.round(camera.zoom * 100)}%</Button>
        <Button size="icon-xs" variant="ghost" onClick={camera.zoomIn} disabled={!camera.canZoomIn} aria-label="Zoom in"><ZoomIn /></Button>
      </div>
    </PanelToolbar>
    <div className="relative flex min-h-0 flex-1 flex-col">
      <GraphOverviewFrame frameRef={overview} viewport={viewport} size={size} scene={scene} zoom={camera.zoom} margin={margin} />
      <PanelBody orientation="both" viewportRef={setViewport} scrollAnchoring={false}
        className={`font-mono text-data ${scene ? "[&_[data-slot=scroll-area-viewport]]:cursor-grab [&_[data-graph-block]]:cursor-text [&_[data-graph-panning]]:cursor-grabbing!" : ""}`}>
        {scene && viewport && <DisassemblyGraphScene key={scene.graph.start} scene={scene} target={address}
          targetSequence={targetSequence} targetSelected={targetSelected}
          pc={graphAddress(pc)} onSelectInstruction={onSelectInstruction}
          viewport={viewport} overview={overview} margin={margin} zoom={camera.zoom} />}
      </PanelBody>
      {!scene && <div className="absolute inset-0">
        {!address ? <EmptyState icon={<Network className={STATE_ICON_CLASS} />} title="No graph target"
          subtitle="Select an instruction in Disassembly to show its function graph." />
          : display && display.status !== "ready" ? <EmptyState icon={<Network className={STATE_ICON_CLASS} />}
              title={display.status === "failed" ? "Could not load graph" : "Graph unavailable"}
              subtitle={display.reason} danger={display.status === "failed"} />
          : loading ? <LoadingState title="Building function graph…" icon={Network} /> : null}
      </div>}
    </div>
  </DockPanel>;
}
