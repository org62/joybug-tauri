import { useLayoutEffect, useRef, useState } from "react";
import { Network, RefreshCw } from "lucide-react";
import { DockPanel, PanelBody, PanelToolbar } from "@/components/ui/panel";
import { EmptyState, LoadingState, STATE_ICON_CLASS } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { useDelayedFlag, LOADING_STATE_DELAY_MS } from "@/hooks/useDelayedFlag";
import { useFunctionGraph } from "@/hooks/useFunctionGraph";
import { graphAddress, type AddressFormatter, type GraphLoader } from "@/lib/functionGraph";
import { DisassemblyGraphScene, GraphOverview } from "./DisassemblyGraphScene";
import { DATA_ROW_HEIGHT } from "@/lib/utils";
import { GraphOverviewFrame, OVERVIEW_MAX_FRACTION } from "./GraphOverviewFrame";

interface Props {
  scope: string;
  target: string | null;
  targetSequence?: number;
  pc: string | null;
  revision: number | string;
  load: GraphLoader;
  formatAddress: AddressFormatter;
}

/** Scope changes replace the owner of the worker, request queue and local camera. */
export default function DisassemblyGraphView(props: Props) {
  return <ScopedGraph key={props.scope} {...props} />;
}

function ScopedGraph({ target, targetSequence, pc, revision, load, formatAddress }: Props) {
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
  const { display, refresh } = useFunctionGraph(address, revision, formatAddress, load, viewport, visible);
  const loading = useDelayedFlag(visible && address != null && !display, LOADING_STATE_DELAY_MS);
  const scene = display?.status === "ready" ? display.scene : null;
  return <DockPanel>
    <PanelToolbar>
      <Button size="icon-xs" variant="ghost" onClick={refresh} disabled={!address} title="Refresh graph" aria-label="Refresh graph">
        <RefreshCw />
      </Button>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium" title={scene ? formatAddress(scene.graph.start) : undefined}>
          {scene ? <>Function <span className="font-mono">{formatAddress(scene.graph.start)}</span></> : "Disassembly Graph"}
        </div>
        {scene?.graph.partial && <div data-graph-partial="" className="text-xs text-muted-foreground" title={scene.graph.partial}>
          {scene.graph.partial}
        </div>}
      </div>
    </PanelToolbar>
    <div className="relative flex min-h-0 flex-1 flex-col">
      <GraphOverviewFrame frameRef={overview} viewport={viewport} size={size}>
        {scene && viewport && <GraphOverview scene={scene} viewport={viewport} margin={margin} />}
      </GraphOverviewFrame>
      <PanelBody orientation="both" viewportRef={setViewport} scrollAnchoring={false} className="font-mono text-data">
        {scene && viewport && <DisassemblyGraphScene scene={scene} target={address} targetSequence={targetSequence}
          pc={graphAddress(pc)} viewport={viewport} overview={overview} margin={margin} />}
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
