import { useCallback, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { GitFork } from "lucide-react";
import DisassemblyGraphView from "@/components/DisassemblyGraphView";
import { ProcessUnavailableState } from "@/components/ui/empty-state";
import { useSessionContext } from "@/contexts/SessionContext";
import type { FunctionGraphResult } from "@/lib/functionGraph";
import { formatAddress } from "@/lib/hexUtils";
import { pointerSizeOf } from "@/lib/sessionHelpers";

export function ContextDisassemblyGraphView() {
  const { session, graphScope, graphTarget, graphPc, patchState } = useSessionContext();
  const sessionId = session?.id;
  const { address, sequence } = useSyncExternalStore(graphTarget.subscribe, graphTarget.getSnapshot);
  const load = useCallback((address: string) => invoke<FunctionGraphResult>("function_graph", { sessionId, address }), [sessionId]);
  const digits = pointerSizeOf(session) * 2;
  const format = useCallback((address: string) => formatAddress(BigInt(address), digits), [digits]);
  if (!graphScope) return <ProcessUnavailableState icon={GitFork} what="Disassembly Graph" />;
  return <DisassemblyGraphView key={graphScope} scope={graphScope}
    target={address === null ? null : `0x${address.toString(16)}`} targetSequence={sequence}
    pc={graphPc === null ? null : `0x${graphPc.toString(16)}`}
    revision={patchState.revision} load={load} formatAddress={format} />;
}
