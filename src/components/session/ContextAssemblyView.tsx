import { useMemo } from 'react';
import { useSessionContext } from '@/contexts/SessionContext';
import { AssemblyView } from '@/components/AssemblyView';
import { contextToRegisters, isPausedSession } from '@/lib/sessionHelpers';
import { appNavHistory } from '@/lib/navHistory';
import { useQuickEmulation } from '@/hooks/useQuickEmulation';
import { useSymbolResolver } from '@/hooks/useSymbolResolver';
import { useBreakpointAddresses } from '@/hooks/useBreakpointAddresses';

export const ContextAssemblyView = () => {
  const sessionData = useSessionContext();
  const currentEvent = sessionData?.session?.current_event;

  const pcAddress = sessionData.pauseLocation?.pc ?? null;

  const registers = useMemo(() => {
    return contextToRegisters(currentEvent?.context);
  }, [currentEvent?.context]);

  const resolveSymbol = useSymbolResolver();

  const session = sessionData.session;
  const sessionId = sessionData?.session?.id;

  // Quick emulation is a session capability, so the hook lives in this wrapper —
  // the shared AssemblyView (also hosted by the PE viewer) just receives the state.
  // Auto-emulation is disabled for sandbox sessions: the probes are server-side
  // work reached over the guest's TCP link, and auto-firing them on every step
  // stalled stepping by ~8s each. The user can still trigger a probe by hand.
  const managed = !!sessionData.session?.linux_guest;
  const isSandbox = !!sessionData?.session?.sandbox;
  const emulation = useQuickEmulation(
    managed ? undefined : sessionId, isPausedSession(session?.status), undefined, !isSandbox,
    { runId: session?.run_id, pauseId: session?.pause_id, stopped: session?.emulation_stopped },
  );

  const { breakpoints, toggleBreakpoint, setHardwareBreakpoint } = sessionData.breakpointState;
  const { assemblePatch, restoreImageBytes } = sessionData.patchState;
  const { addBookmark } = sessionData.bookmarkState;

  const breakpointAddresses = useBreakpointAddresses(breakpoints);

  return (
    <AssemblyView
      key={sessionData.graphScope ?? "no-process"}
      sessionId={sessionId}
      pseudocodeScope={sessionData.graphScope ?? "no-process"}
      graphTarget={sessionData.graphTarget}
      canLoad={sessionData.graphScope !== null}
      pcAddress={pcAddress}
      stopAddress={sessionData.pauseLocation?.stop}
      registers={registers}
      resolveSymbol={resolveSymbol}
      breakpointAddresses={breakpointAddresses}
      emulation={managed ? undefined : emulation}
      onToggleBreakpoint={managed ? undefined : toggleBreakpoint}
      onToggleSingleShotBreakpoint={managed ? undefined : (address) => toggleBreakpoint(address, true)}
      onSetHardwareBreakpoint={managed ? undefined : setHardwareBreakpoint}
      onAssemblePatch={managed ? undefined : assemblePatch}
      onRestoreImageBytes={managed ? undefined : restoreImageBytes}
      onAddBookmark={managed ? undefined : (addr, asmText) => addBookmark({ kind: 'code', address: addr, asmText })}
      symbolStates={sessionData.symbolStates}
      modules={sessionData.modules}
      onNavigateToSource={sessionData.onNavigateToSource}
      onNavigateToMemory={sessionData.onNavigateToMemory}
      onShowInMemoryRegions={sessionData.onNavigateToMemoryRegion}
      navHistory={appNavHistory}
    />
  );
};
