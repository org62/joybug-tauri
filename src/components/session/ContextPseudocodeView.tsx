import { useCallback, useMemo } from "react";
import { useSessionContext } from "@/contexts/SessionContext";
import { PseudocodeView } from "@/components/PseudocodeView";
import { useBreakpointAddresses } from "@/hooks/useBreakpointAddresses";
import type { DecompileFn, DecompileOutcome } from "@/hooks/usePseudocode";
import { parseAddress } from "@/lib/hexUtils";
import { perfInvoke } from "@/lib/perf";

export const ContextPseudocodeView = () => {
  const { session, graphScope, isPaused, canUseMemoryOps, modules, symbolStatuses, breakpointState, patchState, onNavigateToDisassembly } = useSessionContext();
  const sessionId = session?.id;
  const runId = session?.run_id;
  const address = session?.current_event?.address;

  const decompile = useMemo<DecompileFn | null>(() => {
    if (!sessionId) return null;
    return (target, client, guestScope) => perfInvoke<DecompileOutcome>("decompile", "decompile_function", { sessionId, runId, address: target, client, guestScope }, sessionId);
  }, [sessionId, runId]);

  // The view follows the PC only while the target stands still on it.
  const pcAddress = isPaused && address != null ? BigInt(address) : null;

  // What the function at an address is made from: the symbol state of its
  // module (when the debug file finishes loading, the function on screen gets
  // its names) and the patches applied, which change what "memory differs
  // from the file" says.
  const patchRevision = patchState.revision;
  const moduleAt = useCallback((target: bigint) => modules.find((m) => {
    const base = parseAddress(m.base_address);
    return base !== null && target >= base && target < base + BigInt(m.size);
  }), [modules]);
  const mappingFor = useCallback((target: bigint) => moduleAt(target)?.guest_scope ?? null, [moduleAt]);
  const inputsKeyFor = useCallback(
    (target: bigint) => {
      const module = moduleAt(target);
      const status = module && symbolStatuses.find((s) => s.base_address === module.base_address);
      const symbols = status ? `${status.status}:${status.symbol_count ?? 0}:${status.pdb_path ?? ""}` : "";
      return `${symbols}|${patchRevision}`;
    },
    [moduleAt, symbolStatuses, patchRevision],
  );

  const breakpointAddresses = useBreakpointAddresses(breakpointState.breakpoints);

  return (
    <PseudocodeView
      key={graphScope ?? "no-process"}
      decompile={decompile}
      pseudocodeScope={graphScope ?? "no-process"}
      canLoad={canUseMemoryOps}
      pcAddress={pcAddress}
      inputsKeyFor={inputsKeyFor}
      mappingFor={session?.linux_guest ? mappingFor : undefined}
      breakpointAddresses={breakpointAddresses}
      onToggleBreakpoint={session?.linux_guest ? undefined : breakpointState.toggleBreakpoint}
      onNavigateToDisassembly={onNavigateToDisassembly}
    />
  );
};
