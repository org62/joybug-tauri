import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { invoke, Resource } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { GitFork } from "lucide-react";
import DisassemblyGraphView from "@/components/DisassemblyGraphView";
import { ProcessUnavailableState } from "@/components/ui/empty-state";
import { useSessionContext } from "@/contexts/SessionContext";
import type { FunctionGraphResult } from "@/lib/functionGraph";
import { formatAddress } from "@/lib/hexUtils";
import { pointerSizeOf } from "@/lib/sessionHelpers";

export function ContextDisassemblyGraphView() {
  const { session, graphScope, graphTarget, pauseLocation, patchState, modules, symbolStates } = useSessionContext();
  const sessionId = session?.id;
  const runId = session?.run_id;
  const { address, sequence, origin } = useSyncExternalStore(graphTarget.subscribe, graphTarget.getSnapshot);
  const load = useCallback((address: string) => invoke<FunctionGraphResult>("function_graph", { sessionId, runId, address }), [sessionId, runId]);
  const beginLayout = useCallback(async () => new Resource(
    await invoke<number>("begin_graph_layout", { sessionId, runId }),
  ), [sessionId, runId]);
  const [optionsRevision, setOptionsRevision] = useState(0);
  useEffect(() => {
    const unlisten = listen("disasm-options-changed", () => setOptionsRevision(v => v + 1));
    return () => { void unlisten.then(fn => fn()); };
  }, []);
  // A previously unmapped operand can gain a module after decoding. Include
  // the address map, independently of the PDB state for modules already seen.
  const annotationRevision = useMemo(() => JSON.stringify([
    optionsRevision,
    modules.map(m => [m.base_address, m.size, m.path] as const).sort(([a], [b]) => a.localeCompare(b)),
  ]), [optionsRevision, modules]);
  const digits = pointerSizeOf(session) * 2;
  const format = useCallback((address: string) => formatAddress(BigInt(address), digits), [digits]);
  if (!graphScope) return <ProcessUnavailableState icon={GitFork} what="Disassembly Graph" />;
  return <DisassemblyGraphView key={graphScope} scope={graphScope}
    target={address === null ? null : `0x${address.toString(16)}`} targetSequence={sequence} targetSelected={origin !== "follow"}
    pc={pauseLocation?.pc == null ? null : `0x${pauseLocation.pc.toString(16)}`}
    onSelectInstruction={graphTarget.selectFromGraph} symbolStates={symbolStates}
    revision={patchState.revision} annotationRevision={annotationRevision} load={load} beginLayout={beginLayout} formatAddress={format} />;
}
