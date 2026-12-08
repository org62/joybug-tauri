import { useLayoutEffect, useMemo, useRef } from 'react';

interface ScanRun {
  current(): boolean;
  accepts(event: { session_id: string; run_id: number }): boolean;
}

/** A pending invoke or listener can finish after a restart, Stop, or unmount.
 * Check the scope that issued it, not just which saved session is on screen. */
export function useScanRun(sessionId: string | undefined, runId: number | undefined, available: boolean): ScanRun {
  const committed = useRef<ScanRun | null>(null);
  const run = useMemo(() => {
    const scope: ScanRun = {
      current: () => available && runId !== undefined && !!sessionId && committed.current === scope,
      accepts: event => scope.current() && event.session_id === sessionId && event.run_id === runId,
    };
    return scope;
  }, [sessionId, runId, available]);
  useLayoutEffect(() => {
    committed.current = run;
    return () => { committed.current = null; };
  }, [run]);
  return run;
}
